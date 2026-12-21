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
export interface CodexEngineOptions {
  codexCatalog?: Pick<import("./model-catalog.js").CodexModelCatalogReader, "peek" | "get" | "status">;
  workspacePath: string;
  modelId: string;
  reasoningEffort?: Extract<import("@zcode/shared/model-selection").ExecutionEngineSelection, { kind: "codex" }>["reasoningEffort"];
  sessionId: SessionId;
  traceContext: TraceContext;
  mode: CollaborationMode;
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
/** 全新 thread 投影已有上下文；Codex 执行工具，调用方只消费 providerExecuted 事件。 */
export interface CodexEngineContract {
  createModel(options: CodexEngineOptions): Model;
}
