import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import {
  acpChildEnv,
  resolveAcpNode,
  runCliVersion,
  scriptCommand,
} from "../codex-engine/index.js";
import {
  minimaxInstallInfo,
  minimaxInstallPrefix,
  minimaxManagedCliPath,
  mcodeNodeSatisfies,
} from "./install.js";
export { mcodeNodeSatisfies, minimaxInstallPrefix, minimaxManagedCliPath } from "./install.js";
import { readMinimaxAccountState, type MinimaxAccountState } from "./account.js";
import type { LocalEngineModel, LocalEngineStatus } from "./contract.js";
import { parseYamlSubset, type YamlValue } from "./yaml.js";

/**
 * MiniMax Code（mcode）发现：复用用户按官方方式安装的 `mcode` 与 `~/.minimax` 数据目录。
 * 不读取 `auth/`，不改 `config.yaml`；模型目录来自 config.yaml 的 provider.models（官方 CLI 没有列模型的命令，
 * 而 ACP session/new 会在用户会话列表里留记录，不能用来做状态刷新）。
 */
export function minimaxDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.MINIMAX_DATA_DIR?.trim() || env.MAVIS_DATA_DIR?.trim() || join(homedir(), ".minimax");
}

function isExecutable(path: string): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    // Windows 没有 POSIX 执行位（普通文件 mode 为 0666），按存在性判断；`.cmd`/`.exe` 由候选名决定。
    return process.platform === "win32" || (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function findMcode(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env.FENJUE_MCODE_BIN?.trim();
  if (override) return isAbsolute(override) && existsSync(override) ? override : undefined;
  // Managed installs point at the package JS entry so Windows does not need a `.cmd` shim.
  const managed = minimaxManagedCliPath(env);
  if (existsSync(managed)) return managed;
  const names = process.platform === "win32" ? ["mcode.cmd", "mcode.exe", "mcode"] : ["mcode"];
  const directories = [
    ...(env.PATH ?? "").split(delimiter),
    join(homedir(), ".local", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
    dirname(process.execPath),
  ];
  for (const directory of directories) {
    if (!directory) continue;
    for (const name of names) {
      const candidate = join(directory, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return undefined;
}

export interface MiniMaxRuntime {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  dataDir: string;
}

export function resolveMiniMaxRuntimeSync(
  env: NodeJS.ProcessEnv = process.env,
): { runtime: MiniMaxRuntime; cliPath: string; source: "managed" | "override" | "path" } | undefined {
  const cliPath = findMcode(env);
  if (!cliPath) return undefined;
  const source = env.FENJUE_MCODE_BIN?.trim()
    ? "override"
    : cliPath === minimaxManagedCliPath(env)
      ? "managed"
      : "path";
  const node = resolveAcpNode({
    override: env.FENJUE_MCODE_NODE,
    satisfies: mcodeNodeSatisfies,
    env,
  });
  const { command, args } = scriptCommand(cliPath, node);
  return {
    runtime: { command, args, dataDir: minimaxDataDir(env), env: acpChildEnv(env) },
    cliPath,
    source,
  };
}

export async function miniMaxRuntimeOrThrow(
  env: NodeJS.ProcessEnv = process.env,
): Promise<MiniMaxRuntime> {
  const resolved = resolveMiniMaxRuntimeSync(env);
  if (!resolved) throw Error("MiniMax Code (mcode) is not installed");
  return resolved.runtime;
}

type ModelEntry = {
  name?: unknown;
  enabled?: unknown;
  limit?: { context?: unknown; output?: unknown };
  modalities?: { input?: unknown };
  variants?: unknown;
  thinking_config?: { mode?: unknown; default_value?: unknown };
};
type ProviderEntry = { models?: Record<string, ModelEntry>; model_order?: unknown };
type MiniMaxConfig = {
  provider?: Record<string, ProviderEntry>;
  custom_provider?: Record<string, ProviderEntry>;
  minimax_api?: { apiKey?: unknown };
  defaultModel?: unknown;
  defaultModelVariant?: unknown;
};

const numberOrUndefined = (value: unknown) =>
  typeof value === "number" && value > 0 ? value : undefined;

/**
 * config.yaml → 模型目录。是否展开 `#variant` 以 `thinking_config.mode` 为准（2026-12-24 用真实
 * config.yaml 与 mcode 0.9.2 的 ACP 实测逐条对照）：只有 `switchable` 的模型（MiniMax-M3）在 ACP
 * 里出现 `#none-thinking` / `#thinking`；`forced_on` 的模型（MiniMax-M4、MiniMax-M3.1-Flash、
 * DeepSeek-Flash）即使配置了 variants，ACP 也只返回裸 `provider/model`。
 * `whitelist` 不用于过滤：ACP 返回的 5 个里含不在 whitelist 的 DeepSeek-Flash，顺序与 model_order 一致。
 */
export function minimaxModelsFromConfig(config: YamlValue): {
  models: LocalEngineModel[];
  defaultModelId?: string;
} {
  const root = (config ?? {}) as MiniMaxConfig;
  const providers = root.provider ?? {};
  const models: LocalEngineModel[] = [];
  const isSwitchable = (entry: ModelEntry | undefined) =>
    entry?.thinking_config?.mode === "switchable";
  const variantNames = (entry: ModelEntry | undefined) =>
    isSwitchable(entry) && entry?.variants && typeof entry.variants === "object"
      ? Object.keys(entry.variants)
      : [];
  const defaultVariant = (entry: ModelEntry | undefined) => {
    const names = variantNames(entry);
    // mcode 的 thinking_config 默认开启思考：有名为 thinking 的变体时与官方 ACP 的 currentModelId 一致。
    return names.includes("thinking") ? "thinking" : names[0];
  };
  for (const [providerId, provider] of Object.entries(providers)) {
    const entries = provider?.models ?? {};
    const order = Array.isArray(provider?.model_order)
      ? provider.model_order.filter((item): item is string => typeof item === "string")
      : Object.keys(entries);
    for (const modelId of order) {
      const entry = entries[modelId];
      if (!entry || typeof entry !== "object") continue;
      const input = Array.isArray(entry.modalities?.input) ? entry.modalities.input : [];
      const common = {
        maxInputTokens: numberOrUndefined(entry.limit?.context),
        maxOutputTokens: numberOrUndefined(entry.limit?.output),
        supportsImages: input.includes("image"),
        reasoningEfforts: [] as string[],
      };
      const base = `${providerId}/${modelId}`;
      const name = typeof entry.name === "string" && entry.name.trim() ? entry.name : modelId;
      const variants = variantNames(entry);
      if (variants.length) {
        for (const variant of variants)
          models.push({ id: `${base}#${variant}`, name: `${name} (${variant})`, ...common });
      } else models.push({ id: base, name, ...common });
    }
  }
  for (const [providerId, provider] of Object.entries(root.custom_provider ?? {})) {
    const entries = provider?.models ?? {};
    const order = Array.isArray(provider?.model_order)
      ? provider.model_order.filter((item): item is string => typeof item === "string")
      : Object.keys(entries);
    for (const modelId of order) {
      const entry = entries[modelId];
      if (!entry || typeof entry !== "object" || entry.enabled === false) continue;
      const input = Array.isArray(entry.modalities?.input) ? entry.modalities.input : [];
      const common = {
        maxInputTokens: numberOrUndefined(entry.limit?.context),
        maxOutputTokens: numberOrUndefined(entry.limit?.output),
        supportsImages: input.includes("image"),
        reasoningEfforts: [] as string[],
      };
      const base = `custom_provider:${providerId}/${modelId}`;
      const name = typeof entry.name === "string" && entry.name.trim() ? entry.name : modelId;
      const variants = variantNames(entry);
      if (variants.length) {
        for (const variant of variants)
          models.push({ id: `${base}#${variant}`, name: `${name} (${variant})`, ...common });
      } else models.push({ id: base, name, ...common });
    }
  }
  let defaultModelId =
    typeof root.defaultModel === "string" && root.defaultModel.trim()
      ? root.defaultModel.trim()
      : undefined;
  if (defaultModelId) {
    const [providerId, modelId] = defaultModelId.split("/");
    const customKey = providerId?.startsWith("custom_provider:")
      ? providerId.slice("custom_provider:".length)
      : undefined;
    const provider = providers[providerId!] ?? (customKey ? root.custom_provider?.[customKey] : undefined);
    const entry = provider?.models?.[modelId!];
    const variant = defaultVariant(entry);
    if (variant) {
      const preferred =
        typeof root.defaultModelVariant === "string" &&
        variantNames(entry).includes(root.defaultModelVariant)
          ? root.defaultModelVariant
          : variant;
      defaultModelId = `${defaultModelId}#${preferred}`;
    }
  }
  return { models, defaultModelId };
}

const modelsCache = new Map<
  string,
  { mtimeMs: number; models: LocalEngineModel[]; defaultModelId?: string }
>();
export function readMiniMaxModelsSync(dataDir = minimaxDataDir()): {
  models: LocalEngineModel[];
  defaultModelId?: string;
} {
  const file = join(dataDir, "config.yaml");
  let text: string;
  let mtimeMs: number;
  try {
    text = readFileSync(file, "utf8");
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return { models: [] };
  }
  const cached = modelsCache.get(file);
  if (cached && cached.mtimeMs === mtimeMs) return cached;
  let parsed: { models: LocalEngineModel[]; defaultModelId?: string };
  try {
    parsed = minimaxModelsFromConfig(parseYamlSubset(text));
  } catch {
    parsed = { models: [] };
  }
  modelsCache.set(file, { mtimeMs, ...parsed });
  return parsed;
}

/** 只读取凭据是否配置与 BYOK provider id；绝不返回 key 或 token。 */
export function readMinimaxCredentialInfo(dataDir = minimaxDataDir()): {
  credential: "configured" | "missing";
  providers: string[];
} {
  let root: MiniMaxConfig;
  try {
    root = (parseYamlSubset(readFileSync(join(dataDir, "config.yaml"), "utf8")) ??
      {}) as MiniMaxConfig;
  } catch {
    return { credential: "missing", providers: [] };
  }
  const custom = root.custom_provider && typeof root.custom_provider === "object"
    ? root.custom_provider
    : {};
  const providers = Object.keys(custom);
  let configured = providers.length > 0;
  const ownKey = root.minimax_api?.apiKey;
  if (!configured && typeof ownKey === "string" && ownKey.trim()) configured = true;
  if (!configured && root.provider && typeof root.provider === "object") {
    for (const value of Object.values(root.provider)) {
      const apiKey = (value as { apiKey?: unknown } | undefined)?.apiKey;
      if (typeof apiKey === "string" && apiKey.trim()) {
        configured = true;
        break;
      }
    }
  }
  return { credential: configured ? "configured" : "missing", providers };
}

export function minimaxContextWindow(modelId: string): number {
  return (
    readMiniMaxModelsSync().models.find((model) => model.id === modelId)?.maxInputTokens ?? 512_000
  );
}

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

const versionCache = new Map<string, { value: string; at: number }>();
/**
 * 一键安装可用性：nodeReady=能否找到满足官方 engines 的 Node 与配套 npm；
 * candidate=registry 最新版本（网络失败时留空，只影响按钮文案，不报错）。
 * install 注入点仅供测试使用，生产走默认探测。实现与并发防护在 install.ts。
 */
export { minimaxCandidate, minimaxInstallInfo } from "./install.js";

export async function minimaxStatus(
  env: NodeJS.ProcessEnv = process.env,
  install?: { candidate?: Promise<{ version?: string }> },
): Promise<
  LocalEngineStatus & { nodeReady?: boolean; candidate?: string; account?: MinimaxAccountState }
> {
  const dataDir = minimaxDataDir(env);
  const { models, defaultModelId } = readMiniMaxModelsSync(dataDir);
  const resolved = resolveMiniMaxRuntimeSync(env);
  const account = await readMinimaxAccountState(dataDir);
  const credentialInfo = readMinimaxCredentialInfo(dataDir);
  const resolvedCliPath = resolved?.cliPath;
  const installDirectory = resolvedCliPath
    ? resolvedCliPath === minimaxManagedCliPath(env)
      ? minimaxInstallPrefix(env)
      : dirname(resolvedCliPath)
    : minimaxInstallPrefix(env);
  const base = {
    dataDir,
    models,
    defaultModelId,
    account,
    credential: credentialInfo.credential,
    providers: credentialInfo.providers,
    installDirectory,
    source: resolved?.source ?? ("managed" as const),
  };
  if (!resolved) return { ...base, state: "missing", ...(await minimaxInstallInfo(env, install)) };
  const { runtime, cliPath } = resolved;
  // 缓存键带 CLI 文件的 mtime：升级或替换后必须重新读版本，不能沿用旧结果。
  const key = `${runtime.args.join(" ")}@${runtime.command}@${mtimeOf(cliPath)}`;
  try {
    const cached = versionCache.get(key);
    const cliVersion =
      cached && Date.now() - cached.at < 60_000
        ? cached.value
        : await runCliVersion(runtime.command, [...runtime.args, "--version"], runtime.env);
    versionCache.set(key, { value: cliVersion, at: Date.now() });
    return { ...base, state: "installed", version: cliVersion, cliVersion, path: cliPath };
  } catch {
    return { ...base, state: "broken", path: cliPath };
  }
}
