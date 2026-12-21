import { expect, it } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngineManager } from "../src/codex-engine/engine-manager.js";
import {
  readSelection,
  publishSelection,
  hasReceipt,
} from "../src/codex-engine/runtime-selection.js";

it("shares duplicate work, recovers committed receipts and rejects competing targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "selection-"));
  try {
    await mkdir(join(root, ".selection-partial"));
    let calls = 0;
    const open = () =>
      createEngineManager({
        codex: {
          status: () => readSelection(root),
          committed: (generation: number, key: string) => hasReceipt(root, generation, key),
          apply: async (generation: number, key: string) => {
            calls++;
            const before = await readSelection(root);
            if (before.generation !== generation) throw Error("changed");
            await publishSelection(root, before, "codex-Abc123", key);
          },
        },
      });
    const manager = open();
    expect(manager.list()).toEqual(["codex"]);
    const run = () => manager.change("codex", 0, "install:1");
    const results = await Promise.all([run(), run()]);
    expect(calls).toBe(1);
    expect(results[0].generation).toBe(1);
    expect(await open().change("codex", 0, "install:1")).toEqual(results[0]);
    expect(calls).toBe(1);
    await expect(open().change("codex", 0, "install:2")).rejects.toThrow("changed");
    const peers = await Promise.all(
      [open(), open()].map((peer) => peer.change("codex", 1, "install:2")),
    );
    expect(peers.map((p) => p.generation)).toEqual([2, 2]);
    const race = await Promise.allSettled(
      ["install:3", "rollback"].map((key) => open().change("codex", 2, key)),
    );
    expect(race.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((await readSelection(root)).generation).toBe(3);
    await expect(run()).rejects.toThrow("changed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reports missing and damaged DSH selections without activating an unapproved version", async () => {
  const { desktopDsh } = await import("../src/codex-engine/dsh-manager.js");
  const root = await mkdtemp(join(tmpdir(), "dsh-settings-"));
  try {
    const engine = desktopDsh(root, process.execPath);
    expect(await engine.status()).toMatchObject({state:"missing", generation:0});
    await expect(engine.install(0,"invalid")).rejects.toThrow();
    await publishSelection(root, await readSelection(root,"dsh"), "dsh-ABC123", "install:test","dsh");
    expect(await engine.status()).toMatchObject({state:"broken"});
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});

it("rejects unverified Node without executing it", async () => {
  const { verifiedNode } = await import("../src/codex-engine/dsh-manager.js");
  expect(await verifiedNode(import.meta.filename)).toBe(false);
  expect(await verifiedNode(join(tmpdir(), "absent-node-26"))).toBe(false);
});

it("外部选择保留受管历史，拒绝过期请求和入口变动", async () => {
  const {bindExternal, verifyExternal} = await import("../src/codex-engine/external-runtime.js");
  const {writeFile} = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(),"external-"));
  const pkg = join(root,"node_modules/@deepseek-ai/dsh");
  await mkdir(join(pkg,"lib"),{recursive:true});
  const entry = join(pkg,"lib/bin.js");
  await writeFile(entry,'process.stdout.write("0.3.0-rc.4")');
  await writeFile(join(pkg,"package.json"),JSON.stringify({name:"@deepseek-ai/dsh",version:"0.3.0-rc.4"}));
  await publishSelection(root,await readSelection(root,"dsh"),"dsh-ABC123",undefined,"dsh");
  await bindExternal(root,"dsh",1,root,process.execPath);
  const active = await readSelection(root,"dsh");
  expect(active.current).toBe("dsh-ABC123");
  await expect(bindExternal(root,"dsh",1,null)).rejects.toThrow();
  await writeFile(entry,"// changed");
  await expect(verifyExternal("dsh",active.external!)).rejects.toThrow();
  await bindExternal(root,"dsh",2,null);
  expect((await readSelection(root,"dsh")).external).toBeUndefined();
});

it.runIf(process.platform === "darwin" && process.arch === "arm64")(
  "Codex 外部 npm 平台包只在显式绑定后使用，撤销后恢复原解析规则",
  async () => {
    const { bindExternal } = await import("../src/codex-engine/external-runtime.js");
    const { resolveCodexRuntime } = await import("../src/codex-engine/runtime.js");
    const { runtimeStore } = await import("../src/codex-engine/runtime-selection.js");
    const { writeFile, realpath } = await import("node:fs/promises");
    const base = await mkdtemp(join(tmpdir(), "codex-external-"));
    const env = { ZCODE_DATA_BASE_DIR: base, ZCODE_CODEX_LICENSE_PATH: join(base, "LICENSE") };
    const root = runtimeStore(env);
    const pkg = join(base, "node_modules/@openai/codex");
    const vendor = join(pkg, "node_modules/@openai/codex-darwin-arm64");
    const bin = join(vendor, "vendor/aarch64-apple-darwin/bin");
    await mkdir(bin, { recursive: true });
    const manifest = (version: string) => JSON.stringify({ name: "@openai/codex", version });
    await writeFile(join(pkg, "package.json"), manifest("0.144.6"));
    await expect(bindExternal(root, "codex", 0, base)).rejects.toThrow("Unsupported Codex");
    await writeFile(join(pkg, "package.json"), manifest("0.179.0"));
    await writeFile(join(vendor, "package.json"), manifest("0.179.0-darwin-arm64"));
    const executable = join(bin, "codex");
    await writeFile(executable, "#!/bin/sh\necho codex-cli 0.179.0\n", { mode: 0o700 });
    await expect(resolveCodexRuntime({ env })).rejects.toThrow("not installed");
    await bindExternal(root, "codex", 0, pkg);
    expect(await resolveCodexRuntime({ env })).toMatchObject({
      external: true, executable: await realpath(executable),
    });
    await bindExternal(root, "codex", 1, null);
    await expect(resolveCodexRuntime({ env })).rejects.toThrow("not installed");
  },
);
