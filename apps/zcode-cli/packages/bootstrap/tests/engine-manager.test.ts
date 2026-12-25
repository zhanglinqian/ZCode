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
    expect(await engine.status()).toMatchObject({
      state: "missing",
      generation: 0,
      source: "managed",
      installDirectory: root,
    });
    await expect(engine.install(0,"invalid")).rejects.toThrow();
    await publishSelection(root, await readSelection(root,"dsh"), "dsh-ABC123", "install:test","dsh");
    expect(await engine.status()).toMatchObject({
      state: "broken",
      source: "managed",
      installDirectory: root,
    });
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});

it("rejects unverified Node without executing it", async () => {
  const { verifiedNode } = await import("../src/codex-engine/dsh-manager.js");
  expect(await verifiedNode(import.meta.filename)).toBe(false);
  expect(await verifiedNode(join(tmpdir(), "absent-node-26"))).toBe(false);
});

it("旧外部绑定保留受管选择和代次，不解析外部入口", async () => {
  const { writeFile } = await import("node:fs/promises");
  for (const engine of ["codex", "dsh"] as const) {
    const root = await mkdtemp(join(tmpdir(), "legacy-selection-"));
    await mkdir(join(root, "selection-3"));
    const current = engine + "-ABC123";
    const external = { directory: "/missing", entry: "/missing/bin", version: "old", digest: "a".repeat(64) };
    await writeFile(join(root, "selection-3/state.json"), JSON.stringify({ current, previous: null, external }));
    expect(await readSelection(root, engine)).toEqual({ current, previous: null, generation: 3 });
  }
});

it.runIf(process.platform === "darwin")("应用同级工具目录迁移旧选择，保留回滚和原件", async () => {
  const { runtimeStore } = await import("../src/codex-engine/runtime-selection.js");
  const { vi } = await import("vitest");
  const base = await mkdtemp(join(tmpdir(), "tools-"));
  try {
    vi.stubEnv("ZCODE_DATA_BASE_DIR", base);
    vi.stubEnv("ZCODE_FENJUE_TOOLS_ROOT", "");
    vi.stubEnv("ZCODE_CODEX_LICENSE_PATH", join(base, "license"));
    for (const engine of ["codex", "dsh"] as const) {
      vi.stubEnv("ZCODE_FENJUE_TOOLS_ROOT", "");
      const old = runtimeStore(process.env, "darwin", process.arch, engine);
      for (const suffix of ["ABC123","XYZ789"]) {
        const id = engine + "-" + suffix;
        await mkdir(join(old,id),{recursive:true});
        await publishSelection(old,await readSelection(old,engine),id,undefined,engine);
      }
      const tools = join(base,"Fen Jue Tools");
      vi.stubEnv("ZCODE_FENJUE_TOOLS_ROOT",tools);
      const root = runtimeStore(process.env,"darwin",process.arch,engine);
      expect(root).toBe(join(tools,engine==="codex"?"codex":"deepseek-harness","darwin-"+process.arch));
      const before = await readSelection(old,engine);
      expect(await Promise.all([readSelection(root,engine),readSelection(root,engine)])).toEqual([before,before]);
      await publishSelection(root,before,before.previous,undefined,engine);
      expect((await readSelection(root,engine)).generation).toBe(3);
      expect(await readSelection(old,engine)).toEqual(before);
    }
  } finally { vi.unstubAllEnvs(); }
});

it("Windows 与 macOS 工具根按引擎和平台分目录，缺许可时回落数据根", async () => {
  const { runtimeStore } = await import("../src/codex-engine/runtime-selection.js");
  const tools = join(tmpdir(), "Fen Jue Tools", "tools");
  const env = {
    ZCODE_DATA_BASE_DIR: join(tmpdir(), "zcode-data-root"),
    ZCODE_FENJUE_TOOLS_ROOT: tools,
    ZCODE_CODEX_LICENSE_PATH: "license",
  };
  expect(runtimeStore(env, "win32", "x64", "codex")).toBe(join(tools, "codex", "win32-x64"));
  expect(runtimeStore(env, "win32", "x64", "dsh")).toBe(
    join(tools, "deepseek-harness", "win32-x64"),
  );
  expect(runtimeStore(env, "darwin", "arm64", "dsh")).toBe(
    join(tools, "deepseek-harness", "darwin-arm64"),
  );
  // 非焚诀托管环境（无独立许可或非 darwin/win32）仍落产品数据根。
  expect(runtimeStore({ ...env, ZCODE_CODEX_LICENSE_PATH: "" }, "win32", "x64", "dsh")).toBe(
    join(tmpdir(), "zcode-data-root", ".zcode", "dsh-runtimes", "win32-x64"),
  );
  expect(runtimeStore(env, "linux", "x64", "codex")).toBe(
    join(tmpdir(), "zcode-data-root", ".zcode", "codex-runtimes", "linux-x64"),
  );
});

it.runIf(process.platform === "win32")(
  "Windows 安装目录工具根迁移旧受管选择，保留回滚和原件",
  async () => {
    const { runtimeStore } = await import("../src/codex-engine/runtime-selection.js");
    const { vi } = await import("vitest");
    const base = await mkdtemp(join(tmpdir(), "tools-win-"));
    try {
      vi.stubEnv("ZCODE_DATA_BASE_DIR", base);
      vi.stubEnv("ZCODE_CODEX_LICENSE_PATH", join(base, "license"));
      const tools = join(base, "resources", "tools");
      await mkdir(tools, { recursive: true });
      for (const engine of ["codex", "dsh"] as const) {
        vi.stubEnv("ZCODE_FENJUE_TOOLS_ROOT", "");
        const old = runtimeStore(process.env, "win32", process.arch, engine);
        for (const suffix of ["ABC123", "XYZ789"]) {
          const id = engine + "-" + suffix;
          await mkdir(join(old, id), { recursive: true });
          await publishSelection(old, await readSelection(old, engine), id, undefined, engine);
        }
        vi.stubEnv("ZCODE_FENJUE_TOOLS_ROOT", tools);
        const root = runtimeStore(process.env, "win32", process.arch, engine);
        expect(root).toBe(
          join(tools, engine === "codex" ? "codex" : "deepseek-harness", "win32-" + process.arch),
        );
        const before = await readSelection(old, engine);
        expect(await Promise.all([readSelection(root, engine), readSelection(root, engine)])).toEqual(
          [before, before],
        );
        await publishSelection(root, before, before.previous, undefined, engine);
        expect((await readSelection(root, engine)).generation).toBe(3);
        expect(await readSelection(old, engine)).toEqual(before);
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(base, { recursive: true, force: true });
    }
  },
);
