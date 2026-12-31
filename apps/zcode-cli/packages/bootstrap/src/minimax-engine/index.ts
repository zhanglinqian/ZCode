import { createModelId, createModelProviderId, type Model } from "@zcode/contracts";
import type { CodexEngineOptions } from "../codex-engine/contract.js";
import { approval, streamAcpEngine, type AcpEngineAdapter, type Rpc } from "../codex-engine/index.js";
import { minimaxContextWindow, miniMaxRuntimeOrThrow } from "./discover.js";

export {
  findMcode,
  minimaxDataDir,
  minimaxModelsFromConfig,
  minimaxStatus,
  mcodeNodeSatisfies,
  readMiniMaxModelsSync,
  readMinimaxCredentialInfo,
  resolveMiniMaxRuntimeSync,
} from "./discover.js";
export { minimaxInstall, minimaxInstallInfo } from "./install.js";
export { readMinimaxAccountState } from "./account.js";
export {
  minimaxCancelLogin,
  minimaxLogin,
  minimaxLoginStatus,
  minimaxLogout,
} from "./login.js";
export {
  MINIMAX_API_FORMATS,
  removeMinimaxProvider,
  setMinimaxProvider,
  type MinimaxApiFormat,
  type MinimaxProviderInput,
} from "./credentials.js";
export { parseYamlSubset } from "./yaml.js";
export type { LocalEngineModel, LocalEngineStatus, MiniMaxEngineContract } from "./contract.js";

const adapter: AcpEngineAdapter = {
  label: "MiniMax Code",
  toolName: "MiniMaxTool",
  async resolveCommand(cwd) {
    void cwd;
    const runtime = await miniMaxRuntimeOrThrow();
    const env: NodeJS.ProcessEnv = { ...runtime.env, MCODE_DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1" };
    // 尊重用户显式指定的数据目录；未指定时 mcode 默认读 ~/.minimax，不额外设置。
    const explicit = process.env.MINIMAX_DATA_DIR?.trim() || process.env.MAVIS_DATA_DIR?.trim();
    if (explicit) env.MINIMAX_DATA_DIR = runtime.dataDir;
    return { command: runtime.command, args: [...runtime.args, "acp"], env };
  },
  async configure({ configOptions, modelId, setConfig }) {
    // 用户 config.yaml 可能是 bypassPermissions；焚诀回合固定 Ask，工具调用必须经审批卡片。
    const permission = configOptions.find((option) => option.id === "permissionMode");
    if (permission && permission.currentValue !== "default") await setConfig("permissionMode", "default");
    const model = configOptions.find((option) => option.id === "model");
    if (!model) throw Error("MiniMax Code model selection is unavailable");
    if (!(model.options ?? []).some((option) => option.value === modelId))
      throw Error(`MiniMax Code model unavailable: ${modelId}`);
    if (model.currentValue === modelId) return;
    const updated = await setConfig("model", modelId);
    if (updated.find((option) => option.id === "model")?.currentValue !== modelId)
      throw Error(`MiniMax Code model unavailable: ${modelId}`);
  },
};

export function createMiniMaxEngineModel(options: CodexEngineOptions): Model {
  const model: Model = {
    providerId: createModelProviderId("minimax-engine"),
    modelId: createModelId(options.modelId),
    displayName: "MiniMax Code · " + options.modelId,
    requestCapabilities: { streamingOnly: true },
    properties: {
      requiresMfjsToolSchema: false,
      contextWindow: minimaxContextWindow(options.modelId),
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
          (await approval(options, message as Rpc, signal, "minimax")).decision === "accept",
        adapter,
      );
    },
    async generateText() {
      throw Error("MiniMax Code requires streaming execution");
    },
  };
  return model;
}
