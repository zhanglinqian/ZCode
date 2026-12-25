import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { windowsCliInvocation } from "../codex-engine/index.js";
import { resolveMiniMaxRuntimeSync } from "./discover.js";

export const MINIMAX_API_FORMATS = [
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "google-generative-ai",
] as const;
export type MinimaxApiFormat = (typeof MINIMAX_API_FORMATS)[number];

const run = promisify(execFile);
const PROVIDER_KEY_ENV = "FENJUE_MINIMAX_PROVIDER_KEY";

function hasInvalidControl(value: string): boolean {
  return /[\r\n]/u.test(value) || value.includes("\u0000");
}

export interface MinimaxProviderInput {
  name: string;
  baseUrl: string;
  apiFormat: MinimaxApiFormat;
  model: string;
  apiKey: string;
}

function cliEnv(env: NodeJS.ProcessEnv, dataDir: string): NodeJS.ProcessEnv {
  return {
    ...env,
    // `acpChildEnv` 过滤了外部环境变量；管理 CLI 必须显式复用状态发现解析出的数据目录。
    MINIMAX_DATA_DIR: dataDir,
    MCODE_DISABLE_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
  };
}

function normalizeProvider(input: MinimaxProviderInput): MinimaxProviderInput {
  const name = input.name.trim();
  const model = input.model.trim();
  const apiKey = input.apiKey.trim();
  if (!name || hasInvalidControl(name) || name.startsWith("-"))
    throw Error("Invalid provider name");
  if (!model || hasInvalidControl(model) || model.startsWith("-"))
    throw Error("Invalid model id");
  if (!apiKey || hasInvalidControl(apiKey)) throw Error("Invalid API key");
  if (!MINIMAX_API_FORMATS.includes(input.apiFormat)) throw Error("Invalid API format");
  let url: URL;
  try {
    url = new URL(input.baseUrl.trim());
  } catch {
    throw Error("Invalid base URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw Error("Invalid base URL");
  return { name, model, apiKey, apiFormat: input.apiFormat, baseUrl: url.toString() };
}

function validateProviderId(providerId: string): string {
  const value = providerId.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,199}$/u.test(value))
    throw Error("Invalid provider id");
  return value;
}

export async function setMinimaxProvider(
  input: MinimaxProviderInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const provider = normalizeProvider(input);
  const resolved = resolveMiniMaxRuntimeSync(env);
  if (!resolved) throw Error("MiniMax Code is not installed");
  const { runtime } = resolved;
  const childEnv = { ...cliEnv(runtime.env, runtime.dataDir), [PROVIDER_KEY_ENV]: provider.apiKey };
  const launch = windowsCliInvocation(runtime.command, [
    ...runtime.args,
    "provider",
    "add",
    "--name",
    provider.name,
    "--base-url",
    provider.baseUrl,
    "--api-format",
    provider.apiFormat,
    "--model",
    provider.model,
    "--api-key-env",
    PROVIDER_KEY_ENV,
  ]);
  await run(launch.command, launch.args, {
    env: childEnv,
    timeout: 120_000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

export async function removeMinimaxProvider(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const id = validateProviderId(providerId);
  const resolved = resolveMiniMaxRuntimeSync(env);
  if (!resolved) throw Error("MiniMax Code is not installed");
  const { runtime } = resolved;
  const launch = windowsCliInvocation(runtime.command, [
    ...runtime.args,
    "provider",
    "remove",
    id,
    "--yes",
  ]);
  await run(launch.command, launch.args, {
    env: cliEnv(runtime.env, runtime.dataDir),
    timeout: 120_000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}
