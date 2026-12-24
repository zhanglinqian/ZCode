import { z } from "zod";

export const codexReasoningEffortSchema = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

/** 执行引擎独立于 API 模型选择；切回焚诀继续使用原 ModelSelection。 */
export const executionEngineSelectionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("zcode") }).strict(),
  z.object({ kind: z.literal("dsh"), modelId: z.literal("deepseek-v4-flash") }).strict(),
  z.object({ kind: z.literal("workbuddy"), modelId: z.string().trim().min(1) }).strict(),
  z.object({ kind: z.literal("minimax"), modelId: z.string().trim().min(1) }).strict(),
  z
    .object({
      kind: z.literal("codex"),
      modelId: z.string().trim().min(1),
      reasoningEffort: codexReasoningEffortSchema.optional(),
    })
    .strict(),
]);
export type ExecutionEngineSelection = z.infer<typeof executionEngineSelectionSchema>;
/** 非焚诀原生的执行引擎；这些引擎的模型由外部 CLI 提供，不走原生 Registry。 */
export const externalExecutionEngineKinds = ["codex", "dsh", "workbuddy", "minimax"] as const;
export type ExternalExecutionEngineKind = (typeof externalExecutionEngineKinds)[number];
/** 外部引擎 Model 的 providerId；core 用它跳过只对原生 provider 有意义的恢复/压缩路径。 */
export const externalEngineProviderIds = [
  "codex-engine",
  "dsh-engine",
  "workbuddy-engine",
  "minimax-engine",
] as const;
export function isExternalEngineProviderId(providerId: string): boolean {
  return (externalEngineProviderIds as readonly string[]).includes(providerId);
}

/** 用户对后续模型执行的完整选择；不表达已经创建的 Active Model。 */
export const modelSelectionSchema = z
  .object({
    providerId: z.string().trim().min(1),
    modelId: z.string().trim().min(1),
    options: z
      .object({
        reasoningLevel: z.string().trim().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ModelSelection = z.infer<typeof modelSelectionSchema>;

/** 公共解析结果。页面可以展示不完整选择，执行入口必须同时检查 selectionIssue。 */
export interface EffectiveModelSelectionResult {
  readonly effectiveSelection: ModelSelection | null;
  readonly selectionIssue?:
    | "selection-missing"
    | "account-connection-unavailable"
    | "provider-not-found"
    | "model-not-found"
    | "reasoning-level-missing"
    | "reasoning-level-not-supported";
}

/** 解析时由调用方显式声明的意图；不声明时「缺档位不补」的规则不变。 */
export interface EffectiveModelSelectionResolveOptions {
  /**
   * 这个模型是系统替用户选的（如内置子智能体的默认模型规则），没有用户档位可沿用：
   * 按「用户主动选模型」的同一规则补该模型的档位。用户已保存的显式选择缺档位时不要传。
   */
  readonly completeMissingReasoningLevel?: boolean;
}

/** 宿主注入给 Agent 的解析能力：把一份 Selection 解析成当前 Registry 下可执行的 Selection。 */
export type EffectiveModelSelectionResolver = (
  selection: ModelSelection,
  options?: EffectiveModelSelectionResolveOptions,
) => EffectiveModelSelectionResult;

export const ZCODE_MODEL_REASONING_SEPARATOR = "$";

/** UI Picker/legacy CLI 的展示值；不是可逆的 ModelSelection 序列化格式。 */
export function formatModelPickerValue(selection: ModelSelection | undefined): string {
  // 只在显示边界把未绑定表示为空；实际执行仍校验完整 ModelSelection。
  if (!selection) return "";
  const base = `${selection.providerId}/${selection.modelId}`;
  const reasoningLevel = selection.options?.reasoningLevel;
  return reasoningLevel ? `${base}${ZCODE_MODEL_REASONING_SEPARATOR}${reasoningLevel}` : base;
}

/** 只解析 Picker/legacy 字符串边界；领域状态与协议必须直接保存 ModelSelection。 */
export function parseModelPickerValue(value: string): ModelSelection {
  const normalized = value.trim();
  const providerSeparatorIndex = normalized.indexOf("/");
  if (providerSeparatorIndex <= 0) {
    throw new Error(`模型选择缺少 Provider: ${normalized}`);
  }
  const providerId = normalized.slice(0, providerSeparatorIndex);
  const rawModelId = normalized.slice(providerSeparatorIndex + 1);
  const reasoningSeparatorIndex = rawModelId.indexOf(ZCODE_MODEL_REASONING_SEPARATOR);
  if (reasoningSeparatorIndex <= 0 || reasoningSeparatorIndex >= rawModelId.length - 1) {
    return modelSelectionSchema.parse({ providerId, modelId: rawModelId });
  }
  return modelSelectionSchema.parse({
    providerId,
    modelId: rawModelId.slice(0, reasoningSeparatorIndex),
    options: { reasoningLevel: rawModelId.slice(reasoningSeparatorIndex + 1) },
  });
}
