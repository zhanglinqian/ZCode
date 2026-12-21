import { resolveZCodeDataRootDir } from "@zcode/shared/node";
import { execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { createEngineManager } from "./engine-manager.js";
import { dshVersion, stageDsh } from "./dsh-install.js";
import { compatibleNode } from "./dsh-release.js";
import { hasReceipt, publishSelection, readSelection } from "./runtime-selection.js";

const activation = z
  .object({
    version: z.literal(dshVersion),
    nodeVersion: z.string().refine(compatibleNode),
  })
  .strict();

type ExclusiveRemoval = (remove: () => Promise<void>) => Promise<void>;

export function createDshManager(root: string, node: string, exclusiveRemoval?: ExclusiveRemoval) {
  if (!isAbsolute(root) || !isAbsolute(node)) throw Error("Absolute paths required");
  async function inspect(id: string) {
    const dir = join(root, id);
    const record = activation.parse(
      JSON.parse(await readFile(join(dir, "activation.json"), "utf8")),
    );
    const pkg = join(dir, "node_modules/@deepseek-ai/dsh");
    const manifest = JSON.parse(await readFile(join(pkg, "package.json"), "utf8"));
    const { stdout } = await promisify(execFile)(node, ["--version"], {
      env: { SystemRoot: process.env.SystemRoot },
      windowsHide: true,
      timeout: 10000,
    });
    if (
      stdout.trim() !== record.nodeVersion ||
      manifest.name !== "@deepseek-ai/dsh" ||
      manifest.version !== record.version
    )
      throw Error("DSH runtime changed");
    const entry = join(pkg, "lib/bin.js");
    await access(entry);
    return { ...record, entry };
  }
  async function status() {
    const { current, previous, generation } = await readSelection(root, "dsh");
    return {
      generation,
      active: current ? await inspect(current) : null,
      canRollback: !!current && !!previous,
    };
  }
  return createEngineManager<Awaited<ReturnType<typeof status>>>({
    dsh: {
      status,
      committed: (generation, key) => hasReceipt(root, generation, key, "dsh"),
      async apply(generation, key) {
        const before = await readSelection(root, "dsh");
        if (before.generation !== generation) throw Error("Stale generation");
        if (key === "uninstall") {
          if (!before.current || !exclusiveRemoval) throw Error("Exclusive removal required");
          return exclusiveRemoval(() => publishSelection(root, before, null, key, "dsh"));
        }
        if (key === "rollback") {
          if (!before.current || !before.previous) throw Error("No rollback target");
          await inspect(before.previous);
          return publishSelection(root, before, before.previous, key, "dsh");
        }
        if (key !== "install:" + dshVersion || before.current) throw Error("No approved upgrade");
        await mkdir(root, { recursive: true });
        const candidate = await stageDsh(node, root);
        const record = activation.parse({
          version: candidate.version,
          nodeVersion: candidate.nodeVersion,
        });
        await writeFile(join(candidate.root, "activation.json"), JSON.stringify(record), {
          flag: "wx",
          mode: 0o600,
        });
        await publishSelection(root, before, basename(candidate.root), key, "dsh");
      },
    },
  });
}

export function desktopDsh(
  root = join(resolveZCodeDataRootDir(process.env), "dsh-runtimes", process.platform + "-" + process.arch),
  node = process.env.FENJUE_DSH_NODE?.trim() || (process.versions.electron ? "" : process.execPath),
) {
  const manager = isAbsolute(node) ? createDshManager(root, node) : undefined;
  async function ready() {
    if (!manager) return false;
    try {
      const { stdout } = await promisify(execFile)(node, ["--version"], {
        env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, timeout: 10000,
      });
      return compatibleNode(stdout.trim());
    } catch {
      return false;
    }
  }
  return {
    async status() {
      const nodeReady = await ready();
      const base = { candidate: dshVersion, nodeReady };
      try {
        const {current,generation} = await readSelection(root,"dsh");
        if (!current) return {...base,generation,state:"missing" as const};
        const status = nodeReady && manager ? await manager.status("dsh") : undefined;
        if (status?.active) return {...base,generation:status.generation,state:"installed" as const,version:status.active.version};
      } catch {
        // 损坏的选择记录不能被当作首次安装，也不能阻断 Codex 设置。
      }
      return {...base,generation:0,state:"broken" as const};
    },
    async install(generation:number,version:string) {
      if (!manager || version !== dshVersion || !(await ready())) throw Error("DSH unavailable");
      return manager.change("dsh",generation,"install:"+version);
    },
  };
}
