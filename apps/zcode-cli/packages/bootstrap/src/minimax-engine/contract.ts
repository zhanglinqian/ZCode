import type { CodexEngineOptions } from "../codex-engine/contract.js";
import type { MinimaxAccountState } from "./account.js";

/** MiniMax CLI status; installation candidate fields are populated only while the CLI is missing. */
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
  version?: string;
  source?: "managed" | "override" | "path";
  appVersion?: string;
  cliVersion?: string;
  path?: string;
  installDirectory?: string;
  dataDir?: string;
  credential?: "configured" | "missing";
  providers?: string[];
  defaultModelId?: string;
  models: LocalEngineModel[];
  nodeReady?: boolean;
  candidate?: string;
  account?: MinimaxAccountState;
}

export interface MiniMaxEngineContract {
  createModel(options: CodexEngineOptions): import("@zcode/contracts").Model;
}
