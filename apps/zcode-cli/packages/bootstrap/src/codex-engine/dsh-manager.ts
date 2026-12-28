import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { createEngineManager } from "./engine-manager.js";
import { dshVersion, stageDsh } from "./dsh-install.js";
import { compatibleNode } from "./dsh-release.js";
import { hasReceipt, publishSelection, readSelection, runtimeStore } from "./runtime-selection.js";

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
        await mkdir(root, { recursive: true, mode: 0o700 });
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

// 仅识别经发行清单核对的 26.15.1 官方归档内的原始可执行文件。
const hashes = new Map([
  ["darwin-arm64","7bc30ef77e903a8c55b5a37593066215598f18069d0f054d4b90db5011749470"],
  ["linux-x64","6ed25b3b5f44fc7cc4802bd4e71535b0a55a0b693f4d60c7f134b0ee06042a33"],
  ["win32-x64","b1ace379282a421fdd144e7b4b6870bec23daba268f8919e3405b307d7c5500e"],
]);

// Node 摘要与版本只随文件身份变化；设置页每次读取状态不必重复哈希上百 MB 的二进制。
async function nodeIdentity(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path, { bigint: true });
    if (!info.isFile()) return undefined;
    return [info.ino, info.mtimeNs, info.size].join(":");
  } catch {
    return undefined;
  }
}

const verifiedNodeCache = new Map<string, { identity: string; ok: boolean }>();
const verifiedNodeLoads = new Map<string, Promise<boolean>>();
const nodeReadyCache = new Map<string, { identity: string; ok: boolean }>();

export async function verifiedNode(path:string) {
  const expected = hashes.get(process.platform+"-"+process.arch);
  if (!expected || !isAbsolute(path)) return false;
  const identity = await nodeIdentity(path);
  if (identity) {
    const cached = verifiedNodeCache.get(path);
    if (cached?.identity === identity) return cached.ok;
    const pending = verifiedNodeLoads.get(path);
    if (pending) return pending;
  }
  const load = (async () => {
    try {
      const hash=createHash("sha256");
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      const ok = hash.digest("hex")===expected;
      if (identity) verifiedNodeCache.set(path, { identity, ok });
      return ok;
    } catch {
      return false;
    } finally {
      verifiedNodeLoads.delete(path);
    }
  })();
  if (identity) verifiedNodeLoads.set(path, load);
  return load;
}

function miseNode() {
  const base = process.env.MISE_DATA_DIR || (process.platform === "win32"
    ? join(process.env.LOCALAPPDATA || join(homedir(),"AppData","Local"),"mise")
    : join(homedir(),".local","share","mise"));
  return join(base,"installs","node","26.15.1",process.platform==="win32"?"node.exe":"bin/node");
}

export function desktopDsh(
  root = runtimeStore(process.env, process.platform, process.arch, "dsh"),
  override = process.env.FENJUE_DSH_NODE?.trim(),
) {
  const cli = !process.versions.electron && compatibleNode(process.version);
  const node = override || (cli ? process.execPath : miseNode());
  const verify = !override && !cli;
  const manager = isAbsolute(node) ? createDshManager(root, node) : undefined;
  async function ready() {
    if (!manager) return false;
    const identity = await nodeIdentity(node);
    if (identity) {
      const cached = nodeReadyCache.get(node);
      if (cached?.identity === identity) return cached.ok;
    }
    let ok = false;
    if (!verify || (await verifiedNode(node))) {
      try {
        const { stdout } = await promisify(execFile)(node, ["--version"], {
          env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, timeout: 10000,
        });
        ok = compatibleNode(stdout.trim());
      } catch {
        ok = false;
      }
    }
    if (identity) nodeReadyCache.set(node, { identity, ok });
    return ok;
  }
  return {
    async status() {
      const nodeReady = await ready();
      const base = { candidate: dshVersion, nodeReady, source: "managed" as const, installDirectory: root };
      try {
        const { current, generation } = await readSelection(root, "dsh");
        const installDirectory = current ? join(root, current) : root;
        if (!current) return { ...base, installDirectory, generation, state: "missing" as const };
        const status = nodeReady && manager ? await manager.status("dsh") : undefined;
        if (status?.active)
          return {
            ...base,
            installDirectory,
            generation: status.generation,
            state: "installed" as const,
            version: status.active.version,
          };
      } catch {
        // 损坏的选择记录不能被当作首次安装，也不能阻断 Codex 设置。
      }
      return {...base,generation:0,state:"broken" as const};
    },
    async runtime() {
      if (!manager || !(await ready())) throw Error("DeepSeek Harness requires compatible Node.js");
      const {active} = await manager.status("dsh");
      if (!active) throw Error("DeepSeek Harness is not installed");
      return {node,entry:active.entry};
    },
    async install(generation:number,version:string) {
      if (!manager || version !== dshVersion || !(await ready())) throw Error("DSH unavailable");
      return manager.change("dsh",generation,"install:"+version);
    },
  };
}
