import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRootTraceContext,
  createSessionId,
  runWithModelInvocationContext,
  type ModelRequest,
} from "@zcode/contracts";
import { createCodexEngineModel } from "../src/codex-engine/index.js";

const directories: string[] = [];
const previousBin = process.env.ZCODE_CODEX_BIN;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (previousBin === undefined) delete process.env.ZCODE_CODEX_BIN;
  else process.env.ZCODE_CODEX_BIN = previousBin;
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const request: ModelRequest = {
  messages: [
    { role: "user", content: "earlier" },
    { role: "assistant", content: "earlier answer" },
    { role: "user", content: "continue" },
  ],
};

async function fixture(
  behavior: { resumeError?: "missing" | "busy" | "unknown"; turnFails?: boolean } = {},
  port: {
    claimThread: (runtimeIdentity: string) => Promise<string | undefined> | string | undefined;
    beginThread: (
      threadId: string,
      runtimeIdentity: string,
    ) => Promise<boolean> | boolean;
  },
) {
  const directory = await mkdtemp(join(tmpdir(), "fenjue-codex-thread-"));
  directories.push(directory);
  const configPath = join(directory, "behavior.json");
  const requestPath = join(directory, "requests.jsonl");
  const script = join(directory, "codex.cjs");
  const executable = process.platform === "win32" ? join(directory, "codex.cmd") : script;
  await writeFile(configPath, JSON.stringify(behavior));
  await writeFile(
    script,
    `#!${process.execPath}
const readline = require('node:readline');
const fs = require('node:fs');
const behavior = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'));
const send = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
let threadCount = 0;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  fs.appendFileSync(${JSON.stringify(requestPath)}, JSON.stringify({ method: m.method, params: m.params }) + '\\n');
  if (m.method === 'initialize') send({ id: m.id, result: {} });
  else if (m.method === 'thread/start') {
    threadCount += 1;
    send({ id: m.id, result: { thread: { id: 'fresh-' + threadCount } } });
  } else if (m.method === 'thread/resume') {
    const errors = {
      missing: 'no rollout found for thread id ' + m.params.threadId,
      busy: 'thread ' + m.params.threadId + ' already has an active writer',
      unknown: 'thread store temporarily unavailable',
    };
    if (behavior.resumeError) send({ id: m.id, error: { code: -32600, message: errors[behavior.resumeError] } });
    else send({ id: m.id, result: { thread: { id: m.params.threadId }, model: 'synthetic', cwd: process.cwd() } });
  } else if (m.method === 'thread/inject_items') {
    send({ id: m.id, result: {} });
  } else if (m.method === 'turn/start') {
    if (behavior.turnFails) {
      send({ id: m.id, error: { code: -32000, message: 'turn failed' } });
      return;
    }
    send({ id: m.id, result: { turn: { id: 'turn-' + threadCount } } });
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
  const model = createCodexEngineModel({
    workspacePath: directory,
    modelId: "synthetic",
    sessionId: createSessionId("synthetic"),
    traceContext: createRootTraceContext({ sessionId: createSessionId("synthetic") }),
    mode: "guarded",
    threadContinuation: port,
  });
  return {
    model,
    releaseThread: () => writeFile(configPath, "{}"),
    requests: async () =>
      (await readFile(requestPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { method: string; params: Record<string, any> }),
  };
}

async function consume(model: ReturnType<typeof createCodexEngineModel>) {
  const chunks: string[] = [];
  for await (const event of model.streamText(request)) {
    if (event.type === "text_delta") chunks.push(event.text);
  }
  return chunks;
}

describe("Codex thread continuation", () => {
  it("补入其他引擎的已结算消息后再启动当前回合", async () => {
    const probe = await fixture({}, {
      claimThread: async (_, onGap) => {
        onGap?.([{ role: "user", content: "external" }, { role: "assistant", content: "reply" }]);
        return "thread-existing";
      },
      beginThread: async () => true,
    });
    expect(await consume(probe.model)).toEqual(["ok"]);
    const calls = (await probe.requests()).filter(({ method }) => method !== "initialize");
    expect(calls.map(({ method }) => method)).toEqual(["thread/resume", "thread/inject_items", "turn/start"]);
    expect(calls[1]?.params.items.map((item: any) => item.content[0].text)).toEqual(["external", "reply"]);
  });

  it("resumes a clean thread without thread/start or history re-injection", async () => {
    const beginCalls: string[] = [];
    const fixtureResult = await fixture(
      {},
      {
        claimThread: async () => "thread-existing",
        beginThread: async (threadId) => {
          beginCalls.push(threadId);
          return true;
        },
      },
    );
    expect(await consume(fixtureResult.model)).toEqual(["ok"]);
    const requests = await fixtureResult.requests();
    expect(requests.filter(({ method }) => method === "thread/resume")).toEqual([
      { method: "thread/resume", params: { threadId: "thread-existing", model: "synthetic", excludeTurns: true } },
    ]);
    expect(requests.some(({ method }) => method === "thread/start")).toBe(false);
    expect(requests.some(({ method }) => method === "thread/inject_items")).toBe(false);
    expect(beginCalls).toEqual(["thread-existing"]);
    expect(requests.find(({ method }) => method === "turn/start")?.params.threadId).toBe(
      "thread-existing",
    );
  });

  it("falls back to a fresh thread + injected history when resume fails before turn/start", async () => {
    const beginCalls: string[] = [];
    const fixtureResult = await fixture(
      { resumeError: "missing" },
      {
        claimThread: async () => "thread-stale",
        beginThread: async (threadId) => {
          beginCalls.push(threadId);
          return true;
        },
      },
    );
    expect(await consume(fixtureResult.model)).toEqual(["ok"]);
    const requests = await fixtureResult.requests();
    const methods = requests.map(({ method }) => method);
    expect(methods).toEqual([
      "initialize",
      "thread/resume",
      "thread/start",
      "thread/inject_items",
      "turn/start",
    ]);
    expect(requests.find(({ method }) => method === "turn/start")?.params.threadId).toBe("fresh-1");
    expect(beginCalls).toEqual(["fresh-1"]);
  });

  it.each([
    ["busy", "Codex 会话正被另一客户端占用"],
    ["unknown", "暂时无法恢复 Codex 会话"],
  ] as const)("preserves the binding on a %s resume error and retries the original thread", async (resumeError, message) => {
    const beginThread = vi.fn(async () => true);
    const probe = await fixture(
      { resumeError },
      { claimThread: async () => "thread-existing", beginThread },
    );

    await expect(consume(probe.model)).rejects.toThrow(message);
    expect(beginThread).not.toHaveBeenCalled();
    expect((await probe.requests()).map(({ method }) => method)).toEqual([
      "initialize",
      "thread/resume",
    ]);

    await probe.releaseThread();
    expect(await consume(probe.model)).toEqual(["ok"]);
    const requests = await probe.requests();
    expect(requests.map(({ method }) => method)).toEqual([
      "initialize",
      "thread/resume",
      "initialize",
      "thread/resume",
      "turn/start",
    ]);
    expect(requests.at(-1)?.params.threadId).toBe("thread-existing");
    expect(beginThread).toHaveBeenCalledTimes(1);
  });

  it("abandons a resumed thread and rebuilds if dirty state cannot be persisted", async () => {
    const beginCalls: string[] = [];
    const fixtureResult = await fixture(
      {},
      {
        claimThread: async () => "thread-existing",
        beginThread: async (threadId) => {
          beginCalls.push(threadId);
          return threadId === "fresh-1";
        },
      },
    );
    expect(await consume(fixtureResult.model)).toEqual(["ok"]);
    const requests = await fixtureResult.requests();
    expect(requests.map(({ method }) => method)).toEqual([
      "initialize",
      "thread/resume",
      "thread/start",
      "thread/inject_items",
      "turn/start",
    ]);
    expect(requests.find(({ method }) => method === "turn/start")?.params.threadId).toBe("fresh-1");
    expect(beginCalls).toEqual(["thread-existing", "fresh-1"]);
  });

  it.each(["goal_completion_verification", "context_compaction"] as const)("does not read or write thread continuation during %s", async (operation) => {
    const claimThread = vi.fn();
    const beginThread = vi.fn();
    const fixtureResult = await fixture({}, { claimThread, beginThread });
    const result = await runWithModelInvocationContext(
      { modelCall: { operation } },
      async () => operation === "goal_completion_verification"
        ? (await fixtureResult.model.generateText(request)).text
        : (await consume(fixtureResult.model)).join(""),
    );
    expect(result).toBe("ok");
    expect(claimThread).not.toHaveBeenCalled();
    expect(beginThread).not.toHaveBeenCalled();
    const requests = await fixtureResult.requests();
    expect(requests.find(({ method }) => method === "thread/start")?.params.ephemeral).toBe(true);
    expect(requests.some(({ method }) => method === "thread/resume")).toBe(false);
  });

  it("does not retry a fresh thread after turn/start has been issued", async () => {
    const beginCalls: string[] = [];
    const fixtureResult = await fixture(
      { turnFails: true },
      {
        claimThread: async () => "thread-existing",
        beginThread: async (threadId) => {
          beginCalls.push(threadId);
          return true;
        },
      },
    );
    await expect(consume(fixtureResult.model)).rejects.toThrow("turn failed");
    const requests = await fixtureResult.requests();
    expect(requests.map(({ method }) => method)).toEqual([
      "initialize",
      "thread/resume",
      "turn/start",
    ]);
    expect(beginCalls).toEqual(["thread-existing"]);
  });
});
