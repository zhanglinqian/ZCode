import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
  acpChildEnv,
  resolveAcpNode,
  runCliVersion,
  scriptCommand,
} from "../codex-engine/index.js";
import {
  workbuddyInstallInfo,
  workbuddyInstallPrefix,
  workbuddyManagedCliPath,
} from "./install.js";
export {
  workbuddyInstallInfo,
  workbuddyInstallPrefix,
  workbuddyManagedCliPath,
} from "./install.js";
import type { LocalEngineModel, LocalEngineStatus } from "./contract.js";
import { readWorkbuddyCredentialInfo } from "./credentials.js";

/**
 * WorkBuddy CLI 发现：复用用户已安装的 WorkBuddy.app 内置 codebuddy 与 `~/.workbuddy` 配置。
 * App 启动 CLI 时注入的三个环境变量必须补齐，否则 CLI 自建 `~/.codebuddy` 看不到自定义模型。
 * 只读 models.json 的展示字段，`apiKey` 解析后立即删除，不进状态、日志、协议。
 */
export const WORKBUDDY_BUNDLE_ID = "com.tencent.workbuddy.mac";
const execFileAsync = promisify(execFile);

export function workbuddyConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.CODEBUDDY_CONFIG_DIR?.trim() ||
    env.WORKBUDDY_CONFIG_DIR?.trim() ||
    join(homedir(), ".workbuddy")
  );
}

function appCandidates(env: NodeJS.ProcessEnv): string[] {
  const explicit = env.FENJUE_WORKBUDDY_APP?.trim();
  // 显式指定 App 时只认这一份：路径错了就报 missing，不悄悄换成自动探测到的另一份。
  if (explicit) return [explicit];
  const candidates = [
    join(homedir(), "Applications", "WorkBuddy.app"),
    "/Applications/WorkBuddy.app",
  ];
  try {
    for (const volume of readdirSync("/Volumes"))
      candidates.push(join("/Volumes", volume, "Applications", "WorkBuddy.app"));
  } catch {
    // 没有外接卷目录就只查固定路径。
  }
  return candidates;
}

async function spotlightApp(): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/mdfind",
      [`kMDItemCFBundleIdentifier == '${WORKBUDDY_BUNDLE_ID}'`],
      { timeout: 5000 },
    );
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.endsWith(".app"));
  } catch {
    return undefined;
  }
}

export function workbuddyCliPath(appPath: string): string {
  return join(appPath, "Contents", "Resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
}

const plistCache = new Map<string, string>();
async function appVersion(appPath: string): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  const cached = plistCache.get(appPath);
  if (cached) return cached;
  try {
    const { stdout } = await execFileAsync(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleShortVersionString", join(appPath, "Contents", "Info.plist")],
      { timeout: 5000 },
    );
    const version = stdout.trim();
    plistCache.set(appPath, version);
    return version;
  } catch {
    return undefined;
  }
}

export interface WorkbuddyRuntime {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  configDir: string;
}

/** 定位 CLI 与运行它所需的 Node；找不到返回 undefined，由状态与回合各自给出文案。 */
export function resolveWorkbuddyRuntimeSync(
  env: NodeJS.ProcessEnv = process.env,
): { runtime: WorkbuddyRuntime; cliPath: string; appPath?: string; source: "app" | "managed" | "override" } | undefined {
  const configDir = workbuddyConfigDir(env);
  const explicitCli = env.FENJUE_WORKBUDDY_CLI?.trim();
  const explicitApp = env.FENJUE_WORKBUDDY_APP?.trim();
  let appPath: string | undefined;
  let cliPath: string | undefined;
  let source: "app" | "managed" | "override" | undefined;
  if (explicitCli) {
    if (isAbsolute(explicitCli)) {
      cliPath = explicitCli;
      source = "override";
    }
  } else if (explicitApp) {
    appPath = appCandidates(env).find((candidate) =>
      existsSync(join(candidate, "Contents", "Info.plist")),
    );
    if (appPath) {
      cliPath = workbuddyCliPath(appPath);
      source = "app";
    }
    if (!cliPath || !existsSync(cliPath)) {
      const managed = workbuddyManagedCliPath(env);
      if (existsSync(managed)) {
        appPath = undefined;
        cliPath = managed;
        source = "managed";
      }
    }
  } else {
    const managed = workbuddyManagedCliPath(env);
    if (existsSync(managed)) {
      cliPath = managed;
      source = "managed";
    } else {
      appPath = appCandidates(env).find((candidate) =>
        existsSync(join(candidate, "Contents", "Info.plist")),
      );
      if (appPath) {
        cliPath = workbuddyCliPath(appPath);
        source = "app";
      }
    }
  }
  if (!cliPath || !existsSync(cliPath) || !source) return undefined;
  const node = resolveAcpNode({ override: env.FENJUE_WORKBUDDY_NODE, env });
  const { command, args } = scriptCommand(cliPath, node);
  return {
    runtime: { command, args, configDir, env: acpChildEnv(env) },
    cliPath,
    appPath,
    source,
  };
}

