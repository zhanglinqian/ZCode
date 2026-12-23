import { randomUUID } from "node:crypto";
import { getCurrentModelInvocationContext, type ToolCallId } from "@zcode/contracts";
import type { CodexEngineOptions } from "./contract.js";
import type { Rpc } from "./app-server.js";

export type ExternalApprovalEngine = "codex" | "dsh" | "workbuddy" | "minimax";

const externalToolNames: Record<Exclude<ExternalApprovalEngine, "codex">, string> = {
  dsh: "DshTool",
  workbuddy: "WorkbuddyTool",
  minimax: "MiniMaxTool",
};

/**
 * 外部引擎的权限请求统一走 PermissionBroker：只登记"允许/拒绝一次"，不代选永久许可。
 * Codex 走 app-server 自有方法名；dsh / workbuddy / minimax 都是标准 ACP 的
 * `session/request_permission`，由调用方用 engine 参数区分，卡片与规则 ID 才能按引擎归因。
 */
export async function approval(
  options: CodexEngineOptions,
  message: Rpc,
  signal?: AbortSignal,
  engine: ExternalApprovalEngine = message.method === "session/request_permission" ? "dsh" : "codex",
) {
  if (
    !options.broker ||
    !options.publishPermissionRequested ||
    !options.publishPermissionResolved ||
    options.mode === "plan"
  )
    return { decision: "decline" };
  const p = message.params ?? {};
  const trace = getCurrentModelInvocationContext()?.traceContext ?? options.traceContext;
  const requestId = `${engine}:${randomUUID()}`;
  // providerExecuted 工具保留上游原 ID；不能再加 tool_ 前缀，否则卡片无法关联工具行。
  const toolCallId = String(p.itemId ?? message.id) as ToolCallId;
  const toolName = engine === "codex"
    ? message.method?.includes("fileChange") ? "CodexFileChange" : "CodexCommandExecution"
    : externalToolNames[engine];
  const reason = String(p.reason ?? (engine === "codex" ? "Codex requested permission" : `${engine} requested permission`));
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
      ruleId: `${engine}.external-approval`,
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
        { requestId, toolCallId, decision: "deny", reason: `${engine} approval cancelled` },
        trace,
      );
  }
}
