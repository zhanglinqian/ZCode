import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodexModelCatalog } from "../src/codex-engine/model-catalog.js";

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  delete process.env.ZCODE_CODEX_BIN;
  for (const directory of directories.splice(0))
    // 与 codex-engine.test.ts 同理：Windows 上 cmd 子进程可能仍短暂占用夹具目录。
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

type Live = "ok" | "empty" | "error" | "stall";
type Local = "ok" | "fail" | "garbage";

/** 独立假入口：不触碰真实登录、历史与工作区；按参数决定实时与本地目录各自的行为。 */
async function fixture(
  live: Live,
  local: Local,
  options: { stallMs?: number; liveTimeoutMs?: number } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "fenjue-codex-catalog-test-"));
  directories.push(directory);
  const script = join(directory, "codex.cjs");
  const executable = process.platform === "win32" ? join(directory, "codex.cmd") : script;
  /** 假入口每次被启动都追加首个参数，用来断言缓存与并发合并。 */
  const count = join(directory, "spawns");
  await writeFile(
    script,
    `#!${process.execPath}\n
const fs = require('node:fs');
const args = process.argv.slice(2);
const count = ${JSON.stringify(join(directory!, "spawns"))};
fs.appendFileSync(count, args[0] + '\\n');
if (args[0] === '--version') { process.stdout.write('codex-cli 1.2.3-alpha.2'); process.exit(0); }
const localModels = [
  { slug: 'local-visible', display_name: 'Local Visible', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'max' }, { effort: 'ultra' }, { effort: 'persistent' }], default_reasoning_level: 'high' },
  { slug: 'local-hidden', display_name: 'Local Hidden', visibility: 'hide' },
];
if (args[0] === 'debug') {
  if ('${local}' === 'fail') process.exit(3);
  if ('${local}' === 'garbage') { process.stdout.write('not json'); process.exit(0); }
  process.stdout.write(JSON.stringify({ models: localModels }));
  process.exit(0);
}
const readline = require('node:readline');
const send = x => process.stdout.write(JSON.stringify(x) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') { send({ id: m.id, result: {} }); return; }
  if (m.method === 'model/list') {
    if ('${live}' === 'stall') return;
    if ('${live}' === 'error' || (process.env.CODEX_HOME && fs.existsSync(require('node:path').join(process.env.CODEX_HOME, 'offline')))) { send({ id: m.id, error: { code: -1, message: 'synthetic' } }); return; }
    const models = '${live}' === 'empty' ? [] : [
      { id: 'live-visible', model: 'live-visible', displayName: 'Live Visible', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }, { reasoningEffort: 'max' }, { reasoningEffort: 'ultra' }, { reasoningEffort: 'persistent' }], defaultReasoningEffort: 'high' },
      { id: 'live-hidden', model: 'live-hidden', displayName: 'Live Hidden', hidden: true },    ];
    setTimeout(() => send({ id: m.id, result: m.params.cursor ? { data: models, nextCursor: null } : { data: [], nextCursor: "second" } }), ${options.stallMs ?? 0});
  }
});`,
  );
  if (process.platform === "win32")
    await writeFile(executable, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  await chmod(executable, 0o755);
  // 夹具模拟独立 CLI，避免继承焚诀打包态标记后启动真实引擎。
  vi.stubEnv("ZCODE_CODEX_LICENSE_PATH", "");
  process.env.ZCODE_CODEX_BIN = executable;
  let now = 1_000_000;
  const failures: {stage: string; reason: string; elapsedMs: number}[] = [];
  return {
    failures,
    spawnLog: () =>
      (existsSync(count) ? readFileSync(count, "utf8") : "").split("\n").filter(Boolean),
    advance: (ms: number) => {
      now += ms;
    },
    catalog: createCodexModelCatalog({
      onLiveFailure: (event) => failures.push(event),
      ttlMs: 60_000,
      liveTimeoutMs: options.liveTimeoutMs,
      now: () => now,
    }),
  };
}

