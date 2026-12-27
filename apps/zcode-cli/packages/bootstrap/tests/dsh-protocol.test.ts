import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";

const node = process.env.FENJUE_DSH_NODE;
const entry = process.env.FENJUE_DSH_TEST_ENTRY;

for (const mode of ["sdk", "acp"]) {
  it.runIf(node && entry)(
    mode + " 无凭据回合失败并跨进程恢复",
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), "dsh-protocol-"));
      let sessionId = "session-" + randomUUID();
      const sdk = mode === "sdk";
      for (const resume of [false, true]) {
        const child = spawn(node!, [entry!, mode], {
          cwd,
          timeout: 25000,
          windowsHide: true,
          env: {
            HOME: cwd,
            USERPROFILE: cwd,
            DSH_HOME: join(cwd, ".dsh"),
            PATH:
              process.platform === "win32"
                ? join(process.env.SystemRoot!, "System32")
                : "/usr/bin:/bin",
            SystemRoot: process.env.SystemRoot,
          },
        });
        child.stderr.resume();
        const closed = once(child, "close");
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        async function frame() {
          const line = await lines.next();
          if (line.done) throw Error("DSH disconnected before terminal response");
          return JSON.parse(line.value);
        }
        // 官方 SDK 可能先发送 turn/start 再确认入队，等待响应时必须保留这些事件。
        const early: Awaited<ReturnType<typeof frame>>[] = [];
        async function call(id: number, method: string, params: unknown) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
          for (;;) {
            const msg = await frame();
            if (msg.method && msg.id != null) throw Error("Unexpected server request");
            if (msg.id === id) return msg;
            if (method === "session/query" && msg.method === "session.event") early.push(msg);
          }
        }
        try {
          const init = await call(
            1,
            "initialize",
            sdk
              ? {
                  cwd,
                  provider: "deepseek-official",
                  model: "deepseek-v4-pro",
                  approvalRequests: true,
                }
              : { protocolVersion: 1, clientCapabilities: {} },
          );
          expect(init.result).toBeDefined();
          if (resume) {
            const response = await call(
              2,
              "session/resume",
              sdk ? { sessionId } : { sessionId, cwd, mcpServers: [] },
            );
            expect(response.result).toBeDefined();
            continue;
          }
          if (!sdk)
            sessionId = (await call(2, "session/new", { cwd, mcpServers: [] })).result.sessionId;
          const prompt = [{ type: "text", text: "Reply only P0_OK" }];
          if (!sdk) {
            const response = await call(3, "session/prompt", { sessionId, prompt });
            expect(response.error.code).toBe(-32603);
            expect(response.error.message).toContain("no API key");
            continue;
          }
          const queued = await call(3, "session/query", { sessionId, contentBlocks: prompt });
          expect(queued.result.messageId).toBeTruthy();
          let turn: number | undefined;
          for (;;) {
            const msg = early.shift() ?? (await frame());
            if (msg.method !== "session.event" || msg.params.sessionId !== sessionId) continue;
            const { type, data } = msg.params.event;
            if (type === "turn/start") turn = data.turn;
            if (type !== "turn/end") continue;
            expect(turn).toBeTypeOf("number");
            expect(data.turn).toBe(turn);
            expect(data.reason).toMatchObject({
              kind: "error",
              error: { code: "MISSING_CREDENTIAL" },
            });
            break;
          }
        } finally {
          child.stdin.end();
          expect((await closed)[0]).toBe(0);
        }
      }
    },
    60000,
  );
}

it.runIf(process.env.FENJUE_TEST_DSH_REOPEN === "1")(
  "已安装的 DSH 引擎透传真实 ACP 缺少凭据终态",
  async () => {
    const { createDshEngineModel } = await import("../src/codex-engine/index.js");
    const { createSessionId, createRootTraceContext } = await import("@zcode/contracts");
    const sessionId = createSessionId("synthetic");
    const model = createDshEngineModel({
      workspacePath: await mkdtemp(join(tmpdir(), "dsh-model-")),
      sessionId,
      traceContext: createRootTraceContext({ sessionId }),
      mode: "guarded",
      modelId: "deepseek-v4-flash",
    });
    await expect(async () => {
      for await (const event of model.streamText({
        messages: [{ role: "user", content: "Reply OK" }],
      }))
        expect(event.type).not.toBe("finish");
    }).rejects.toThrow(/API key/i);
  },
  30000,
);

