import { streamDsh } from "./dsh-acp.js";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  createModelId,
  createModelProviderId,
  type ToolCallId,
  getCurrentModelInvocationContext,
  type Model,
  type ModelEvent,
  type ModelRequest,
} from "@zcode/contracts";
import type { CodexEngineOptions } from "./contract.js";
import { resolveCodexRuntime } from "./runtime.js";
import { projectCodexToolOutput } from "./output.js";
import { createCodexHistory } from "./content.js";
import { AppServer, CodexRpcError, type Rpc } from "./app-server.js";

async function approval(options: CodexEngineOptions, message: Rpc, signal?: AbortSignal) {
  if (
    !options.broker ||
    !options.publishPermissionRequested ||
    !options.publishPermissionResolved ||
    options.mode === "plan"
  )
    return { decision: "decline" };
  const p = message.params ?? {};
  const trace = getCurrentModelInvocationContext()?.traceContext ?? options.traceContext;
  const dsh = message.method === "session/request_permission";
  const requestId = `${dsh ? "dsh" : "codex"}:${randomUUID()}`;
  // providerExecuted 工具保留上游原 ID；不能再加 tool_ 前缀，否则卡片无法关联工具行。
  const toolCallId = String(p.itemId ?? message.id) as ToolCallId;
  const toolName = dsh ? "DshTool" : message.method?.includes("fileChange")
    ? "CodexFileChange"
    : "CodexCommandExecution";
  const reason = String(p.reason ?? "Codex requested permission");
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const pending = options.broker.requestPermission(
    {
      requestId,
      sessionId: options.sessionId,
      traceId: trace.traceId,
      turnId: trace.turnId,
      toolCallId,
      toolName,
      input: p,
      mode: options.mode,
      ruleId: dsh ? "dsh.external-approval" : "codex.external-approval",
      reason,
      riskLevel: "high",
      requestedAt: new Date(),
      optionsPolicy: "no-always-allow",
    },
    { signal: controller.signal },
  );
  void pending.catch(() => {});
  let published = false;
  try {
    // broker 只登记应答；登记后再发布生命周期，避免早点击丢失或始终不显示卡片。
    if (pending.registered) await pending.registered;
    controller.signal.throwIfAborted();
    await options.publishPermissionRequested(
      {
        requestId,
        toolCallId,
        toolName,
        input: p,
        reason,
        riskLevel: "high",
        optionsPolicy: "no-always-allow",
      },
      trace,
    );
    published = true;
    const answer = await pending;
    controller.signal.throwIfAborted();
    await options.publishPermissionResolved(
      { requestId, toolCallId, decision: answer.decision, reason: answer.reason },
      trace,
    );
    published = false;
    return { decision: answer.decision === "allow" ? "accept" : "decline" };
  } finally {
    controller.abort();
    signal?.removeEventListener("abort", abort);
    if (published)
      await options.publishPermissionResolved(
        { requestId, toolCallId, decision: "deny", reason: "Codex approval cancelled" },
        trace,
      );
  }
}
function codexThreadRuntimeIdentity(
  runtime: Awaited<ReturnType<typeof resolveCodexRuntime>>,
): string {
  return JSON.stringify({
    protocol: 1,
    executable: runtime.executable,
    managed: runtime.managed === true,
    generation: runtime.generation ?? null,
    codexHome: process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"),
  });
}

function sameWorkspacePath(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return resolve(left) === resolve(right);
  }
}

function resumeMatchesExpectedThread(
  response: unknown,
  threadId: string,
  workspacePath: string,
  approvalPolicy: string,
  sandbox: string,
): boolean {
  if (!response || typeof response !== "object") return false;
  const record = response as Record<string, unknown>;
  const thread = record.thread;
  if (!thread || typeof thread !== "object" || (thread as Record<string, unknown>).id !== threadId)
    return false;
  // 已加载线程可能返回原模型，实际选择在 turn/start 显式指定。
  if (typeof record.cwd === "string" && !sameWorkspacePath(record.cwd, workspacePath))
    return false;
  if (typeof record.approvalPolicy === "string" && record.approvalPolicy !== approvalPolicy)
    return false;
  if (typeof record.sandbox === "string" && record.sandbox !== sandbox) return false;
  return true;
}

