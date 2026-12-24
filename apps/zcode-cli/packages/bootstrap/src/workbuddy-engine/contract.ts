import type { CodexEngineOptions } from "../codex-engine/contract.js";

/** 复用本机 CLI 的外部引擎状态：与 shared `localEngineStatus` 同形，只读发现，不下载、不安装。 */
export interface LocalEngineModel {
  id: string;
  name: string;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  supportsImages?: boolean;
  reasoningEfforts: string[];
}
export interface LocalEngineStatus {
  state: "missing" | "installed" | "broken";
  appVersion?: string;
  cliVersion?: string;
  path?: string;
  dataDir?: string;
  defaultModelId?: string;
  models: LocalEngineModel[];
}

export interface WorkbuddyEngineContract {
  createModel(options: CodexEngineOptions): import("@zcode/contracts").Model;
}