it("ACP 关联会话、单次拒绝、流式完成与取消", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { vi } = await import("vitest");
  const manager = await import("../src/codex-engine/dsh-manager.js");
  const { streamDsh } = await import("../src/codex-engine/dsh-acp.js");
  const { createSessionId, createRootTraceContext } = await import("@zcode/contracts");
  const workspacePath = await mkdtemp(join(tmpdir(), "acp-adapter-"));
  const entry = join(workspacePath, "fixture.cjs");
  await writeFile(
    entry,
    `
const send=x=>process.stdout.write(JSON.stringify(x)+"\\n");
const chunk=(sessionId,text)=>send({method:"session/update",params:{sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const {id,result}=JSON.parse(line);
 if(id===1)send({id,result:{protocolVersion:1}});
 if(id===2)send({id,result:{sessionId:"s",configOptions:[{id:"model",currentValue:JSON.stringify(["deepseek-official","deepseek-v4-flash"])}]}});
 if(id===3){
  chunk("other","wrong");
  chunk("s","A");
  send({method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"tool_call",toolCallId:"t",title:"read",rawInput:{path:"fixture"}}}});
  send({id:4,method:"session/request_permission",params:{sessionId:"s",toolCall:{toolCallId:"t"}}});
 }
 if(id===4){
  if(result.outcome.optionId!=="reject-once")process.exit(1);
  send({method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"tool_call_update",toolCallId:"t",status:"failed",content:[]}}});
  chunk("s","B");
  send({id:3,result:{stopReason:"end_turn"}});
 }
});`,
  );
  const real = manager.desktopDsh();
  const spy = vi
    .spyOn(manager, "desktopDsh")
    .mockReturnValue({ ...real, runtime: async () => ({ node: process.execPath, entry }) });
  try {
    const sessionId = createSessionId("synthetic");
    for (const cancel of [false, true]) {
      const controller = new AbortController();
      const approve = vi.fn(async () => false);
      const tools: string[] = [];
      const run = async () => {
        let text = "";
        for await (const e of streamDsh(
          {
            workspacePath,
            sessionId,
            traceContext: createRootTraceContext({ sessionId }),
            mode: "guarded",
            modelId: "deepseek-v4-flash",
          },
          { messages: [{ role: "user", content: "hello" }], abortSignal: controller.signal },
          approve,
        )) {
          if (e.type === "tool_call" || e.type === "provider_tool_result") tools.push(e.type);
          if (e.type === "text_delta") {
            text += e.text;
            if (cancel) controller.abort();
          }
          if (e.type === "finish") return text;
        }
        throw Error("no finish");
      };
      if (cancel) await expect(run()).rejects.toThrow();
      else {
        expect(await run()).toBe("AB");
        expect(approve).toHaveBeenCalledOnce();
        expect(tools).toEqual(["tool_call", "provider_tool_result"]);
      }
    }
  } finally {
    spy.mockRestore();
  }
});

