import { createHash } from "node:crypto";
import {
  SESSION_ENTRY_ENGINE_THREAD_BINDING,
  type SessionEntryInfo,
} from "@zcode/contracts";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import type { AgentRuntimeInternal } from "../internal.js";

const BINDING_VERSION = 1 as const;

interface EngineThreadBindingHistory {
  entryCount: number;
  digest: string;
  compactBoundaryId?: string | null;
}

export interface EngineThreadBindingData {
  version: typeof BINDING_VERSION;
  engine: "codex";
  threadId: string;
  state: "clean" | "dirty";
  configFingerprint: string;
  history: EngineThreadBindingHistory;
}

interface PendingEngineThreadBinding {
  turnId: string;
  threadId: string;
  runtimeIdentity: string;
  configFingerprint: string;
}

const pendingBindings = new WeakMap<AgentRuntimeInternal, PendingEngineThreadBinding>();

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function entryDigestPayload(entry: RuntimeMessageEntry): unknown {
  if (entry.kind === "attachment") {
    return {
      kind: "attachment",
      source: entry.metadata?.source,
      content: entry.content,
    };
  }
  return {
    kind: "message",
    source: entry.metadata?.source,
    role: entry.message.role,
    content: entry.message.content,
    toolCalls: entry.message.toolCalls,
    toolCallId: entry.message.toolCallId,
    toolName: entry.message.toolName,
    isError: entry.message.isError,
  };
}

export function digestRuntimeMessageEntries(entries: readonly RuntimeMessageEntry[]): string {
  const hash = createHash("sha256");
  for (const entry of entries) {
    hash.update(canonicalJson(entryDigestPayload(entry)));
    hash.update("\n");
  }
  return hash.digest("hex");
}

function configFingerprint(runtime: AgentRuntimeInternal, runtimeIdentity: string): string | undefined {
  const selection = runtime.getExecutionEngine();
  if (selection.kind !== "codex") return undefined;
  return createHash("sha256")
    .update(
      canonicalJson({
        version: BINDING_VERSION,
        engine: selection.kind,
        // 模型是每轮参数，切换模型不改变会话身份。
        mode: runtime.config.mode ?? "build",
        planEnabled: runtime.getPlanEnabled(),
        workingDirectory: runtime.workingDirectory,
        workspaceRoot: runtime.workspaceRoot,
        runtimeIdentity,
      }),
    )
    .digest("hex");
}

function parseBinding(value: unknown): EngineThreadBindingData | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const history = record.history;
  const historyRecord =
    history && typeof history === "object" ? (history as Record<string, unknown>) : undefined;
  const entryCount = historyRecord?.entryCount;
  if (
    record.version !== BINDING_VERSION ||
    record.engine !== "codex" ||
    typeof record.threadId !== "string" ||
    !record.threadId ||
    (record.state !== "clean" && record.state !== "dirty") ||
    typeof record.configFingerprint !== "string" ||
    typeof entryCount !== "number" ||
    !Number.isInteger(entryCount) ||
    entryCount < 0 ||
    typeof historyRecord?.digest !== "string"
  )
    return undefined;
  return {
    version: BINDING_VERSION,
    engine: "codex",
    threadId: record.threadId,
    state: record.state,
    configFingerprint: record.configFingerprint,
    history: {
      entryCount,
      digest: historyRecord.digest,
      ...(historyRecord.compactBoundaryId === null || typeof historyRecord.compactBoundaryId === "string"
        ? { compactBoundaryId: historyRecord.compactBoundaryId }
        : {}),
    },
  };
}

function bindingEntryId(sessionId: string): string {
  return `${sessionId}:engine-thread-binding`;
}

async function readBinding(
  runtime: AgentRuntimeInternal,
): Promise<EngineThreadBindingData | undefined> {
  const entries = await runtime.sessionStore?.sessionEntries?.({
    sessionID: runtime.sessionId,
    type: SESSION_ENTRY_ENGINE_THREAD_BINDING,
  });
  return parseBinding(entries?.at(-1)?.data);
}

async function writeBinding(
  runtime: AgentRuntimeInternal,
  binding: EngineThreadBindingData,
): Promise<boolean> {
  if (!runtime.sessionStore?.saveSessionEntry) return true;
  const timestamp = Date.now();
  const entry: SessionEntryInfo = {
    id: bindingEntryId(String(runtime.sessionId)),
    sessionID: runtime.sessionId,
    type: SESSION_ENTRY_ENGINE_THREAD_BINDING,
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: binding,
  };
  try {
    await runtime.sessionStore.saveSessionEntry(entry);
    return true;
  } catch (error) {
    runtime.logger?.warn("Engine thread binding persistence failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "runtime.engine_thread_binding.persist_failed",
      module: "core.runtime",
      status: "failed",
    });
    return false;
  }
}

