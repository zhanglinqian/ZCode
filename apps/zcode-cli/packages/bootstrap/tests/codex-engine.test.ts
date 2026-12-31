import { mkdtemp, writeFile, readFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreErrorType, createSessionId, createRootTraceContext, runWithModelInvocationContext, SessionEventType, type ModelRequest } from "@zcode/contracts";
import { createInMemorySessionEventStore, createNodeToolArtifactStore } from "@zcode/adapters";
import { createCodexEngineModel } from "../src/codex-engine/index.js";
import type { CodexEngineOptions } from "../src/codex-engine/contract.js";
import { createRegistryBackedTestApp } from "./helpers/registry-backed-test-app.js";

let directory: string | undefined;
const previousBin = process.env.ZCODE_CODEX_BIN;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (previousBin === undefined) delete process.env.ZCODE_CODEX_BIN;
  else process.env.ZCODE_CODEX_BIN = previousBin;
  if (directory)
    // Windows 上经 cmd 启动的子进程在取消后可能仍短暂占用夹具目录，立即删除会偶发 EBUSY；
    // 按占用重试而不是加固定延时。
    await rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
});
async function fixture(
  stall = false,
  needsApproval = false,
  overrides: Partial<CodexEngineOptions> = {},
  contextWindow?: unknown,
  commandOutput = "synthetic-output",
  stallAfterDelta = false,
  textOnly = false,
  answer = "synthetic-answer",
  multiMessage = false,
  trailingItem: "none" | "late" | "never" = "none",
  turnError?: string,
) {
  directory = await mkdtemp(join(tmpdir(), "fenjue-codex-test-"));
  const script = join(directory, "codex.cjs");
  const executable = process.platform === "win32" ? join(directory, "codex.cmd") : script;
  // 独立进程复现协议边界，不触碰真实登录、历史和工作区。
  await writeFile(
    script,
    `#!${process.execPath}\n
const readline = require('node:readline');
const fs = require('node:fs');
const send = x => process.stdout.write(JSON.stringify(x)+'\\n');
let completeApproval;
readline.createInterface({input:process.stdin}).on('line', line => {
 const m=JSON.parse(line);
 if(m.id===900 && m.result) {completeApproval();return;}
 if (${stall}) return;
 if (m.method==='initialize') send({id:m.id,result:{}});
 if (m.method==='thread/start') {
   fs.writeFileSync(${JSON.stringify(join(directory!, 'thread.json'))}, JSON.stringify(m.params));
   send({id:m.id,result:{thread:{id:'thread'}}});
 }
 if (m.method==='thread/inject_items') {
   const call=m.params.items.find(x=>x.type==='function_call');
   const result=m.params.items.find(x=>x.type==='function_call_output');
   if ((call || result) && (!call || !result || call.call_id.length>64 || call.call_id!==result.call_id)) process.exit(21);
   send({id:m.id,result:{}});
 }
 if(m.method==='turn/start') {
   fs.writeFileSync(${JSON.stringify(join(directory!, 'turn.json'))}, JSON.stringify(m.params));
   fs.appendFileSync(${JSON.stringify(join(directory!, 'turns.txt'))}, 'turn/start\\n');
   send({id:m.id,result:{turn:{id:'turn'}}});
	   const finish=()=>{
	   if (${JSON.stringify(turnError)}) {
	     send({method:'turn/completed',params:{turn:{status:'failed',error:{message:${JSON.stringify(turnError)}}}}});
	     return;
	   }
	   const item={id:'command-1',type:'commandExecution',command:'printf synthetic',status:'completed',aggregatedOutput:${JSON.stringify(commandOutput)}};
   if (${multiMessage}) send({method:'item/agentMessage/delta',params:{itemId:'progress',delta:'checking'}});
   if (!${textOnly}) {
     send({method:'item/started',params:{item:{...item,status:'inProgress'}}});
     if ("none" === ${JSON.stringify(trailingItem)}) send({method:'item/completed',params:{item}});
     else if ("late" === ${JSON.stringify(trailingItem)}) setTimeout(() => send({method:'item/completed',params:{item}}), 40);
   }
   send({method:'item/agentMessage/delta',params:{itemId:"answer",delta:${JSON.stringify(answer)}}});
   if (${multiMessage}) {
     send({method:'item/completed',params:{item:{id:'answer',type:'agentMessage',text:${JSON.stringify(answer)}+' done'}}});
     send({method:'item/completed',params:{item:{id:'final',type:'agentMessage',text:'verified'}}});
   }
   if (${stallAfterDelta}) return;
   send({method:'thread/tokenUsage/updated',params:{tokenUsage:{modelContextWindow:${JSON.stringify(contextWindow) ?? "undefined"},last:{inputTokens:5,outputTokens:2,totalTokens:7}}}});
   send({method:'turn/completed',params:{turn:{status:'completed'}}});
   };
   if(${needsApproval}) {
     completeApproval=finish;
     send({id:900,method:'item/commandExecution/requestApproval',params:{itemId:'command-1',reason:'synthetic approval',command:['printf','synthetic']}});
   } else finish();
 }
});`,
  );
  if (process.platform === "win32")
    await writeFile(executable, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  await chmod(executable, 0o755);
  // 夹具模拟独立 CLI，避免继承焚诀打包态标记后启动真实引擎。
  vi.stubEnv("ZCODE_CODEX_LICENSE_PATH", "");
  process.env.ZCODE_CODEX_BIN = executable;
  return createCodexEngineModel({
    workspacePath: directory,
    modelId: "synthetic",
    sessionId: createSessionId("synthetic"),
    traceContext: createRootTraceContext({ sessionId: createSessionId("synthetic") }),
    mode: "guarded",
    ...overrides,
  });
}
const request: ModelRequest = {
  messages: [
    { role: "user", content: "earlier" },
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "x".repeat(100), name: "read", input: {} }],
    },
    { role: "tool", toolCallId: "x".repeat(100), content: "historical-result" },
    { role: "user", content: "continue" },
  ],
};
describe("Codex execution protocol", () => {
  it("delivers partial and completion-only messages after tool progress", async () => {
    const model = await fixture(false, false, {}, undefined, undefined, false, false, "result", true);
    const chunks = [];
    for await (const event of model.streamText(request)) {
      if (event.type === "text_delta") chunks.push(event.text);
    }
    expect(chunks).toEqual(["checking", "result", " done", "verified"]);
  });

  it("collects goal verification text in an ephemeral read-only thread", async () => {
    const model = await fixture(false, false, { mode: "yolo" }, undefined, undefined, false, true);
    const result = await runWithModelInvocationContext(
      { modelCall: { operation: "goal_completion_verification" } },
      () => model.generateText(request),
    );
    expect(result.text).toBe("synthetic-answer");
    expect(result.usage.totalTokens).toBe(7);
    expect(JSON.parse(await readFile(join(directory!, "thread.json"), "utf8"))).toMatchObject({
      ephemeral: true,
      approvalPolicy: "never",
      sandbox: "read-only",
      model: "synthetic",
    });
  });

  it("pauses a blocked goal after one Codex verification turn without dispatching work", async () => {
    const pauseReason = "Unlock the paired device before verification.";
    await fixture(false, false, {}, undefined, undefined, false, true, JSON.stringify({
      outcome: "blocked",
      reason: pauseReason,
      requiredFrom: "user",
    }));
    const eventStore = createInMemorySessionEventStore();
    const app = await createRegistryBackedTestApp({
      eventStore,
      env: { ZCODE_STORAGE_DIR: directory },
      runtimeConfig: { workingDirectory: directory },
      skipUserConfig: true,
    });
    try {
      await app.runtime.setExecutionEngine({ kind: "codex", modelId: "synthetic" });
      await app.setTarget({ objective: "Verify the paired device" });
      await expect(app.runtime.continueActiveTargetLoop({
        trigger: "manual",
        verifyBeforeFirstContinue: true,
      })).resolves.toBeNull();
      expect((await eventStore.getEvents(app.sessionId)).findLast(
        (event) => event.type === SessionEventType.TargetCompletionVerification,
      )?.payload).toMatchObject({ status: "completed", verification: { blockedBy: "user", reason: pauseReason } });
      expect(await app.readTarget()).toMatchObject({ status: "paused", pauseReason });
      expect(await readFile(join(directory!, "turns.txt"), "utf8")).toBe("turn/start\n");
      expect(JSON.parse(await readFile(join(directory!, "thread.json"), "utf8"))).toMatchObject({
        ephemeral: true,
      });
    } finally {
      await app.close?.();
    }
  });

  it("rejects tool activity during Codex goal verification", async () => {
    const model = await fixture(false, false, { mode: "yolo" });
    await expect(runWithModelInvocationContext(
      { modelCall: { operation: "goal_completion_verification" } },
      () => model.generateText(request),
    )).rejects.toThrow("Codex goal verifier attempted to use a tool");
  });

  it.each([
    [undefined, undefined],
    ["none", "none"],
    ["minimal", "minimal"],
    ["low", "low"],
    ["high", "high"],
    ["medium", "medium"],
    ["xhigh", "xhigh"],
    ["max", "max"],
    ["ultra", "ultra"],
  ] as const)("maps explicit effort %s to %s without inventing defaults", async (reasoningEffort, sent) => {
    const model = await fixture(false, false, { reasoningEffort });
    for await (const _event of model.streamText(request)) { /* consume */ }
    const params = JSON.parse(await readFile(join(directory!, "turn.json"), "utf8"));
    if (sent) expect(params.effort).toBe(sent);
    else expect(params).not.toHaveProperty("effort");
  });
  it("reads refreshed levels on the same engine and rejects an unsupported saved effort before turn/start", async () => {
    const entry: import("@zcode/shared/zcode-protocol-v4").CodexModelCatalog["models"][number] = {
      id: "synthetic",
      reasoningEfforts: ["low", "medium", "max", "ultra"],
    };
    const catalog = { source: "live" as const, fetchedAt: 1, models: [entry] };
    const model = await fixture(false, false, {
      reasoningEffort: "ultra",
      codexCatalog: { peek: () => catalog, get: async () => catalog, status: () => ({ stale: false }) },
    });
    expect(model.optionSpecs.reasoningLevel.values).toEqual(entry.reasoningEfforts);
    entry.reasoningEfforts = ["low", "medium", "max"];
    expect(model.optionSpecs.reasoningLevel.values).toEqual(entry.reasoningEfforts);
    await expect(async () => {
      for await (const _event of model.streamText(request)) { /* consume */ }
    }).rejects.toThrow(/ultra/);
    await expect(readFile(join(directory!, "turn.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["local", "stale", "unknown"] as const)("delegates %s capability checks to Codex", async (source) => {
    const catalog = {
      source: source === "local" ? "local" as const : "live" as const,
      fetchedAt: 1,
      models: [{ id: source === "unknown" ? "other" : "synthetic", reasoningEfforts: ["medium" as const] }],
    };
    const model = await fixture(false, false, {
      reasoningEffort: "low",
      codexCatalog: { peek: () => catalog, get: async () => catalog, status: () => ({ stale: source === "stale" }) },
    });
    for await (const _event of model.streamText(request)) { /* consume */ }
    expect(JSON.parse(await readFile(join(directory!, "turn.json"), "utf8")).effort).toBe("low");
  });

  it("replays tool history with explicit Luna low and preserves the selected effort", async () => {
    const model = await fixture(false, false, { modelId: "gpt-6-luna", reasoningEffort: "low" });
    expect(model.optionSpecs.reasoningLevel.values).toEqual(["default"]);
    const events = [];
    for await (const event of model.streamText(request)) events.push(event);
    expect(JSON.parse(await readFile(join(directory!, "turn.json"), "utf8")).effort).toBe("low");
    expect(events.some(event => event.type === "provider_tool_result")).toBe(true);
  });

  it("settles a tool whose completion event arrives after turn/completed", async () => {
    const model = await fixture(false, false, {}, undefined, undefined, false, false, undefined, false, "late");
    const events = [];
    for await (const event of model.streamText(request)) events.push(event);
    expect(events.find((event) => event.type === "provider_tool_result")).toMatchObject({
      toolCallId: "command-1",
      output: "synthetic-output",
      isError: false,
    });
    expect(events.at(-1)).toMatchObject({ type: "finish", finishReason: "stop" });
  });
  it("still finishes when a started tool never reports completion", async () => {
    const model = await fixture(false, false, {}, undefined, undefined, false, false, undefined, false, "never");
    const events = [];
    for await (const event of model.streamText(request)) events.push(event);
    expect(events.some((event) => event.type === "provider_tool_result")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "finish", finishReason: "stop" });
  });
  it("registers before publishing approval and settles the original tool with fresh request IDs", async () => {
    const order: string[] = [];
    const requestIds = new Set<string>();
    let resolve: (value: any) => void = () => {};
    const model = await fixture(false, true, {
      broker: {
        requestPermission(request) {
          expect(request.toolCallId).toBe("command-1");
          expect(requestIds.has(request.requestId)).toBe(false);
          requestIds.add(request.requestId);
          return Object.assign(
            new Promise<any>((done) => {
              resolve = done;
            }),
            {
              registered: Promise.resolve().then(() => {
                order.push("registered");
              }),
            },
          );
        },
      },
      publishPermissionRequested: async (payload) => {
        expect(order.at(-1)).toBe("registered");
        expect(payload.toolCallId).toBe("command-1");
        order.push("requested");
        resolve({ decision: "allow", resolvedAt: new Date() });
      },
      publishPermissionResolved: async (payload) => {
        expect(payload.decision).toBe("allow");
        expect(payload.toolCallId).toBe("command-1");
        order.push("resolved");
      },
    });
    for (let turn = 0; turn < 2; turn++)
      for await (const _event of model.streamText(request)) {
        /* consume */
      }
    expect(order).toEqual([
      "registered",
      "requested",
      "resolved",
      "registered",
      "requested",
      "resolved",
    ]);
    expect(requestIds.size).toBe(2);
  });
  it("pairs long history IDs and preserves externally executed tools", async () => {
    const model = await fixture();
    expect(model.requestCapabilities).toMatchObject({ streamingOnly: true });
    const events = [];
    for await (const event of model.streamText(request)) events.push(event);
    expect(events).toContainEqual({
      type: "text_delta",
      id: "codex-text",
      text: "synthetic-answer",
    });
    expect(events.filter((e) => e.type === "tool_call")).toHaveLength(1);
    expect(events.find((e) => e.type === "tool_call")).toMatchObject({
      toolCall: { providerExecuted: true },
    });
    expect(events.find((e) => e.type === "provider_tool_result")).toMatchObject({
      toolCallId: "command-1",
      output: "synthetic-output",
    });
    expect(events.at(-1)).toMatchObject({ type: "finish", usage: { totalTokens: 7 } });
    await expect(model.generateText(request)).rejects.toThrow("requires streaming");
  });
  it("normalizes Codex remote compact context overflow to ModelContextExceeded", async () => {
    const model = await fixture(
      false,
      false,
      {},
      undefined,
      undefined,
      false,
      false,
      "synthetic-answer",
      false,
      "none",
      "Error running remote compact task: Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
    );
    const consume = async () => {
      for await (const _event of model.streamText(request)) {
        /* consume */
      }
    };

    await expect(consume()).rejects.toMatchObject({ type: CoreErrorType.ModelContextExceeded });
  });

  it("keeps unrelated Codex turn failures outside context overflow classification", async () => {
    const model = await fixture(
      false,
      false,
      {},
      undefined,
      undefined,
      false,
      false,
      "synthetic-answer",
      false,
      "none",
      "Codex turn failed because of a synthetic provider error",
    );
    const consume = async () => {
      for await (const _event of model.streamText(request)) {
        /* consume */
      }
    };

    await expect(consume()).rejects.toThrow(
      "Codex turn failed because of a synthetic provider error",
    );
  });

  it("reclaims an active process that ignores interruption", async () => {
    const model = await fixture(false, false, {}, undefined, undefined, true);
    const controller = new AbortController();
    const consume = async () => {
      for await (const event of model.streamText({ ...request, abortSignal: controller.signal })) {
        if (event.type === "text_delta") controller.abort();
      }
    };
    await expect(consume()).rejects.toThrow();
  });
  it("cancels stalled initialization and closes its process", async () => {
    const model = await fixture(true);
    const controller = new AbortController();
    const pending = (async () => {
      for await (const _event of model.streamText({ ...request, abortSignal: controller.signal })) {
        /* consume */
      }
    })();
    const timer = setTimeout(() => controller.abort(), 100);
    try {
      await expect(pending).rejects.toThrow("exited");
    } finally {
      clearTimeout(timer);
    }
  });
  it("rejects unpaired results before launching Codex", async () => {
    const model = await fixture();
    const pending = (async () => {
      for await (const _event of model.streamText({
        messages: [
          { role: "tool", toolCallId: "missing", content: "x" },
          { role: "user", content: "continue" },
        ],
      })) {
        /* consume */
      }
    })();
    await expect(pending).rejects.toThrow("Unpaired tool history");
  });
});

it.each([
  [272000, 272000],
  [null, 128000],
  [0, 128000],
  [-1, 128000],
  ["272000", 128000],
  [1.5, 128000],
])(
  "uses reported Codex capacity %s, with conservative unknown fallback",
  async (reported, expected) => {
    const model = await fixture(false, false, {}, reported);
    expect(model.properties.contextWindow).toBe(128000);
    for await (const _event of model.streamText(request)) {
      /* consume */
    }
    expect(model.properties.contextWindow).toBe(expected);
  },
);

it("persists full live command output and sends a bounded result without duplicating it in input", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "codex-live-output-"));
  try {
    const output = "BEGIN\n" + "LINT_WARNING\n".repeat(50000) + "END";
    const model = await fixture(
      false,
      false,
      { artifactStore: createNodeToolArtifactStore({ rootDir }) },
      272000,
      output,
    );
    const events = [];
    for await (const event of model.streamText(request)) events.push(event);
    const call = events.find((event) => event.type === "tool_call")!;
    expect(call.type === "tool_call" && call.toolCall.input).not.toHaveProperty("aggregatedOutput");
    const result = events.find((event) => event.type === "provider_tool_result")!;
    expect(result.type).toBe("provider_tool_result");
    if (result.type !== "provider_tool_result") throw new Error("missing result");
    const preview = String(result.output);
    expect(preview.length).toBeLessThan(3000);
    expect(preview).toContain("END");
    const path = preview.match(/Full output saved to: (.+)/)![1]!;
    expect(await readFile(path, "utf8")).toBe(output);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});