async function resolveWorkbuddyRuntime(
  env: NodeJS.ProcessEnv,
): Promise<ReturnType<typeof resolveWorkbuddyRuntimeSync>> {
  const direct = resolveWorkbuddyRuntimeSync(env);
  // 显式指定了 CLI 或 App 就不再回落 Spotlight：用户给错路径时应当看到 missing，而不是悄悄用另一份。
  if (direct || env.FENJUE_WORKBUDDY_CLI?.trim() || env.FENJUE_WORKBUDDY_APP?.trim()) return direct;
  // 固定路径都没命中时再问 Spotlight（外接卷上的 App 常常只有这里能查到）。
  const appPath = await spotlightApp();
  if (!appPath) return undefined;
  return resolveWorkbuddyRuntimeSync({ ...env, FENJUE_WORKBUDDY_APP: appPath });
}

const modelsCache = new Map<string, { mtimeMs: number; models: LocalEngineModel[] }>();
export function readWorkbuddyModelsSync(configDir = workbuddyConfigDir()): LocalEngineModel[] {
  const file = join(configDir, "models.json");
  let text: string;
  let mtimeMs: number;
  try {
    text = readFileSync(file, "utf8");
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return [];
  }
  const cached = modelsCache.get(file);
  if (cached && cached.mtimeMs === mtimeMs) return cached.models;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const models: LocalEngineModel[] = [];
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object" || typeof entry.id !== "string") continue;
      // 凭据只在 CLI 自己读取时使用；发现层解析后立即删除，避免随状态对象外泄。
      delete (entry as Record<string, unknown>).apiKey;
      const reasoning = (entry as { reasoning?: { supportedEfforts?: unknown } }).reasoning;
      models.push({
        id: "custom-local:" + entry.id,
        name: typeof entry.name === "string" && entry.name.trim() ? entry.name : entry.id,
        maxInputTokens: typeof entry.maxInputTokens === "number" ? entry.maxInputTokens : undefined,
        maxOutputTokens:
          typeof entry.maxOutputTokens === "number" ? entry.maxOutputTokens : undefined,
        supportsImages: entry.supportsImages === true,
        reasoningEfforts: Array.isArray(reasoning?.supportedEfforts)
          ? reasoning.supportedEfforts.filter((item): item is string => typeof item === "string")
          : [],
      });
    }
  }
  modelsCache.set(file, { mtimeMs, models });
  return models;
}

export function workbuddyContextWindow(modelId: string): number {
  return readWorkbuddyModelsSync().find((model) => model.id === modelId)?.maxInputTokens ?? 200_000;
}

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

const versionCache = new Map<string, { value: string; at: number }>();
async function cachedVersion(runtime: WorkbuddyRuntime, cliPath: string): Promise<string> {
  // 缓存键带 CLI 文件的 mtime：升级或替换后必须重新读版本，不能沿用旧结果。
  const key = `${runtime.args.join(" ")}@${runtime.command}@${mtimeOf(cliPath)}`;
  const cached = versionCache.get(key);
  if (cached && Date.now() - cached.at < 60_000) return cached.value;
  // 精简版 codebuddy 不带参数会以非零退出；漏掉 --version 会把 installed 误报成 broken。
  const value = await runCliVersion(runtime.command, [...runtime.args, "--version"], runtime.env);
  versionCache.set(key, { value, at: Date.now() });
  return value;
}

export async function workbuddyStatus(
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalEngineStatus> {
  const configDir = workbuddyConfigDir(env);
  const models = readWorkbuddyModelsSync(configDir);
  const resolved = await resolveWorkbuddyRuntime(env);
  const installDirectory = resolved
    ? resolved.cliPath === workbuddyManagedCliPath(env)
      ? workbuddyInstallPrefix(env)
      : resolved.appPath ?? dirname(resolved.cliPath)
    : workbuddyInstallPrefix(env);
  const base = {
    dataDir: configDir,
    models,
    defaultModelId: models[0]?.id,
    installDirectory,
    source: resolved?.source ?? ("managed" as const),
    ...(await readWorkbuddyCredentialInfo(configDir, env)),
  };
  if (!resolved) return { ...base, state: "missing", ...(await workbuddyInstallInfo(env)) };
  const { runtime, appPath, cliPath } = resolved;
  const extra = {
    path: cliPath,
    ...(appPath ? { appVersion: await appVersion(appPath) } : {}),
  };
  try {
    const cliVersion = await cachedVersion(runtime, cliPath);
    return {
      ...base,
      ...extra,
      state: "installed",
      version: cliVersion,
      cliVersion,
    };
  } catch {
    return { ...base, ...extra, state: "broken" };
  }
}

export async function workbuddyRuntimeOrThrow(
  env: NodeJS.ProcessEnv = process.env,
): Promise<WorkbuddyRuntime> {
  const resolved = await resolveWorkbuddyRuntime(env);
  if (!resolved) throw Error("WorkBuddy CLI is not installed");
  return resolved.runtime;
}

/** 只读 models.json 的文本，供测试断言凭据不出现在发现结果里。 */
export async function readWorkbuddyModelsFile(configDir = workbuddyConfigDir()): Promise<string> {
  return readFile(join(configDir, "models.json"), "utf8");
}
