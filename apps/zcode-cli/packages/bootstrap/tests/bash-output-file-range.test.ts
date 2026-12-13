import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import { DatabaseSync } from "node:sqlite";
import { createSessionId, type SessionId } from "@zcode/contracts";
import {
  ApiKeyAccessConfig,
  ModelConfig,
  ModelOptionSpecsConfig,
  ModelPropertiesConfig,
  ProviderApiConfig,
  ProviderConfig,
  ProviderRegistry,
} from "@zcode/provider";
import { createZCodeApp } from "../src/app/create-app.js";
import type { ZCodeApp, ZCodeAppOptions } from "../src/app/types.js";
import { createModelAdapter } from "../src/model-factory.js";
import { createRuntimeAiSdkModelExecutionConfig } from "../src/model-config.js";

// 会话导出全量（documents/方案设计/会话导出Markdown方案.md §3.5，只读方案）——宿主层。
// 网关层的授权用例在 v4-cold-resume.test.ts（宿主是桩）。这里补的是只有真实运行才能证明的三件事：
//   1. 会话库里确实存着 serialization.artifactPath（不是手写进去的，是执行器真跑一次 Bash 留下的）；
//   2. 用生产形态的根（storage.dir 下的 cli/exec + 真实 tmpdir()）校验认得执行器产出的路径；
//   3. 分片读回的字节与原文件逐字节相同。
//
// 前提（core/src/tool/handlers/bash.ts）：persistOutput = run_in_background ? "always" : "on_truncate"。
// 所以只有两种调用有输出文件——后台命令（总是落盘）、输出超过 30 KB 的前台命令（MAX_INLINE_OUTPUT_BYTES）。
// 30 KB 以内的前台命令从不落盘：库里没有 artifactPath，也没有文件可读；它的全文本来就在协议行的 text 里，
// 导出器不会对它发起查询。下面每条「读得到」的用例因此都必须用这两种调用之一。
// 除「库记录被篡改」那条用例（它为了构造攻击场景改写自己临时库里的一个字段）外，不对会话库做任何写入。

const PROVIDER_ID = "bash-output-read";
const MODEL_ID = "bash-output-read-model";

type Block = Record<string, unknown> & { type?: string };
type WireBody = { messages: Array<{ role: string; content: string | Block[] }> };

let previousStorageDir: string | undefined;

beforeEach(() => {
  previousStorageDir = process.env.ZCODE_STORAGE_DIR;
});

afterEach(() => {
  if (previousStorageDir === undefined) delete process.env.ZCODE_STORAGE_DIR;
  else process.env.ZCODE_STORAGE_DIR = previousStorageDir;
});

interface Harness {
  app: ZCodeApp;
  sessionStore: Awaited<ReturnType<typeof createSqliteSessionStore>>;
  dbPath: string;
  close(): Promise<void>;
}

/**
 * 起一个真 app（自建执行器 → 能力应注册）和一个只会发一次 Bash 调用的假模型。
 * 与 bash-model-result-wire.e2e.test.ts 的夹具同构，区别是 app 保持存活，供用例在关闭前调宿主端口。
 */
