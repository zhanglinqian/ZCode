// workspace-config topic（v4 additive 新增）：workspace 级配置目录的活性数据源。
// 背景：旧协议里 provider registry / 模型目录热更新经 per-session `state.updated`（settings patch）
// 下发，host 侧 zcodeTaskIndexSyncer 转成 workspace_config_options_update 广播给 UI；
// 旧 session/subscribe + state.updated 词表不承载配置目录，统一改走本 topic。
// 语义：conflated 最新态（同 sessions-index），载荷是 workspace 级配置目录 + slash 命令目录。
// 注意这是 workspace 级不是 session 级——session 级 current 选择在 conversation topic 的
// `config`（sessionConfigStateSchema）里；本 topic 的 currentValue 表示 workspace 缺省。
// 纪律：additive 演进——新增 topic / 新增可选字段合法，改已有字段形状不合法。
import { z } from "zod";
import { codexReasoningEffortSchema } from "../model-selection.js";

// 与 host 侧 ZCodeConfigSelectValue（zcode-task-types-core）结构对齐：
// syncer 转发 workspace_config_options_update 时零映射直通，下游 useZCodeConfig 消费面不改。
export const workspaceConfigSelectValueSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().optional(),
  // 值来源：原生模型列表或会话侧注入项（UI 去重与展示控制）。
  origin: z.enum(["native", "injected"]).optional(),
  // 模型选项所属供应商/分组 id（provider → model 分组选择）。
  modelProviderId: z.string().optional(),
  modelProviderName: z.string().optional(),
  // 缺失表示旧 payload/能力未知；空数组表示 catalog 已知没有可选 reasoning 档位。
  modelThoughtLevels: z.array(z.string()).optional(),
  modelDefaultThoughtLevel: z.string().optional(),
});
export type WorkspaceConfigSelectValue = z.infer<typeof workspaceConfigSelectValueSchema>;

// 与 host 侧 ZCodeConfigOption 结构对齐（id: model / mode / thought_level / 自定义）。
export const workspaceConfigOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  category: z.string().optional(),
  type: z.enum(["select", "boolean"]),
  currentValue: z.union([z.string(), z.boolean()]),
  options: z.array(workspaceConfigSelectValueSchema).optional(),
});
export type WorkspaceConfigOption = z.infer<typeof workspaceConfigOptionSchema>;

// slash 命令目录（workspace 级；与 host 侧 ZCodeSlashCommand 对齐）。
export const workspaceSlashCommandSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputHint: z.string().optional(),
  source: z.enum(["builtin", "custom"]).optional(),
});
export type WorkspaceSlashCommand = z.infer<typeof workspaceSlashCommandSchema>;

// Codex 模型目录：只由目标端 CLI 的 codex-engine 取得（实时 model/list，失败回落内置目录），
// 经本 topic 下发；当前选择仍在 conversation topic 的 config.executionEngine.modelId。
// live = app-server 返回的可见目录；local = 内置目录兜底。缺省表示尚未取得，界面只显示当前值。
export const codexModelCatalogSchema = z.object({
  source: z.enum(["live", "local"]),
  fetchedAt: z.number().int().nonnegative(),
  models: z.array(
    z
      .object({
        id: z.string().min(1),
        displayName: z.string().optional(),
        reasoningEfforts: z.array(codexReasoningEffortSchema).optional(),
        defaultReasoningEffort: codexReasoningEffortSchema.optional(),
      })
      .strict(),
  ),
});
export type CodexModelCatalog = z.infer<typeof codexModelCatalogSchema>;

// topic 载荷本体：整体替换语义（conflated 最新态，绝不深合并——同一纪律）。
export const workspaceConfigStateSchema = z.object({
  configOptions: z.array(workspaceConfigOptionSchema),
  slashCommands: z.array(workspaceSlashCommandSchema),
  // additive：旧发送方不带此字段，接收方按「目录未知」处理。
  codexModels: codexModelCatalogSchema.optional(),
});
export type WorkspaceConfigState = z.infer<typeof workspaceConfigStateSchema>;

export const workspaceConfigSnapshotSchema = z.object({
  protocolVersion: z.literal(1),
  workspaceId: z.string(),
  // host 级配置日志代际（与 sessions-index 的 logEpoch 同构、彼此独立）。
  logEpoch: z.string(),
  config: workspaceConfigStateSchema,
});
export type WorkspaceConfigSnapshot = z.infer<typeof workspaceConfigSnapshotSchema>;

// delta 集合刻意只有一个 op：配置目录是小体量整体替换态，不做字段级增量。
export const workspaceConfigDeltaSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("config.updated"),
    config: workspaceConfigStateSchema,
  }),
]);
export type WorkspaceConfigDelta = z.infer<typeof workspaceConfigDeltaSchema>;

/** workspace-config topic key 构造（与 parseWorkspaceConfigTopic 对偶）。 */
export function workspaceConfigTopic(workspaceId: string): string {
  return `workspace-config/${workspaceId}`;
}

