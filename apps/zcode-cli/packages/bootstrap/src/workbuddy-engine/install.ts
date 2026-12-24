import { homedir } from "node:os";
import { join } from "node:path";
import { resolveZCodeDataRootDir } from "@zcode/shared/node";
import {
  installManagedNpmPackage,
  managedNpmBinPath,
  managedNpmCandidate,
  managedNpmRuntimeReady,
  resolveAcpNode,
  resolveNpmCommand,
} from "../codex-engine/index.js";

export const WORKBUDDY_PACKAGE = "@tencent-ai/codebuddy-code";
const WORKBUDDY_BIN = "bin/codebuddy";

/** 安装到焚诀自有前缀：打包版放 Fen Jue Tools，否则放产品数据根。 */
export function workbuddyInstallPrefix(env: NodeJS.ProcessEnv = process.env): string {
  const tools = env.ZCODE_FENJUE_TOOLS_ROOT?.trim();
  if (tools) return join(tools, "workbuddy-cli");
  return join(resolveZCodeDataRootDir(env), "workbuddy-runtimes", "workbuddy-cli");
}

/** 直接返回包内 JS bin，避免 Windows `.cmd` shim 的执行差异。 */
export function workbuddyManagedCliPath(env: NodeJS.ProcessEnv = process.env): string {
  return managedNpmBinPath(workbuddyInstallPrefix(env), WORKBUDDY_PACKAGE, WORKBUDDY_BIN);
}

export async function workbuddyCandidate(
  env: NodeJS.ProcessEnv = process.env,
  inject?: { candidate?: Promise<{ version?: string }> },
): Promise<{ version?: string }> {
  if (inject?.candidate) return inject.candidate;
  if (env.FENJUE_WORKBUDDY_CANDIDATE === "0") return {};
  return managedNpmCandidate(WORKBUDDY_PACKAGE);
}

/** nodeReady=能定位 Node 与同一安装内 npm；registry 不可达只影响 candidate。 */
export async function workbuddyInstallInfo(
  env: NodeJS.ProcessEnv = process.env,
  inject?: { candidate?: Promise<{ version?: string }> },
): Promise<{ nodeReady: boolean; candidate?: string }> {
  const node = resolveAcpNode({ override: env.FENJUE_WORKBUDDY_NODE, env });
  const nodeReady =
    !!node && (await managedNpmRuntimeReady(node, env, { npmOverride: env.FENJUE_WORKBUDDY_NPM }));
  let candidate: string | undefined;
  try {
    candidate = (await workbuddyCandidate(env, inject)).version;
  } catch {
    // registry 不可达时仍返回 missing 状态，UI 可提示下载源或网络问题。
  }
  return { nodeReady, candidate };
}

export async function workbuddyInstall(
  version?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const node = resolveAcpNode({ override: env.FENJUE_WORKBUDDY_NODE, env });
  if (!node || !resolveNpmCommand(node, env, env.FENJUE_WORKBUDDY_NPM))
    throw Error("WorkBuddy CLI install requires Node.js with npm");
  const target = version ?? (await workbuddyCandidate(env)).version;
  if (!target) throw Error("WorkBuddy CLI version is unavailable from the configured registry");
  const configDir =
    env.CODEBUDDY_CONFIG_DIR?.trim() ||
    env.WORKBUDDY_CONFIG_DIR?.trim() ||
    join(homedir(), ".workbuddy");
  await installManagedNpmPackage({
    packageName: WORKBUDDY_PACKAGE,
    version: target,
    prefix: workbuddyInstallPrefix(env),
    binEntry: WORKBUDDY_BIN,
    node,
    npmOverride: env.FENJUE_WORKBUDDY_NPM,
    env: {
      ...env,
      CODEBUDDY_FORCE_HEADLESS_BUNDLE: "1",
      CODEBUDDY_CONFIG_DIR: configDir,
      WORKBUDDY_CONFIG_DIR: configDir,
    },
  });
}
