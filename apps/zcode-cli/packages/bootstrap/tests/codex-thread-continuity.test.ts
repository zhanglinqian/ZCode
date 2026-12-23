import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import type { SessionEntryInfo } from "@zcode/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRegistryBackedTestApp,
  createTestProviderRegistry,
} from "./helpers/registry-backed-test-app.js";

const directories: string[] = [];
const previousBin = process.env.ZCODE_CODEX_BIN;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (previousBin === undefined) delete process.env.ZCODE_CODEX_BIN;
  else process.env.ZCODE_CODEX_BIN = previousBin;
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const THREAD_BINDING_TYPE = "runtime/engine_thread_binding";

async function writeCodexFixture(root: string) {
  const counterPath = join(root, "thread-counter.txt");
  const requestPath = join(root, "requests.jsonl");
  const script = join(root, "codex.cjs");
  const executable = process.platform === "win32" ? join(root, "codex.cmd") : script;
  await writeFile(counterPath, "0");
  await writeFile(
    script,
    `#!${process.execPath}
const readline = require('node:readline');
const fs = require('node:fs');
const send = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
const counterPath = ${JSON.stringify(counterPath)};
const requestPath = ${JSON.stringify(requestPath)};
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  fs.appendFileSync(requestPath, JSON.stringify({ method: m.method, params: m.params }) + '\\n');
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  else if (m.method === 'thread/start') {
    const count = Number(fs.readFileSync(counterPath, 'utf8')) + 1;
    fs.writeFileSync(counterPath, String(count));
    send({ id: m.id, result: { thread: { id: 'thread-' + count } } });
  } else if (m.method === 'thread/resume') {
    send({ id: m.id, result: {
      thread: { id: m.params.threadId },
      model: 'synthetic',
      cwd: process.cwd(),
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
    } });
  } else if (m.method === 'thread/inject_items') {
    send({ id: m.id, result: {} });
  } else if (m.method === 'turn/start') {
    send({ id: m.id, result: { turn: { id: 'turn-' + m.params.threadId } } });
    send({ method: 'item/agentMessage/delta', params: { itemId: 'answer', delta: 'ok' } });
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  } else send({ id: m.id, result: {} });
});
`,
  );
  if (process.platform === "win32")
    await writeFile(executable, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  else await chmod(executable, 0o755);
  vi.stubEnv("ZCODE_CODEX_LICENSE_PATH", "");
  process.env.ZCODE_CODEX_BIN = executable;
  return {
    requests: async () =>
      (await readFile(requestPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { method: string; params: Record<string, any> }),
  };
}

describe("Codex 连续对话线程绑定", () => {
  it("连续回合、冷重启、dirty 与 mode 变化按绑定规则恢复或回退", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-codex-continuity-"));
    directories.push(root);
    const fixture = await writeCodexFixture(root);
    const dbPath = join(root, "sessions.sqlite");
    const registry = createTestProviderRegistry();
    const common = {
      env: { ZCODE_STORAGE_DIR: join(root, "app-storage"), ZCODE_HOME: root },
      skipUserConfig: true,
      providerRegistry: registry,
      runtimeConfig: { workingDirectory: root, mcp: { enabled: false } },
    } as const;
    let store = await createSqliteSessionStore({ dbPath });
    let app = await createRegistryBackedTestApp({ ...common, sessionStore: store });
    try {
      const sessionId = app.sessionId;
      await app.runtime.setExecutionEngine({ kind: "codex", modelId: "synthetic" });
      await app.runtime.executeTurn("first");
      await app.runtime.setExecutionEngine({ kind: "zcode" });
      await app.runtime.setExecutionEngine({ kind: "codex", modelId: "alternate" });
      await app.runtime.executeTurn("second");

      const firstTwo = await fixture.requests();
      expect(firstTwo.filter(({ method }) => method === "thread/start")).toHaveLength(1);
      expect(firstTwo.filter(({ method }) => method === "thread/resume")).toEqual([
        { method: "thread/resume", params: { threadId: "thread-1", model: "alternate", excludeTurns: true } },
      ]);
      expect(firstTwo.filter(({ method }) => method === "turn/start").at(-1)?.params.model).toBe("alternate");
      const firstInjectCount = firstTwo.filter(({ method }) => method === "thread/inject_items").length;
      const cleanEntries = await store.sessionEntries({
        sessionID: sessionId,
        type: THREAD_BINDING_TYPE,
      });
      expect(cleanEntries.at(-1)?.data).toMatchObject({
        engine: "codex",
        threadId: "thread-1",
        state: "clean",
      });
      await app.close?.();
      store.close();
      store = await createSqliteSessionStore({ dbPath });
      app = await createRegistryBackedTestApp({ ...common, sessionStore: store, sessionId, resume: true });
      await app.resume();
      await app.runtime.executeTurn("third");

      const afterRestart = await fixture.requests();
      expect(afterRestart.filter(({ method }) => method === "thread/start")).toHaveLength(1);
      expect(afterRestart.filter(({ method }) => method === "thread/resume")).toHaveLength(2);
      expect(
        afterRestart.filter(({ method }) => method === "thread/inject_items"),
      ).toHaveLength(firstInjectCount);

      const cleanBeforeDirty = await store.sessionEntries({
        sessionID: sessionId,
        type: THREAD_BINDING_TYPE,
      });
      const latest = cleanBeforeDirty.at(-1) as SessionEntryInfo;
      await store.saveSessionEntry({
        ...latest,
        data: { ...(latest.data as Record<string, unknown>), state: "dirty" },
      });
      await app.runtime.executeTurn("fourth");
      const afterDirty = await fixture.requests();
      expect(afterDirty.filter(({ method }) => method === "thread/start")).toHaveLength(2);
      expect(
        afterDirty.filter(({ method }) => method === "thread/inject_items").length,
      ).toBeGreaterThan(firstInjectCount);

      await app.setMode("yolo");
      await app.runtime.executeTurn("fifth");
      const afterMode = await fixture.requests();
      expect(afterMode.filter(({ method }) => method === "thread/start")).toHaveLength(3);
      expect(afterMode.filter(({ method }) => method === "thread/resume")).toHaveLength(2);
    } finally {
      await app.close?.();
      store.close();
    }
  });
});
