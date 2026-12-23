import type {
  Model,
  ToolArtifactStorePort,
  PermissionBrokerPort,
  SessionId,
  TraceContext,
  CollaborationMode,
  PermissionRequestedPayload,
  PermissionResolvedPayload,
} from "@zcode/contracts";
export interface CodexThreadContinuationPort {
  /** Runtime 校验完 clean 绑定与历史前缀后返回可恢复的 Codex threadId。 */
  claimThread(runtimeIdentity: string, onGap?: (messages: import("@zcode/contracts").ModelInputMessage[]) => void): Promise<string | undefined> | string | undefined;
  /** 本轮实际使用的线程登记为 dirty；返回 false 表示未能安全落盘。 */
  beginThread(threadId: string, runtimeIdentity: string): Promise<boolean> | boolean;
}
export interface CodexEngineOptions {
  codexCatalog?: Pick<import("./model-catalog.js").CodexModelCatalogReader, "peek" | "get" | "status">;
  workspacePath: string;
  modelId: string;
  reasoningEffort?: Extract<import("@zcode/shared/model-selection").ExecutionEngineSelection, { kind: "codex" }>["reasoningEffort"];
  sessionId: SessionId;
  traceContext: TraceContext;
  mode: CollaborationMode;
  threadContinuation?: CodexThreadContinuationPort;
  broker?: PermissionBrokerPort;
  artifactStore?: ToolArtifactStorePort;
  publishPermissionRequested?: (
    payload: PermissionRequestedPayload,
    trace: TraceContext,
  ) => Promise<void>;
  publishPermissionResolved?: (
    payload: PermissionResolvedPayload,
    trace: TraceContext,
  ) => Promise<void>;
}
/** 主用户回合优先恢复 Runtime 提供的 clean thread，否则新建 thread 并投影已有上下文。 */
export interface CodexEngineContract {
  createModel(options: CodexEngineOptions): Model;
}