/** workspace-config topic key 解析（"workspace-config/<workspaceId>"）。 */
export function parseWorkspaceConfigTopic(topic: string): string | null {
  if (!topic.startsWith("workspace-config/")) return null;
  const workspaceId = topic.slice("workspace-config/".length);
  return workspaceId.length > 0 ? workspaceId : null;
}

// 管理信息单独查询，避免旧接收方拒绝带扩展字段的严格模型条目。
const generation = z.number().int().nonnegative().safe();
const loginId = z.string().min(1).max(256);
// WorkBuddy / MiniMax Code 这类复用本机 CLI 的外部引擎状态：只读发现，不下载、不安装。
const localEngineModel = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  maxInputTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  supportsImages: z.boolean().optional(),
  reasoningEfforts: z.array(z.string().min(1)),
}).strict();
const engineRuntimeSource = z.enum(["bundle", "managed", "app", "override", "path"]);
const localEngineStatus = z.object({
  state: z.enum(["missing", "installed", "broken"]),
  version: z.string().optional(),
  source: engineRuntimeSource.optional(),
  appVersion: z.string().optional(),
  cliVersion: z.string().optional(),
  path: z.string().optional(),
  installDirectory: z.string().optional(),
  dataDir: z.string().optional(),
  credential: z.enum(["configured", "missing"]).optional(),
  credentialClearable: z.boolean().optional(),
  providers: z.array(z.string().min(1)).optional(),
  defaultModelId: z.string().optional(),
  models: z.array(localEngineModel),
}).strict();
const apiKeyValue = z.string().min(1).max(4096);
const minimaxApiFormat = z.enum([
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "google-generative-ai",
]);
/** 外部 CLI 自己的账号登录态（只读，取自 CLI 状态文件，不含凭据）。 */
const localEngineAccount = z.object({
  state: z.enum(["authenticated", "authorizing", "signed-out", "unknown"]),
  region: z.string().optional(),
}).strict();
const engineSource = z.union([
  z.object({mode:z.enum(["auto","mirror","official"])}).strict(),
  z.object({mode:z.literal("custom"),url:z.string().max(2048)}).strict(),
]);
export const codexManagementParamsSchema = z.union([
  z.object({action:z.literal("dshInstall"),generation,version:z.string().min(1).max(64)}).strict(),
  // 只读检查各外部执行引擎官方 npm 最新版；不下载、不安装，是否更新由用户决定。
  z.object({action:z.literal("engineUpdateCheck"),engine:z.enum(["codex","dsh","workbuddy","minimax"])}).strict(),
  z.object({action:z.literal("workbuddyInstall"),version:z.string().min(1).max(64).optional()}).strict(),
  z.object({action:z.literal("minimaxInstall"),version:z.string().min(1).max(64).optional()}).strict(),
  z.object({action:z.literal("minimaxLogin")}).strict(),
  z.object({action:z.literal("minimaxLoginStatus"),loginId}).strict(),
  z.object({action:z.literal("minimaxCancelLogin"),loginId}).strict(),
  z.object({action:z.literal("minimaxLogout")}).strict(),
  z.object({action:z.literal("codexApiKeySet"),apiKey:apiKeyValue}).strict(),
  z.object({action:z.literal("dshApiKeySet"),apiKey:apiKeyValue}).strict(),
  z.object({action:z.literal("dshApiKeyClear")}).strict(),
  z.object({action:z.literal("minimaxProviderSet"),name:z.string().min(1).max(160),baseUrl:z.string().url().max(2048),apiFormat:minimaxApiFormat,model:z.string().min(1).max(256),apiKey:apiKeyValue}).strict(),
  z.object({action:z.literal("minimaxProviderRemove"),providerId:z.string().min(1).max(200)}).strict(),
  z.object({action:z.literal("workbuddyCredentialSet"),kind:z.enum(["apiKey","authToken"]),credential:apiKeyValue}).strict(),
  z.object({action:z.literal("workbuddyCredentialClear")}).strict(),
  z.object({action:z.enum(["settings","candidate"])}).strict(),
  z.object({action:z.literal("sourceSave"),expected:generation,source:engineSource}).strict(),
  z.object({action:z.literal("sourceProbe"),source:engineSource}).strict(),
  z.object({action:z.enum(["account","login","logout","resetCatalog"])}).strict(),
  z.object({action:z.enum(["loginStatus","cancelLogin"]),loginId}).strict(),
  z.object({
    action: z.enum(["version", "check", "catalog", "refresh"]),
  }).strict(),
  z.object({action:z.literal("quota")}).strict(),
  z.object({action:z.literal("dshQuota")}).strict(),
  z.object({action:z.literal("dshCuaPermission")}).strict(),
  z.object({action:z.literal("consumeResetCredit"),idempotencyKey:z.string().min(1).max(128),creditId:z.string().min(1).max(256).nullable().optional()}).strict(),
  z.object({ action: z.literal("install"), generation, version: z.union([z.string().regex(/^\d+\.\d+\.\d+$/u), z.literal("0.171.0-alpha.13.2")]) }).strict(),
  z.object({ action: z.literal("rollback"), generation }).strict(),
]);
export type CodexManagementParams = z.infer<typeof codexManagementParamsSchema>;
export const codexManagementResultSchema = z.discriminatedUnion("kind", [
  z.object({kind:z.literal("settings"),dsh:z.object({state:z.enum(["missing","installed","broken"]),generation,candidate:z.string(),nodeReady:z.boolean(),version:z.string().optional(),source:engineRuntimeSource.optional(),installDirectory:z.string().optional(),credential:z.enum(["configured","missing"]).optional(),credentialClearable:z.boolean().optional()}).strict().optional(),workbuddy:localEngineStatus.extend({nodeReady:z.boolean().optional(),candidate:z.string().optional()}).optional(),minimax:localEngineStatus.extend({nodeReady:z.boolean().optional(),candidate:z.string().optional(),account:localEngineAccount.optional()}).optional(),source:engineSource,revision:generation,selection:generation,installDirectory:z.string().optional(),missing:z.boolean(),rollback:z.boolean(),migration:z.boolean(),candidate:z.string().optional(),mirrorOnly:z.boolean().optional()}).strict(),
  z.object({kind:z.literal("probe"),ok:z.boolean(),stage:z.enum(["network","package","signature","archive"])}).strict(),
  z.object({kind:z.literal("account"),auth:z.enum(["none","chatgpt","apiKey","amazonBedrock","gcp"]),email:z.string().optional(),plan:z.string().optional()}).strict(),
  z.object({kind:z.literal("login"),loginId,url:z.string().url()}).strict(),
  z.object({kind:z.literal("waiting")}).strict(),
  z.object({kind:z.literal("canceled")}).strict(),
  z.object({
    kind: z.literal("version"),
    version: z.string().min(1),
    generation: generation.optional(),
    source: engineRuntimeSource,
    installDirectory: z.string().optional(),
    release: z.object({
      version: z.string().min(1),
      publishedAt: z.string().optional(),
      status: z.enum(["ahead", "current", "update"]),
      checkedAt: z.number(),
    }).strict().optional(),
  }).strict(),
  z.object({
    kind: z.literal("engineUpdate"),
    engine: z.enum(["codex", "dsh", "workbuddy", "minimax"]),
    current: z.string().min(1).optional(),
    latest: z.string().min(1),
    status: z.enum(["update", "current", "ahead"]),
    checkedAt: z.number(),
    mirrorOnly: z.boolean().optional(),
    updatable: z.boolean(),
    note: z.enum(["snapshot", "unmanaged", "node"]).optional(),
  }).strict(),
  z.object({
    kind: z.literal("catalog"),
    catalog: codexModelCatalogSchema.nullable(),
    stale: z.boolean(),
    failure: z.enum(["timeout", "unavailable", "changed"]).optional(),
  }).strict(),
  z.object({kind:z.literal("quota"),plan:z.string().optional(),windows:z.array(z.object({key:z.enum(["primary","secondary"]),usedPercent:z.number().min(0).max(100),windowMinutes:z.number().nonnegative().nullable(),resetsAt:z.number().nonnegative().nullable()}).strict()),credits:z.object({hasCredits:z.boolean(),unlimited:z.boolean(),balance:z.string().nullable()}).strict().optional(),resetCredits:z.object({availableCount:z.number().int().nonnegative(),credits:z.array(z.object({id:z.string(),resetType:z.string(),status:z.string(),grantedAt:z.number().nonnegative(),expiresAt:z.number().nonnegative().nullable(),title:z.string().nullable(),description:z.string().nullable()}).strict()).nullable()}).strict().optional(),checkedAt:z.number()}).strict(),
  z.object({kind:z.literal("resetCredit"),outcome:z.enum(["reset","nothingToReset","noCredit","alreadyRedeemed"])}).strict(),
  z.object({kind:z.literal("dshQuota"),available:z.boolean(),balances:z.array(z.object({currency:z.string(),totalBalance:z.number(),grantedBalance:z.number(),toppedUpBalance:z.number()}).strict()),checkedAt:z.number()}).strict(),
  // 焚诀电脑控制（DSH Computer Use.app）的 macOS 系统权限状态：未装/查询失败时 available:false。
  z.object({kind:z.literal("dshCuaPermission"),available:z.boolean(),accessibility:z.enum(["granted","denied"]).optional(),screenRecording:z.enum(["granted","denied"]).optional(),checkedAt:z.number()}).strict(),
  z.object({kind:z.literal("minimaxAccount"),state:z.enum(["authenticated","authorizing","signed-out","unknown"]),region:z.string().optional()}).strict(),
  z.object({kind:z.literal("credential"),engine:z.enum(["codex","dsh","minimax","workbuddy"]),state:z.enum(["configured","missing"])}).strict(),
  z.object({ kind: z.literal("error"), reason: z.enum(["runtime", "registry", "unsupported", "changed", "installFailed", "rollbackFailed", "accountFailed", "credentialFailed", "quotaFailed", "quotaUnavailable", "quotaConsumeFailed"]) }).strict(),
]);
export type CodexManagementResult = z.infer<typeof codexManagementResultSchema>;
