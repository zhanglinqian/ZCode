import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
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
import { resolveCodexRuntime, codexProcessEnv } from "./runtime.js";
import { projectCodexToolOutput } from "./output.js";
import { createCodexHistory } from "./content.js";

type Rpc = {
  id?: number | string;
  method?: string;
  params?: Record<string, any>;
  result?: any;
  error?: { code?: number; message: string };
};
class AppServer {
  private child;
  private nextId = 0;
  private pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void }
  >();
  private events: Rpc[] = [];
  private wake?: () => void;
  private stopped?: Error;
  constructor(cwd: string, runtime: { executable: string; additionalPath?: string }) {
    const executable = runtime.executable;
    const shell = process.platform === "win32" && !/\.exe$/iu.test(executable);
    if (shell && executable.includes('"'))
      throw new Error("Codex executable path must not contain quotes");
    // Windows 原生 exe 的安装目录含空格时应直接启动；npm cmd 入口才经 shell。
    this.child = spawn(shell ? `"${executable}"` : executable, ["app-server"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell,
      env: codexProcessEnv(runtime),
    });
    // stderr 可能包含本机配置/路径；不透传到会话和生产日志。
    this.child.stderr.resume();
    const reader = createInterface({ input: this.child.stdout });
    reader.on("line", (line) => {
      try {
        if (line.length > 16 * 1024 * 1024) throw new Error("Codex protocol item exceeds limit");
        const message: Rpc = JSON.parse(line);
        if (message.id !== undefined && !message.method) {
          const wait = this.pending.get(Number(message.id));
          this.pending.delete(Number(message.id));
          if (message.error) wait?.reject(new Error(message.error.message));
          else wait?.resolve(message.result);
        } else {
          this.events.push(message);
          this.wake?.();
        }
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error("Invalid Codex protocol"));
      }
    });
    this.child.on("error", (error) => this.fail(error));
    this.child.on("exit", (code) => this.fail(new Error(`Codex app-server exited (${code})`)));
  }
  private fail(error: Error) {
    this.stopped = error;
    for (const wait of this.pending.values()) wait.reject(error);
    this.pending.clear();
    this.wake?.();
  }
  send(value: Rpc) {
    if (this.stopped) throw this.stopped;
    this.child.stdin.write(JSON.stringify(value) + "\n");
  }
  request(method: string, params: Record<string, unknown>): Promise<any> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.send({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  async next(): Promise<Rpc> {
    while (!this.events.length) {
      if (this.stopped) throw this.stopped;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = undefined;
    }
    return this.events.shift()!;
  }
  async close() {
    if (!this.child.pid || this.child.exitCode !== null || this.child.signalCode !== null) return;
    const done = once(this.child, "exit");
    if (process.platform === "win32") {
      // cmd 入口的子进程也属于本轮；只结束外层 shell 会遗留仍可执行的 Codex 进程。
      const killer = spawn("taskkill.exe", ["/pid", String(this.child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      await once(killer, "close");
      await done;
      return;
    }
    this.child.kill("SIGTERM");
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 5000);
    try {
      await done;
    } finally {
      clearTimeout(timer);
    }
  }
}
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
  const requestId = `codex:${randomUUID()}`;
  // providerExecuted 工具保留上游原 ID；不能再加 tool_ 前缀，否则卡片无法关联工具行。
  const toolCallId = String(p.itemId ?? message.id) as ToolCallId;
  const toolName = message.method?.includes("fileChange")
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
      ruleId: "codex.external-approval",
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
async function* stream(
  options: CodexEngineOptions,
  request: ModelRequest,
  observeContextWindow: (value: unknown) => void,
): AsyncIterable<ModelEvent> {
  const history = await createCodexHistory(request, options);
  request.abortSignal?.throwIfAborted();
  const runtime = await resolveCodexRuntime();
  request.abortSignal?.throwIfAborted();
  const server = new AppServer(options.workspacePath, runtime);
  let threadId: string | undefined;
  let turnId: string | undefined;
  const abort = () => {
    // 活动回合先走 Codex 中断收口并等待命令结束；初始化未回包时关闭执行副本。
    if (threadId && turnId)
      void server.request("turn/interrupt", { threadId, turnId }).catch(() => server.close());
    else void server.close().catch(() => {});
  };
  request.abortSignal?.addEventListener("abort", abort, { once: true });
  const opened = new Set<string>();
  let textStarted = false;
  let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0 };
  try {
    await server.request("initialize", {
      clientInfo: { name: "fenjue", version: "0.1" },
      capabilities: { experimentalApi: true },
    });
    server.send({ method: "initialized" });
    const thread = await server.request("thread/start", {
      cwd: options.workspacePath,
      model: options.modelId,
      approvalPolicy: options.mode === "yolo" ? "never" : "on-request",
      sandbox: options.mode === "yolo" ? "danger-full-access" : "read-only",
    });
    threadId = thread.thread.id;
    if (history.items.length)
      await server.request("thread/inject_items", { threadId, items: history.items });
    request.abortSignal?.throwIfAborted();
    const started = await server.request("turn/start", {
      threadId,
      input: history.input,
    });
    if (!started.turn?.id) throw new Error("Codex did not start a turn");
    turnId = started.turn.id;
    if (request.abortSignal?.aborted) abort();
    while (true) {
      const message = await server.next();
      const p = message.params ?? {};
      if (message.id !== undefined && message.method) {
        if (
          message.method === "item/commandExecution/requestApproval" ||
          message.method === "item/fileChange/requestApproval"
        )
          server.send({
            id: message.id,
            result: await approval(options, message, request.abortSignal),
          });
        else
          server.send({
            id: message.id,
            error: { code: -32601, message: "Unsupported Codex interaction; no action approved" },
          });
        continue;
      }
      if (message.method === "item/agentMessage/delta") {
        if (!textStarted) {
          yield { type: "text_start", id: "codex-text" };
          textStarted = true;
        }
        yield { type: "text_delta", id: "codex-text", text: String(p.delta) };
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
        if (message.method === "item/completed")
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
      if (
        message.method === "item/completed" &&
        item?.type === "agentMessage" &&
        !textStarted &&
        item.text
      ) {
        yield { type: "text_start", id: "codex-text" };
        textStarted = true;
        yield { type: "text_delta", id: "codex-text", text: String(item.text) };
      }
      if (message.method === "turn/completed") {
        const status = p.turn?.status;
        if (request.abortSignal?.aborted || status === "interrupted")
          throw new Error("Codex turn interrupted");
        if (status !== "completed") throw new Error(p.turn?.error?.message ?? "Codex turn failed");
        if (textStarted) yield { type: "text_end", id: "codex-text" };
        yield { type: "finish", finishReason: "stop", usage };
        break;
      }
    }
  } finally {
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
      reasoningLevel: { values: ["low", "medium", "high"], map: "{}" },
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
    async generateText() {
      // 工具由 Codex 执行，只能通过流事件持久化；不能执行后丢弃工具结果。
      throw new Error("Codex execution engine requires streaming execution");
    },
  };
  return model;
}
