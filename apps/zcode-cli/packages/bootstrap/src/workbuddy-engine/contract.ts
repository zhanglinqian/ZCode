import type { CodexEngineOptions } from "../codex-engine/contract.js";

export interface LocalEngineModel {
  id: string;
  name: string;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  supportsImages?: boolean;
  reasoningEfforts: string[];
}

/** WorkBuddy CLI status shared with MiniMax settings; install fields exist only when state is missing. */
export interface LocalEngineStatus {
  state: "missing" | "installed" | "broken";
  version?: string;
  source?: "managed" | "app" | "override";
  appVersion?: string;
  cliVersion?: string;
  path?: string;
  installDirectory?: string;
  dataDir?: string;
  credential?: "configured" | "missing";
  credentialClearable?: boolean;
  defaultModelId?: string;
  models: LocalEngineModel[];
  nodeReady?: boolean;
  candidate?: string;
}

export interface WorkbuddyEngineContract {
  createModel(options: CodexEngineOptions): import("@zcode/contracts").Model;
}
