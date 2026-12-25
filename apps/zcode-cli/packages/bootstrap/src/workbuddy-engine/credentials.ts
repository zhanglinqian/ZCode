import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@zcode/shared/node";

export type WorkbuddyCredentialKind = "apiKey" | "authToken";

const ENV_KEYS: Record<WorkbuddyCredentialKind, string> = {
  apiKey: "CODEBUDDY_API_KEY",
  authToken: "CODEBUDDY_AUTH_TOKEN",
};

type SettingsRecord = Record<string, unknown>;

function settingsPath(configDir: string): string {
  return join(configDir, "settings.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readSettings(configDir: string, strict: boolean): Promise<SettingsRecord> {
  try {
    const text = await readFile(settingsPath(configDir), "utf8");
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) throw Error("Invalid settings");
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    if (strict) throw error;
    return {};
  }
}

function getEnv(settings: SettingsRecord): Record<string, unknown> | undefined {
  return isRecord(settings.env) ? settings.env : undefined;
}

export interface WorkbuddyCredentialInfo {
  credential: "configured" | "missing";
  credentialClearable: boolean;
}

/** 只报告凭据状态和是否有可清除的 env 项；不返回凭据值。 */
export function readWorkbuddyCredentialInfoFromSettings(
  settings: SettingsRecord,
  environment: NodeJS.ProcessEnv = process.env,
): WorkbuddyCredentialInfo {
  const settingsEnv = getEnv(settings);
  const persisted = Object.values(ENV_KEYS).some(
    (key) => settingsEnv !== undefined && Object.hasOwn(settingsEnv, key),
  );
  const configured = Object.values(ENV_KEYS).some((key) => {
    const stored = settingsEnv?.[key];
    return (
      (typeof stored === "string" && stored.trim().length > 0) ||
      !!environment[key]?.trim()
    );
  });
  const helper = settings.apiKeyHelper;
  return {
    credential: configured || (typeof helper === "string" && !!helper.trim()) ? "configured" : "missing",
    credentialClearable: persisted,
  };
}

export function readWorkbuddyCredentialStateFromSettings(
  settings: SettingsRecord,
  environment: NodeJS.ProcessEnv = process.env,
): "configured" | "missing" {
  return readWorkbuddyCredentialInfoFromSettings(settings, environment).credential;
}

export async function readWorkbuddyCredentialInfo(
  configDir: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<WorkbuddyCredentialInfo> {
  return readWorkbuddyCredentialInfoFromSettings(await readSettings(configDir, false), environment);
}

export async function readWorkbuddyCredentialState(
  configDir: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<"configured" | "missing"> {
  return (await readWorkbuddyCredentialInfo(configDir, environment)).credential;
}

function normalizeCredential(value: string): string {
  const normalized = value.trim();
  if (!normalized || /[\r\n]/u.test(normalized) || normalized.includes("\u0000"))
    throw Error("Invalid CodeBuddy credential");
  return normalized;
}

export async function setWorkbuddyCredential(
  kind: WorkbuddyCredentialKind,
  credential: string,
  configDir: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<"configured" | "missing"> {
  const value = normalizeCredential(credential);
  const path = settingsPath(configDir);
  await withFileLock(path, async () => {
    const settings = await readSettings(configDir, true);
    if (settings.env !== undefined && !isRecord(settings.env))
      throw Error("Invalid WorkBuddy settings env");
    const env = { ...getEnv(settings), [ENV_KEYS[kind]]: value };
    await atomicWritePrivateTextFile(path, JSON.stringify({ ...settings, env }, null, 2) + "\n");
  });
  return readWorkbuddyCredentialStateFromSettings(await readSettings(configDir, true), environment);
}

export async function clearWorkbuddyCredential(
  configDir: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<"configured" | "missing"> {
  const path = settingsPath(configDir);
  await withFileLock(path, async () => {
    let settings: SettingsRecord;
    try {
      settings = await readSettings(configDir, true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (!isRecord(settings.env)) return;
    const env = { ...settings.env };
    let changed = false;
    for (const key of Object.values(ENV_KEYS)) {
      if (key in env) {
        delete env[key];
        changed = true;
      }
    }
    if (!changed) return;
    if (Object.keys(env).length === 0) delete settings.env;
    else settings.env = env;
    await atomicWritePrivateTextFile(path, JSON.stringify(settings, null, 2) + "\n");
  });
  return readWorkbuddyCredentialStateFromSettings(await readSettings(configDir, false), environment);
}