it.runIf(process.env.FENJUE_TEST_DSH_REOPEN === "1")(
  "官方 ACP 连接本地 Messages 夹具并完成文本回合",
  async () => {
    const { createServer } = await import("node:http");
    const { streamDsh } = await import("../src/codex-engine/dsh-acp.js");
    const { createSessionId, createRootTraceContext } = await import("@zcode/contracts");
    let names: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        names = JSON.parse(body).tools?.map((tool: { name: string }) => tool.name) ?? [];
      });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const usage = { input_tokens: 10, output_tokens: 3 };
      for (const event of [
        {
          type: "message_start",
          message: {
            id: "msg_test",
            type: "message",
            role: "assistant",
            content: [],
            model: "deepseek-v4-flash",
            stop_reason: null,
            stop_sequence: null,
            usage,
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "LOCAL_DSH_OK" },
        },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
        { type: "message_stop" },
      ])
        res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw Error("No local port");
      const sessionId = createSessionId("synthetic");
      let text = "";
      let finished = false;
      for await (const event of streamDsh(
        {
          workspacePath: await mkdtemp(join(tmpdir(), "acp-local-")),
          sessionId,
          traceContext: createRootTraceContext({ sessionId }),
          mode: "guarded",
          modelId: "deepseek-v4-flash",
        },
        {
          messages: [{ role: "user", content: "Reply OK" }],
          abortSignal: AbortSignal.timeout(20000),
        },
        async () => false,
        {
          DEEPSEEK_API_KEY: "local-fixture",
          DEEPSEEK_BASE_URL: "http://127.0.0.1:" + address.port,
        },
      )) {
        if (event.type === "text_delta") text += event.text;
        if (event.type === "finish") finished = true;
      }
      expect(text).toBe("LOCAL_DSH_OK");
      if (process.platform === "darwin" && process.env.ZCODE_FENJUE_TOOLS_ROOT)
        expect(names.some((name) => name.includes("cua_run_code"))).toBe(true);
      expect(finished).toBe(true);
    } finally {
      server.close();
    }
  },
  30000,
);

it("Runtime 在同一会话切换 DSH 与 Codex 不串用缓存", async () => {
  const { createRegistryBackedTestApp } = await import("./helpers/registry-backed-test-app.js");
  const { createInMemorySessionEventStore } = await import("@zcode/adapters");
  const directory = await mkdtemp(join(tmpdir(), "dsh-switch-"));
  const app = await createRegistryBackedTestApp({
    eventStore: createInMemorySessionEventStore(),
    env: { ZCODE_STORAGE_DIR: directory },
    runtimeConfig: { workingDirectory: directory },
    skipUserConfig: true,
  });
  try {
    for (const kind of ["dsh", "codex", "dsh"] as const) {
      await app.runtime.setExecutionEngine({ kind, modelId: "deepseek-v4-flash" });
      expect(app.runtime.getExecutionEngineModel()?.providerId).toBe(kind + "-engine");
    }
  } finally {
    await app.close?.();
  }
}, 30000);

it("DSH 使用本机数据根，拒绝工作区相对路径", async () => {
  const { dshDataHome } = await import("../src/codex-engine/dsh-acp.js");
  const { homedir } = await import("node:os");
  const { join } = await import("node:path");
  expect(dshDataHome("")).toBe(join(homedir(), ".dsh"));
  expect(dshDataHome(join(homedir(), "custom"))).toBe(join(homedir(), "custom"));
  expect(() => dshDataHome("./local")).toThrow();
});

it("CUA 仅接受明确的连接授权，拒绝未知或永久授权", async () => {
  const { consentChoice } = await import("../src/codex-engine/dsh-cua.js");
  const choice = (...labels: string[]) =>
    consentChoice({
      mode: "form",
      message: "Access",
      requestedSchema: { properties: { decision: { enum: labels } } },
    });
  expect(choice("Allow for this session", "Deny", "Always allow", "Always deny")).toBe(
    "Allow for this session",
  );
  expect(choice("Got it")).toBe("Got it");
  expect(choice("Always allow")).toBeUndefined();
  expect(choice("unknown")).toBeUndefined();
});

it("DSH ACP CUA relay 在 Windows 受管运行时启用且使用命名管道地址", async () => {
  const { dshCuaRelayAddress } = await import("../src/codex-engine/dsh-cua.js");
  const { shouldAttachDshCuaRelay } = await import("../src/codex-engine/dsh-acp.js");
  expect(shouldAttachDshCuaRelay("win32", "C:\\Fen Jue Tools")).toBe(true);
  expect(shouldAttachDshCuaRelay("darwin", "/Applications/Fen Jue Tools")).toBe(true);
  expect(shouldAttachDshCuaRelay("linux", "/opt/tools")).toBe(false);
  expect(shouldAttachDshCuaRelay("win32", "")).toBe(false);
  expect(dshCuaRelayAddress("win32", "test-id")).toBe("\\\\.\\pipe\\fenjue-cua-test-id");
  expect(dshCuaRelayAddress("darwin", "test-id", "/tmp/fenjue-cua-test-id")).toBe(
    "/tmp/fenjue-cua-test-id/mcp.sock",
  );
});