async function* stream(
  options: CodexEngineOptions,
  request: ModelRequest,
  observeContextWindow: (value: unknown) => void,
): AsyncIterable<ModelEvent> {
  const operation = getCurrentModelInvocationContext()?.modelCall?.operation;
  const verifyingGoal = operation === "goal_completion_verification";
  // 压缩是内部摘要请求，不能占用或标脏主会话的 Codex thread。
  const isolatedThread = verifyingGoal || operation === "context_compaction";
  const history = await createCodexHistory(request, options);
  request.abortSignal?.throwIfAborted();
  const { codexCatalog, reasoningEffort } = options;
  if (reasoningEffort && codexCatalog) {
    // 旧会话的档位可能已下架。只用当前实时目录拒绝，离线回退不能证明模型不支持。
    const catalog = await codexCatalog.get();
    request.abortSignal?.throwIfAborted();
    const levels = catalog?.models.find((entry) => entry.id === options.modelId)?.reasoningEfforts;
    if (catalog?.source === "live" && !codexCatalog.status().stale && levels && !levels.includes(reasoningEffort))
      throw new Error(`Codex 模型 ${options.modelId} 不支持思考强度 ${reasoningEffort}，请重新选择档位。`);
  }
  const runtime = await resolveCodexRuntime();
  request.abortSignal?.throwIfAborted();
  const runtimeIdentity = codexThreadRuntimeIdentity(runtime);
  const continuation = isolatedThread ? undefined : options.threadContinuation;
  let gap: ModelRequest["messages"] = [];
  let candidateThreadId: string | undefined;
  if (continuation) {
    try {
      candidateThreadId = await continuation.claimThread(runtimeIdentity, (messages) => { gap = messages; });
    } catch {
      candidateThreadId = undefined;
    }
  }
  const expectedApprovalPolicy = verifyingGoal || options.mode === "yolo" ? "never" : "on-request";
  const expectedSandbox =
    !verifyingGoal && options.mode === "yolo" ? "danger-full-access" : "read-only";
  const server = new AppServer(options.workspacePath, runtime);
  let threadId: string | undefined;
  let turnId: string | undefined;
  let interruptDeadline: ReturnType<typeof setTimeout> | undefined;
  const abort = () => {
    // 活动回合先走 Codex 中断收口并等待命令结束；初始化未回包时关闭执行副本。
    if (threadId && turnId) {
      // 子进程可能确认中断却不发布终态，取消后须有界回收。
      interruptDeadline ??= setTimeout(() => void server.close().catch(() => {}), 1000);
      void server.request("turn/interrupt", { threadId, turnId }).catch(() => server.close());
    } else void server.close().catch(() => {});
  };
  request.abortSignal?.addEventListener("abort", abort, { once: true });
  const opened = new Set<string>();
  let textStarted = false;
  const emittedByItem = new Map<string, string>();
  let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0 };
  try {
    await server.request("initialize", {
      clientInfo: { name: "fenjue", version: "0.1" },
      capabilities: { experimentalApi: true },
    });
    server.send({ method: "initialized" });
    const startFreshThread = async (): Promise<string> => {
      const thread = await server.request("thread/start", {
        cwd: options.workspacePath,
        model: options.modelId,
        ...(isolatedThread ? { ephemeral: true } : {}),
        approvalPolicy: expectedApprovalPolicy,
        sandbox: expectedSandbox,
      });
      const id = thread?.thread?.id;
      if (typeof id !== "string" || !id) throw new Error("Codex did not start a thread");
      return id;
    };
    let resumed = false;
    if (candidateThreadId) {
      try {
        const resumedThread = await server.request("thread/resume", {
          threadId: candidateThreadId,
          model: options.modelId,
          excludeTurns: true,
        });
        if (
          resumeMatchesExpectedThread(
            resumedThread,
            candidateThreadId,
            options.workspacePath,
            expectedApprovalPolicy,
            expectedSandbox,
          )
        ) {
          threadId = candidateThreadId;
          resumed = true;
        }
      } catch (error) {
        request.abortSignal?.throwIfAborted();
        // 实测占用和 rollout 缺失都返回 -32600，只检查当前恢复请求及目标 thread 的错误。
        if (error instanceof CodexRpcError && error.method === "thread/resume" && error.code === -32600) {
          if (error.message === `thread ${candidateThreadId} already has an active writer`) {
            throw new Error("Codex 会话正被另一客户端占用，请释放后重试。");
          }
          if (error.message !== `no rollout found for thread id ${candidateThreadId}`) {
            throw new Error("暂时无法恢复 Codex 会话，请重试。");
          }
        } else {
          throw new Error("暂时无法恢复 Codex 会话，请重试。");
        }
      }
    }
    if (!threadId) {
      threadId = await startFreshThread();
      resumed = false;
    }
    if (continuation && threadId) {
      let dirty = false;
      try {
        dirty = await continuation.beginThread(threadId, runtimeIdentity);
      } catch {
        dirty = false;
      }
      // 无法把脏状态落盘时不能安全续接旧线程；在同一轮内重新建线程并投影历史。
      if (resumed && !dirty) {
        resumed = false;
        threadId = await startFreshThread();
        try {
          await continuation.beginThread(threadId, runtimeIdentity);
        } catch {
          // 新线程尚未发送 turn/start；即使登记失败也只会让下一轮回退 fresh，不阻塞本轮。
        }
      }
    }
    if (resumed && gap.length) {
      // 复用完整历史的附件与工具校验。占位输入仅用于划定投影边界，不进入补入项。
      const delta = await createCodexHistory({
        ...request, messages: [...gap, { role: "user", content: "boundary" }],
      }, options);
      if (delta.items.length) await server.request("thread/inject_items", { threadId, items: delta.items });
    }
    if (!resumed && history.items.length)
      await server.request("thread/inject_items", { threadId, items: history.items });
    request.abortSignal?.throwIfAborted();
    const started = await server.request("turn/start", {
      threadId,
      model: options.modelId,
      input: history.input,
      // UI 的档位属于引擎选择；不传时让 Codex 使用自身配置，避免伪造默认强度。
      ...(reasoningEffort ? { effort: reasoningEffort } : {}),
    });
    if (!started.turn?.id) throw new Error("Codex did not start a turn");
    turnId = started.turn.id;
    if (request.abortSignal?.aborted) abort();
    // 已开始条目的完成事件可能排在回合终态之后；终态后最多再等这么久。
    const trailingItemMs = 1000;
    const settled = new Set<string>();
    // 单条通知的处理只有这一条路径，回合终态后补到的工具完成事件也走这里。
    async function* handle(message: Rpc): AsyncGenerator<ModelEvent, boolean> {
      const p = message.params ?? {};
      if (message.id !== undefined && message.method) {
        if (
          message.method === "item/commandExecution/requestApproval" ||
          message.method === "item/fileChange/requestApproval"
        )
          server.send({
            id: message.id,
            result: verifyingGoal
              ? { decision: "decline" }
              : await approval(options, message, request.abortSignal),
          });
        else
          server.send({
            id: message.id,
            error: { code: -32601, message: "Unsupported Codex interaction; no action approved" },
          });
        return false;
      }
      const delta = message.method === "item/agentMessage/delta";
      const completedText = message.method === "item/completed" && p.item?.type === "agentMessage";
      if (delta || completedText) {
        // 进度和结论可能属于不同消息；完成事件只能扣除同一消息已发送的正文。
        const id = String(delta ? p.itemId : p.item.id);
        const emitted = emittedByItem.get(id) ?? "";
        const incoming = String((delta ? p.delta : p.item.text) ?? "");
        const suffix = delta ? incoming : incoming.startsWith(emitted) ? incoming.slice(emitted.length) : "";
        if (suffix) {
          emittedByItem.set(id, emitted + suffix);
          if (!textStarted) {
            yield { type: "text_start", id: "codex-text" };
            textStarted = true;
          }
          yield { type: "text_delta", id: "codex-text", text: suffix };
        }
      }
      if (message.method === "thread/tokenUsage/updated") {
        observeContextWindow(p.tokenUsage?.modelContextWindow);
        const last = p.tokenUsage?.last;
        if (last)
          usage = {
            inputTokens: last.inputTokens ?? 0,
            outputTokens: last.outputTokens ?? 0,
            totalTokens: last.totalTokens ?? 0,
            cacheReadTokens: last.cachedInputTokens ?? 0,
          };
      }
      const item = p.item;
      if (
        item &&
        [
          "commandExecution",
          "fileChange",
          "mcpToolCall",
          "dynamicToolCall",
          "collabAgentToolCall",
          "subAgentActivity",
          "webSearch",
          "imageView",
          "sleep",
          "imageGeneration",
          "plan",
          "enteredReviewMode",
          "exitedReviewMode",
          "contextCompaction",
        ].includes(item.type)
      ) {
        const id = String(item.id),
          name = "Codex" + item.type[0].toUpperCase() + item.type.slice(1);
        if (!opened.has(id)) {
          opened.add(id);
          // aggregatedOutput 归结果所有；重复放进 input 会让冷恢复历史再膨胀一倍。
          const { aggregatedOutput: _output, ...input } = item;
          yield { type: "tool_call", toolCall: { id, name, input, providerExecuted: true } };
        }
        if (message.method === "item/completed") {
          settled.add(id);
          yield {
            type: "provider_tool_result",
            toolCallId: id,
            toolName: name,
            output: await projectCodexToolOutput(
              typeof item.aggregatedOutput === "string"
                ? item.aggregatedOutput
                : JSON.stringify(item),
              name,
              options,
              request.abortSignal,
            ),
            isError: item.status === "failed",
          };
        }
      }
      return message.method === "turn/completed";
    }
    while (true) {
      const message = (await server.next())!;
      if (!(yield* handle(message))) continue;
      const status = message.params?.turn?.status;
      if (request.abortSignal?.aborted || status === "interrupted")
        throw new Error("Codex turn interrupted");
      if (status !== "completed")
        throw new Error(message.params?.turn?.error?.message ?? "Codex turn failed");
      // Codex 可能把工具完成事件排在回合终态之后（实测晚约 50 ms）。先收齐已开始条目的
      // 结果，否则正常结束的命令会被记成"结果未到达"。
      const deadline = Date.now() + trailingItemMs;
      while (settled.size < opened.size) {
        const left = deadline - Date.now();
        if (left <= 0) break;
        const trailing = await server.next(left);
        if (!trailing || trailing.method === "turn/completed") break;
        yield* handle(trailing);
      }
      if (textStarted) yield { type: "text_end", id: "codex-text" };
      yield { type: "finish", finishReason: "stop", usage };
      break;
    }
  } finally {
    clearTimeout(interruptDeadline);
    request.abortSignal?.removeEventListener("abort", abort);
    await server.close();
  }
}
export function createCodexEngineModel(options: CodexEngineOptions): Model {
  const model: Model = {
    providerId: createModelProviderId("codex-engine"),
    modelId: createModelId(options.modelId),
    displayName: `Codex · ${options.modelId}`,
    requestCapabilities: { attachmentReferences: true },
    properties: {
      requiresMfjsToolSchema: false,
      contextWindow: 128000,
      inputFormat: {
        supportsText: true,
        supportsImage: true,
        supportsVideo: false,
        supportsAudio: false,
        supportsPdf: false,
      },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: true,
    },
    optionSpecs: {
      // Runtime 会复用模型实例，不能在构造时固化尚未加载或已过期的目录。
      get reasoningLevel() {
        const entry = options.codexCatalog?.peek()?.models.find((item) => item.id === options.modelId);
        const levels = entry?.reasoningEfforts;
        return { values: levels?.length ? [...new Set(levels)] : ["default"], map: "{}" };
      },
      maxOutputTokens: { max: 32768, map: "{}" },
    },
    options: {},
    bind() {
      return model;
    },
    streamText(request) {
      return stream(options, request, (value) => {
        // 容量只认当前 Codex 的实际报告，不从累计 usage 或模型名猜测。
        if (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
          model.properties.contextWindow = value;
      });
    },
    async generateText(request) {
      if (getCurrentModelInvocationContext()?.modelCall?.operation !== "goal_completion_verification")
        throw new Error("Codex execution engine requires streaming execution");

      let text = "";
      for await (const event of model.streamText(request)) {
        if (event.type === "text_delta") text += event.text;
        if (event.type === "tool_call")
          throw new Error("Codex goal verifier attempted to use a tool");
        if (event.type === "finish")
          return { text, finishReason: event.finishReason, usage: event.usage };
      }
      throw new Error("Codex goal verification ended without a result");
    },
  };
  return model;
}

export { createCodexModelCatalog } from "./model-catalog.js";
export { resolveDshCuaMcpServers } from "./dsh-cua-server.js";
export type {
  CodexModelCatalogOptions,
  CodexModelCatalogReader,
} from "./model-catalog.js";

export { createCodexAccount } from "./account.js";
export { changeCodexRuntime, manageEngineSettings } from "./runtime-management.js";
export { readCodexVersion } from "./runtime-info.js";
export { readCodexQuota, readDshQuota, consumeResetCredit } from "./quota.js";

export function createDshEngineModel(options: CodexEngineOptions): Model {
  const model: Model = {
    providerId:createModelProviderId("dsh-engine"),modelId:createModelId(options.modelId),
    displayName:"DeepSeek Harness · "+options.modelId,
    properties:{
      requiresMfjsToolSchema:false,contextWindow:128000,
      inputFormat:{supportsText:true,supportsImage:false,supportsAudio:false,supportsVideo:false,supportsPdf:false},
      outputFormat:{supportsText:true},supportsToolCall:true,supportsJsonSchemaOutput:false,
      supportsNativeWebSearch:false,supportsMidConversationSystem:false,
    },
    optionSpecs:{reasoningLevel:{values:["high"],map:"{}"},maxOutputTokens:{max:32768,map:"{}"}},options:{}, bind(){return model;},
    streamText(request){
      return streamDsh(options,request,async (msg,signal)=>(await approval(options,msg,signal)).decision==="accept");
    },
    async generateText(){throw Error("DeepSeek Harness requires streaming execution");},
  };
  return model;
}
