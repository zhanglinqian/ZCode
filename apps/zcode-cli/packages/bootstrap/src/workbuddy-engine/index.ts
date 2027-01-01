import { createModelId, createModelProviderId, type Model } from "@zcode/contracts";
import type { CodexEngineOptions } from "../codex-engine/contract.js";
import { approval, streamAcpEngine, type AcpEngineAdapter, type Rpc } from "../codex-engine/index.js";
import { workbuddyContextWindow, workbuddyRuntimeOrThrow } from "./discover.js";

export {
  readWorkbuddyModelsFile,
  readWorkbuddyModelsSync,
  resolveWorkbuddyRuntimeSync,
  workbuddyConfigDir,
  workbuddyStatus,
} from "./discover.js";
export type { LocalEngineModel, LocalEngineStatus, WorkbuddyEngineContract } from "./contract.js";
export { workbuddyInstall } from "./install.js";
export {
  clearWorkbuddyCredential,
  readWorkbuddyCredentialInfo,
  readWorkbuddyCredentialState,
  setWorkbuddyCredential,
  type WorkbuddyCredentialInfo,
  type WorkbuddyCredentialKind,
} from "./credentials.js";

const adapter: AcpEngineAdapter = {
  label: "WorkBuddy CLI",
  toolName: "WorkbuddyTool",
  async resolveCommand(cwd) {
    void cwd;
    const runtime = await workbuddyRuntimeOrThrow();
    return {
      command: runtime.command,
      args: [...runtime.args, "--acp", "--permission-mode", "default"],
      // 与 WorkBuddy.app 启动内置 CLI 时的注入一致；关闭自动记忆/定时任务，焚诀 SessionStore 是唯一历史源。
      env: {
        ...runtime.env,
        CODEBUDDY_FORCE_HEADLESS_BUNDLE: "1",
        CODEBUDDY_CONFIG_DIR: runtime.configDir,
        WORKBUDDY_CONFIG_DIR: runtime.configDir,
        CODEBUDDY_DISABLE_CRON: "1",
        CODEBUDDY_DISABLE_AUTO_MEMORY: "1",
        CODEBUDDY_DISABLE_SYSTEM_REMINDER_MD: "1",
      },
    };
  },
  async configure({ configOptions, modelId, setConfig }) {
    const model = configOptions.find((option) => option.id === "model");
    if (!model) throw Error("WorkBuddy CLI model selection is unavailable");
    if (model.currentValue !== modelId) {
      if (!(model.options ?? []).some((option) => option.value === modelId))
        throw Error(`WorkBuddy CLI model unavailable: ${modelId}`);
      const updated = await setConfig("model", modelId);
      if (updated.find((option) => option.id === "model")?.currentValue !== modelId)
        throw Error(`WorkBuddy CLI model unavailable: ${modelId}`);
    }
    // 权限固定 Always Ask：工具调用必须经焚诀审批卡片，不沿用用户设置里的自动放行。
    const mode = configOptions.find((option) => option.id === "mode");
    if (mode && mode.currentValue !== "default") await setConfig("mode", "default");
  },
};

export function createWorkbuddyEngineModel(options: CodexEngineOptions): Model {
  const model: Model = {
    providerId: createModelProviderId("workbuddy-engine"),
    modelId: createModelId(options.modelId),
    displayName: "WorkBuddy CLI · " + options.modelId,
    requestCapabilities: { streamingOnly: true },
    properties: {
      requiresMfjsToolSchema: false,
      contextWindow: workbuddyContextWindow(options.modelId),
      inputFormat: { supportsText: true, supportsImage: false, supportsAudio: false, supportsVideo: false, supportsPdf: false },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
    },
    optionSpecs: { reasoningLevel: { values: ["default"], map: "{}" }, maxOutputTokens: { max: 32768, map: "{}" } },
    options: {},
    bind() { return model; },
    streamText(request) {
      return streamAcpEngine(
        options,
        request,
        async (message, signal) =>
          (await approval(options, message as Rpc, signal, "workbuddy")).decision === "accept",
        adapter,
      );
    },
    async generateText() {
      throw Error("WorkBuddy CLI requires streaming execution");
    },
  };
  return model;
}