/** Runtime 在调用 Codex 主回合前校验 clean 绑定；返回可恢复 threadId 或 undefined。 */
export async function claimEngineThreadContinuation(
  this: AgentRuntimeInternal,
  runtimeIdentity: string,
  onGap?: (messages: import("@zcode/contracts").ModelInputMessage[]) => void,
): Promise<string | undefined> {
  const fingerprint = configFingerprint(this, runtimeIdentity);
  if (!fingerprint) return undefined;
  let binding: EngineThreadBindingData | undefined;
  try {
    binding = await readBinding(this);
  } catch (error) {
    this.logger?.warn("Engine thread binding read failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "runtime.engine_thread_binding.read_failed",
      module: "core.runtime",
      status: "failed",
    });
    return undefined;
  }
  if (!binding || binding.state !== "clean" || binding.configFingerprint !== fingerprint)
    return undefined;
  const entries = this.messageHistory.borrowReadOnlyRuntimeEntries();
  const prefix = entries.slice(0, binding.history.entryCount);
  const compactBoundaryIndex = entries.findLastIndex(
    (entry) => entry.kind !== "attachment" && entry.metadata?.compactBoundary !== undefined,
  );
  const prefixMatches = entries.length >= binding.history.entryCount &&
    digestRuntimeMessageEntries(prefix) === binding.history.digest;
  const boundaryId = compactBoundaryIndex < 0 ? undefined : entries[compactBoundaryIndex]?.metadata?.compactBoundary?.boundaryId;
  // Bug 原因：每轮只要存在历史压缩标记就从摘要重新补入。正常前缀优先按已提交水位续接；
  // 仅明确的新边界允许替代不匹配的旧前缀，旧绑定缺少边界身份时安全回退。
  const compactedHistory = !prefixMatches && boundaryId !== undefined &&
    binding.history.compactBoundaryId !== undefined && binding.history.compactBoundaryId !== boundaryId;
  if (!prefixMatches && !compactedHistory) return undefined;
  if (!compactedHistory && entries.length <= binding.history.entryCount) return undefined;
  // 跨回合/冷恢复重复注入的同一份上下文已在旧 thread 内，不算新内容；其余运行时上下文作为增量传递。
  const trailing = entries.slice(compactedHistory ? compactBoundaryIndex : binding.history.entryCount).filter((entry) => {
    if (entry.kind !== "attachment") return true;
    const source = entry.metadata?.source;
    // shell 初始化完成的公告与冷恢复时的 shell 环境块同源；内容差异（"was unknown"）属于环境推进，不是历史改写。
    if (
      source === "environment" &&
      prefix.some((previous) => previous.kind === "attachment" && previous.metadata?.source === "environment")
    )
      return false;
    return !prefix.some(
      (previous) =>
        previous.kind === "attachment" &&
        previous.metadata?.source === source &&
        previous.content === entry.content,
    );
  });
  if (!trailing.some((entry) => entry.kind !== "attachment" && entry.metadata?.source === "real_user"))
    return undefined;
  // 其他引擎可在绑定水位后追加消息。只投影已结算区间，最后一条用户输入由 turn/start 发送。
  const lastUser = trailing.findLastIndex(
    (entry) => entry.kind !== "attachment" && entry.metadata?.source === "real_user",
  );
  // 换模时 model 公告位于用户输入之后，和其他新增上下文一起补入，不能因此放弃原线程。
  if (trailing.slice(lastUser + 1).some((entry) => entry.kind !== "attachment")) return undefined;
  const gap = trailing.filter((_, index) => index !== lastUser);
  if (gap.length) {
    if (!onGap) return undefined;
    onGap(gap.map((entry) => entry.kind === "attachment"
      ? { role: "user" as const, content: entry.content }
      : entry.message));
  }
  return binding.threadId;
}

/** 本轮确定使用新 thread（或恢复成功）后、turn/start 前登记 dirty。 */
export async function beginEngineThreadExecution(
  this: AgentRuntimeInternal,
  threadId: string,
  runtimeIdentity: string,
): Promise<boolean> {
  const fingerprint = configFingerprint(this, runtimeIdentity);
  const turnId = this.getActiveTurnInfo()?.turnId;
  if (!fingerprint || !turnId || !threadId) return false;
  const pending: PendingEngineThreadBinding = {
    turnId: String(turnId),
    threadId,
    runtimeIdentity,
    configFingerprint: fingerprint,
  };
  pendingBindings.set(this, pending);
  return writeBinding(this, {
    version: BINDING_VERSION,
    engine: "codex",
    threadId,
    state: "dirty",
    configFingerprint: fingerprint,
    history: { entryCount: 0, digest: "" },
  });
}

/** 回合成功且 canonical 消息/终态持久化后，把本轮线程提升为 clean 并记录新历史水位。 */
export async function commitEngineThreadBinding(this: AgentRuntimeInternal): Promise<void> {
  const pending = pendingBindings.get(this);
  pendingBindings.delete(this);
  if (!pending || String(this.getActiveTurnInfo()?.turnId ?? "") !== pending.turnId) return;
  const fingerprint = configFingerprint(this, pending.runtimeIdentity);
  if (!fingerprint || fingerprint !== pending.configFingerprint) return;
  const entries = this.messageHistory.borrowReadOnlyRuntimeEntries();
  await writeBinding(this, {
    version: BINDING_VERSION,
    engine: "codex",
    threadId: pending.threadId,
    state: "clean",
    configFingerprint: fingerprint,
    history: {
      entryCount: entries.length,
      digest: digestRuntimeMessageEntries(entries),
      compactBoundaryId: entries.findLast((entry) => entry.kind !== "attachment" && entry.metadata?.compactBoundary)?.metadata?.compactBoundary?.boundaryId ?? null,
    },
  });
}

/** 回合失败、取消或退出时丢弃内存中的本轮待提交绑定；持久层 dirty 由下次 fresh 覆盖。 */
export function clearPendingEngineThreadBinding(this: AgentRuntimeInternal): void {
  pendingBindings.delete(this);
}