describe("Codex model catalog", () => {
  it("prefers the live account list and drops hidden entries", async () => {
    const f = await fixture("ok", "ok");
    const catalog = await f.catalog.get();
    expect(f.failures).toEqual([]);
    expect(catalog).toEqual({
      source: "live",
      fetchedAt: 1_000_000,
      models: [{ id: "live-visible", displayName: "Live Visible", reasoningEfforts: ["low", "high", "max", "ultra"], defaultReasoningEffort: "high" }],
    });
    expect(f.spawnLog()).toEqual(["app-server"]);
  });

  it("falls back to the local catalog when the live list is empty or fails", async () => {
    for (const live of ["empty", "error"] as const) {
      const f = await fixture(live, "ok");
      const catalog = await f.catalog.get();
      expect(catalog).toEqual({
        source: "local",
        fetchedAt: 1_000_000,
        models: [{ id: "local-visible", displayName: "Local Visible", reasoningEfforts: ["low", "high", "max", "ultra"], defaultReasoningEffort: "high" }],
      });
      expect(f.spawnLog()).toEqual(["app-server", "debug"]);
      f.advance(30_000);
      expect(f.catalog.peek()).toBeNull();
    }
  });

  it("treats a stalled live list as unavailable and still uses the local catalog", async () => {
    const f = await fixture("stall", "ok", { liveTimeoutMs: 1_500 });
    const catalog = await f.catalog.get();
    expect(catalog?.source).toBe("local");
    expect(f.failures).toEqual([expect.objectContaining({ reason: "timeout" })]);
  });

  it("returns null when neither source yields a catalog", async () => {
    for (const [live, local] of [
      ["empty", "fail"],
      ["error", "garbage"],
    ] as const) {
      const f = await fixture(live, local);
      expect(await f.catalog.get()).toBeNull();
      const first = f.spawnLog();
      await f.catalog.get();
      expect(f.spawnLog()).toEqual(first);
      f.advance(5_000);
      await f.catalog.get();
      expect(f.spawnLog()).toEqual([...first, ...first]);
    }
  });

  it("caches per process, merges concurrent requests and refreshes after the TTL", async () => {
    const f = await fixture("ok", "ok", { stallMs: 300 });
    expect(f.catalog.peek()).toBeNull();
    const [first, second] = await Promise.all([f.catalog.get(), f.catalog.get()]);
    expect(first).toEqual(second);
    expect(f.spawnLog()).toEqual(["app-server"]);
    expect(f.catalog.peek()).toEqual(first);
    await f.catalog.get();
    expect(f.spawnLog()).toEqual(["app-server"]);
    f.advance(60_001);
    expect(f.catalog.peek()).toBeNull();
    await f.catalog.get();
    expect(f.spawnLog()).toEqual(["app-server", "app-server"]);
  });
});

it("manual refresh skips TTL and shares the in-flight read", async () => {
  const f = await fixture("ok", "fail");
  const first = await f.catalog.get();
  f.advance(10);
  const [second, shared] = await Promise.all([f.catalog.refresh(), f.catalog.refresh()]);
  expect(second?.fetchedAt).toBe(first!.fetchedAt + 10);
  expect(shared).toEqual(second);
  expect(f.spawnLog()).toEqual(["app-server", "app-server"]);
});

it("compares stable releases against the actual executable, including prerelease builds", async () => {
  const { compareStable } = await import("../src/codex-engine/runtime-info.js");
  expect(compareStable("0.171.0-alpha.13.2", "0.171.0")).toBe("update");
  expect(compareStable("0.180.0-alpha.8", "0.179.0")).toBe("ahead");
  expect(compareStable("1.10.0+test", "1.10.0")).toBe("current");
  expect(compareStable("1.9.0", "1.10.0")).toBe("update");
  expect(() => compareStable("bad", "1.0.0")).toThrow();
});

it("preserves a known account on failure and discards its history after external sign-in changes", async () => {
  const previous = process.env.CODEX_HOME;
  const home = await mkdtemp(join(tmpdir(), "codex-identity-"));
  directories.push(home);
  process.env.CODEX_HOME = home;
  try {
    await writeFile(join(home, "auth.json"), "fixture-A");
    const f = await fixture("ok", "fail");
    const first = await f.catalog.get();
    expect(first?.source).toBe("live");
    // 登录材料保持不变，目录读取失败时允许显示相同身份的过期数据。
    const marker = join(home, "offline");
    await writeFile(marker, "offline");
    expect(await f.catalog.refresh()).toEqual(first);
    expect(f.catalog.status().stale).toBe(true);
    await writeFile(join(home, "auth.json"), "fixture-account-B");
    expect(await f.catalog.get()).toBeNull();
    expect(f.catalog.status().stale).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
});

it("reads the override without networking and reports registry failure independently", async () => {
  const { readCodexVersion } = await import("../src/codex-engine/runtime-info.js");
  await fixture("ok", "fail");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  try {
    expect(await readCodexVersion(false)).toEqual({
      kind: "version", version: "1.2.3-alpha.2", source: "override",
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(await readCodexVersion(true)).toEqual({ kind: "error", reason: "registry" });
    expect(fetch).toHaveBeenCalledWith("https://registry.npmjs.org/@openai/codex/latest", expect.anything());
    fetch.mockResolvedValue(Response.json({ name: "@openai/codex", version: "1.2.3" }));
    expect(await readCodexVersion(true)).toMatchObject({
      kind: "version", release: { version: "1.2.3", status: "update" },
    });
    process.env.ZCODE_CODEX_BIN = join(directories[0]!, "missing.exe");
    expect(await readCodexVersion(false)).toEqual({ kind: "error", reason: "runtime" });
  } finally {
    fetch.mockRestore();
  }
});

it("discards stale models after account reset even when credential metadata is unchanged", async () => {
  const previous = process.env.CODEX_HOME;
  const home = await mkdtemp(join(tmpdir(), "codex-account-reset-"));
  directories.push(home);
  process.env.CODEX_HOME = home;
  try {
    await writeFile(join(home, "auth.json"), "fixture");
    const f = await fixture("ok", "fail");
    expect((await f.catalog.get())?.source).toBe("live");
    await writeFile(join(home, "offline"), "offline");
    const pending = f.catalog.refresh();
    const reset = f.catalog.reset();
    expect(await pending).not.toBeNull();
    expect(await reset).toBeNull();
    expect(f.catalog.peek()).toBeNull();
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
});