async function runBash(
  toolCallId: string,
  input: Record<string, unknown>,
  appOptions: { executionPort?: ZCodeAppOptions["executionPort"] } = {},
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "zcode-bash-output-read-"));
  const workspace = join(root, "workspace");
  const storageDir = join(root, "storage");
  const home = join(root, "home");
  await Promise.all([
    mkdir(workspace, { recursive: true }),
    mkdir(home, { recursive: true }),
  ]);
  process.env.ZCODE_STORAGE_DIR = storageDir;

  let calls = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (!req.url?.includes("/messages")) {
      res.writeHead(404).end("{}");
      return;
    }
    calls += 1;
    const body = JSON.parse(raw) as WireBody & { model: string };
    const reply =
      calls === 1
        ? {
            content: [{ type: "tool_use", id: toolCallId, name: "Bash", input: { description: toolCallId, ...input } }],
            stop_reason: "tool_use",
          }
        : { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: `msg_${calls}`,
        type: "message",
        role: "assistant",
        model: body.model,
        usage: { input_tokens: 100, output_tokens: 5 },
        ...reply,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server has no port");

  const sessionStore = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
  const env = { ...process.env, HOME: home, ZCODE_STORAGE_DIR: storageDir };
  const app = await createZCodeApp({
    env,
    ...(appOptions.executionPort ? { executionPort: appOptions.executionPort } : {}),
    modelAdapter: createModelAdapter({
      env,
      executionConfig: createRuntimeAiSdkModelExecutionConfig(env),
    }),
    providerRegistry: buildProviderRegistry(`http://127.0.0.1:${address.port}/v1`),
    pluginStorageRoot: join(root, "plugins"),
    readSubagentRuntimeConfig: async () => ({ kind: "built-in-fallback" }),
    runtimeConfig: {
      mcp: { enabled: false },
      memory: { enabled: false },
      mode: "yolo",
      modelSelection: {
        providerId: PROVIDER_ID,
        modelId: MODEL_ID,
        options: { reasoningLevel: "disabled" },
      },
      modelStreaming: "off",
      storage: { dir: storageDir },
      titleGeneration: { enabled: false },
      workingDirectory: workspace,
    },
    sessionId: createSessionId("bash-output-read"),
    sessionStore,
    skipUserConfig: true,
  });
  try {
    await app.submitPrompt(`run ${toolCallId}`);
  } catch (error) {
    await app.close?.();
    sessionStore.close();
    server.closeAllConnections();
    throw error;
  }
  return {
    app,
    sessionStore,
    dbPath: join(root, "session.sqlite"),
    close: async () => {
      try {
        await app.close?.();
      } finally {
        sessionStore.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

function buildProviderRegistry(baseUrl: string): ProviderRegistry {
  return new ProviderRegistry([
    {
      providerId: PROVIDER_ID,
      config: new ProviderConfig({
        access: new ApiKeyAccessConfig({ apiKey: "local-fake" }),
        api: new ProviderApiConfig({ type: "anthropic-messages", baseUrl }),
        models: [MODEL_ID],
        enabled: true,
      }),
      models: [
        {
          modelId: MODEL_ID,
          config: new ModelConfig({
            properties: new ModelPropertiesConfig({
              contextWindow: 1_000_000,
              inputFormat: { supportsText: true },
              outputFormat: { supportsText: true },
              supportsToolCall: true,
              supportsJsonSchemaOutput: true,
              supportsNativeWebSearch: false,
              supportsMidConversationSystem: true,
            }),
            optionSpecs: new ModelOptionSpecsConfig({
              reasoningLevel: { values: ["disabled"], map: "{}" },
              maxOutputTokens: { max: 10_000, map: '{"max_tokens": maxOutputTokens}' },
            }),
          }),
        },
      ],
    },
  ]);
}

/** 只读打开会话库，取这条工具调用的 serialization.artifactPath（与导出时读的是同一个字段）。 */
function readStoredArtifactPath(dbPath: string, sessionId: string, toolCallId: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(
        `select json_extract(data, '$.state.metadata.serialization.artifactPath') as artifact_path
         from part
         where session_id = ? and json_extract(data, '$.type') = 'tool'
           and json_extract(data, '$.callID') = ?
         order by time_created, id limit 1`,
      )
      .get(sessionId, toolCallId) as { artifact_path?: unknown } | undefined;
    const path = row?.artifact_path;
    if (typeof path !== "string" || path.length === 0) {
      throw new Error(`会话库里没有 ${toolCallId} 的 artifactPath`);
    }
    return path;
  } finally {
    db.close();
  }
}

/** 分片读完整个文件并拼接，返回 { 字节, 读了几块 }。 */
async function readAll(
  app: ZCodeApp,
  sessionId: SessionId,
  toolCallId: string,
  chunkSize: number,
): Promise<{ bytes: Uint8Array; chunks: number }> {
  const read = app.readBashOutputFileRange;
  if (!read) throw new Error("readBashOutputFileRange 未注册");
  const parts: Uint8Array[] = [];
  let offset = 0;
  for (;;) {
    const chunk = await read({ sessionId, toolCallId, offset, limit: chunkSize });
    if (!chunk) throw new Error(`offset=${offset} 处读不到`);
    parts.push(chunk.bytes);
    if (chunk.nextOffset === null) break;
    if (chunk.nextOffset <= offset) throw new Error(`nextOffset 没有前进：${offset} → ${chunk.nextOffset}`);
    offset = chunk.nextOffset;
  }
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const bytes = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    bytes.set(part, cursor);
    cursor += part.byteLength;
  }
  return { bytes, chunks: parts.length };
}

describe.skipIf(process.platform === "win32")("readBashOutputFileRange（宿主层，真实执行器 + 真实会话库）", () => {
  let harness: Harness | undefined;
  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it("前台大输出：能力已注册，分片读回的字节与原文件相同", { timeout: 60_000 }, async () => {
    const toolCallId = "toolu_fg_big";
    // 300 KB：既超过落盘阈值（30 KB），也超过 Bash display 的开头预算（150 KB）——行上只有开头，
    // 完整输出只在文件里。单条管道产出，不起子进程循环（那会让用例超时）。
    harness = await runBash(toolCallId, {
      command: "head -c 300000 /dev/zero | tr '\\0' 'x' | fold -w 1000",
    });
    const { app } = harness;

    // 能力在：执行器是 app 自建的，两个根都拿得到。
    expect(typeof app.readBashOutputFileRange).toBe("function");

    const storedPath = readStoredArtifactPath(harness.dbPath, app.sessionId, toolCallId);
    const original = new Uint8Array(await readFile(storedPath));
    expect(original.byteLength).toBeGreaterThan(150_000);

    // 用 3 种块大小读：整块一次读完、跨多块、块大小不是文件大小的约数（最后一块是短读）。
    for (const chunkSize of [512 * 1024, 100_000, 7]) {
      const { bytes, chunks } = await readAll(app, app.sessionId, toolCallId, chunkSize);
      expect(bytes).toEqual(original);
      expect(chunks).toBe(Math.max(1, Math.ceil(original.byteLength / chunkSize)));
    }
    // 单块的字段：contentType 固定 text/plain，totalBytes 每块都带。
    const first = await app.readBashOutputFileRange!({
      sessionId: app.sessionId,
      toolCallId,
      offset: 0,
      limit: 10,
    });
    expect(first).toMatchObject({ contentType: "text/plain", totalBytes: original.byteLength, nextOffset: 10 });
    // 读到底后 nextOffset 为 null；offset 越界不是错误，回空块。
    const tail = await app.readBashOutputFileRange!({
      sessionId: app.sessionId,
      toolCallId,
      offset: original.byteLength - 5,
      limit: 512 * 1024,
    });
    expect(tail?.nextOffset).toBeNull();
    expect(tail?.bytes).toEqual(original.subarray(original.byteLength - 5));
    const pastEnd = await app.readBashOutputFileRange!({
      sessionId: app.sessionId,
      toolCallId,
      offset: original.byteLength + 100,
      limit: 10,
    });
    expect(pastEnd).toMatchObject({ bytes: new Uint8Array(0), nextOffset: null });
  });

  it("后台命令：回执行在库里同样带路径，读得回完整输出", { timeout: 60_000 }, async () => {
    const toolCallId = "toolu_bg";
    harness = await runBash(toolCallId, {
      command: "printf 'bg-head\\n'; seq 1 2000; printf 'bg-tail\\n'",
      run_in_background: true,
    });
    const { app } = harness;
    // 前置：库里确实有这条后台命令的路径（这是后台命令输出能取回的依据）。
    const storedPath = readStoredArtifactPath(harness.dbPath, app.sessionId, toolCallId);

    // 后台命令可能还在写：等到文件末尾标记出现再读，否则比对的是半截输出。
    const deadline = Date.now() + 15_000;
    while (!(await readFile(storedPath, "utf8")).includes("bg-tail")) {
      if (Date.now() > deadline) throw new Error("后台命令没有写出结束标记");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const original = new Uint8Array(await readFile(storedPath));
    const { bytes } = await readAll(app, app.sessionId, toolCallId, 64 * 1024);
    expect(bytes).toEqual(original);
  });

  it("输出文件被系统清理后 ⇒ undefined（导出器据此回退为开头部分）", { timeout: 60_000 }, async () => {
    const toolCallId = "toolu_gone";
    // 后台命令：总是落盘，所以这条小输出也有输出文件（前台小输出没有，见文件头的前提）。
    harness = await runBash(toolCallId, {
      command: "printf 'will be cleaned\\n'",
      run_in_background: true,
    });
    const { app } = harness;
    const storedPath = readStoredArtifactPath(harness.dbPath, app.sessionId, toolCallId);
    // 后台命令可能还在写：等到文件里是完整内容再继续。
    const deadline = Date.now() + 15_000;
    while ((await readFile(storedPath, "utf8")) !== "will be cleaned\n") {
      if (Date.now() > deadline) throw new Error("后台命令没有写出预期内容");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // 先证明读得到，再删文件：否则「读不到」可能是因为别的原因。
    const before = await app.readBashOutputFileRange!({
      sessionId: app.sessionId,
      toolCallId,
      offset: 0,
      limit: 4096,
    });
    expect(Buffer.from(before!.bytes).toString("utf8")).toBe("will be cleaned\n");

    await rm(storedPath);
    await expect(
      app.readBashOutputFileRange!({ sessionId: app.sessionId, toolCallId, offset: 0, limit: 4096 }),
    ).resolves.toBeUndefined();
  });

  it("会话库里的路径被改成别的文件 ⇒ undefined（三道形态校验挡住）", { timeout: 60_000 }, async () => {
    const toolCallId = "toolu_tampered";
    // 同样用后台命令：小输出也有输出文件。
    harness = await runBash(toolCallId, {
      command: "printf 'legit\\n'",
      run_in_background: true,
    });
    const { app } = harness;
    const storedPath = readStoredArtifactPath(harness.dbPath, app.sessionId, toolCallId);

    // 把库里的路径改指向一个真实存在、内容不同的文件。**目录名和文件名都与真文件相同**
    // （否则第 1、2 道就挡住了，测不到第 3 道：根不在合法的两个里）。
    // 这一步会写会话库——仅此用例、仅测试夹具自己的临时库，用来模拟「库记录被篡改」。
    // 诱饵根不能以 zcode-bash- 开头：那正是临时根分支认可的目录名形态（见 resolveReadableBashOutputPath），
    // 用它的话诱饵会被当成合法文件，用例就测不到「根不对 ⇒ 拒绝」了。
    const decoyDir = join(tmpdir(), `zcode-decoy-output-${process.pid}`);
    const sessionIdSegment = basename(dirname(storedPath));
    await mkdir(join(decoyDir, sessionIdSegment), { recursive: true });
    const decoy = join(decoyDir, sessionIdSegment, basename(storedPath));
    await writeFile(decoy, "SECRET\n");
    const db = new DatabaseSync(harness.dbPath);
    try {
      db.prepare(
        `update part
         set data = json_set(data, '$.state.metadata.serialization.artifactPath', ?)
         where session_id = ? and json_extract(data, '$.type') = 'tool'
           and json_extract(data, '$.callID') = ?`,
      ).run(decoy, app.sessionId, toolCallId);
    } finally {
      db.close();
    }
    expect(readStoredArtifactPath(harness.dbPath, app.sessionId, toolCallId)).toBe(decoy);

    await expect(
      app.readBashOutputFileRange!({ sessionId: app.sessionId, toolCallId, offset: 0, limit: 4096 }),
    ).resolves.toBeUndefined();
    await rm(decoyDir, { recursive: true, force: true });
  });

  it("外部注入执行器 ⇒ 能力不注册（拿不到它写入时用的根）", { timeout: 60_000 }, async () => {
    // 这里只需要一个「能让 app 起来」的执行器桩；本用例不跑 Bash。
    const stubExecutionPort = {
      run: async () => {
        throw new Error("not used");
      },
      close: async () => {},
    } as unknown as ZCodeAppOptions["executionPort"];
    const toolCallId = "toolu_injected";
    harness = await runBash(toolCallId, { command: "printf 'x\\n'" }, { executionPort: stubExecutionPort });
    expect(harness.app.readBashOutputFileRange).toBeUndefined();
    // 对照：既有的工具原件读面不受影响（它不依赖执行器的根）。
    expect(typeof harness.app.readToolResultArtifactRange).toBe("function");
  });
});
