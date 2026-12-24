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

export const MINIMAX_PACKAGE = "@minimax-ai/code";
const MINIMAX_BIN = "cli.js";

/** 官方 engines：Node >=22.19 <23 || >=24 <27。 */
export function mcodeNodeSatisfies(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)/u.exec(version);
  if (!match) return false;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  return (major === 22 && minor >= 19) || (major >= 24 && major <= 26);
}

/** 一键安装的受管前缀：打包版放 Fen Jue Tools，否则数据根 minimax-runtimes。 */
export function minimaxInstallPrefix(env: NodeJS.ProcessEnv = process.env): string {
  const tools = env.ZCODE_FENJUE_TOOLS_ROOT?.trim();
  if (tools) return join(tools, "minimax-code");
  return join(resolveZCodeDataRootDir(env), "minimax-runtimes", "minimax-code");
}

/** 直接使用 npm 包的 JS bin 入口，避开 Windows `.cmd` shim 的执行差异。 */
export function minimaxManagedCliPath(env: NodeJS.ProcessEnv = process.env): string {
  return managedNpmBinPath(minimaxInstallPrefix(env), MINIMAX_PACKAGE, MINIMAX_BIN);
}

export function resolveMcodeNpm(
  node: string,
  env: NodeJS.ProcessEnv = process.env,
): ReturnType<typeof resolveNpmCommand> {
  return resolveNpmCommand(node, env, env.FENJUE_MCODE_NPM);
}

export async function minimaxCandidate(
  env: NodeJS.ProcessEnv = process.env,
  inject?: { candidate?: Promise<{ version?: string }> },
): Promise<{ version?: string }> {
  if (inject?.candidate) return inject.candidate;
  if (env.FENJUE_MCODE_CANDIDATE === "0") return {};
  return managedNpmCandidate(MINIMAX_PACKAGE);
}

/** nodeReady=有满足官方 engines 的 Node 与配套 npm；候选查询失败只留空，不报错。 */
export async function minimaxInstallInfo(
  env: NodeJS.ProcessEnv = process.env,
  inject?: { candidate?: Promise<{ version?: string }> },
): Promise<{ nodeReady: boolean; candidate?: string }> {
  const node = resolveAcpNode({
    override: env.FENJUE_MCODE_NODE,
    satisfies: mcodeNodeSatisfies,
    env,
  });
  const nodeReady =
    !!node &&
    (await managedNpmRuntimeReady(node, env, {
      npmOverride: env.FENJUE_MCODE_NPM,
      satisfies: mcodeNodeSatisfies,
    }));
  let candidate: string | undefined;
  try {
    candidate = (await minimaxCandidate(env, inject)).version;
  } catch {
    // registry 不可达时按钮退化为提示文案，不影响状态本身。
  }
  return { nodeReady, candidate };
}

export async function minimaxInstall(
  version?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const node = resolveAcpNode({
    override: env.FENJUE_MCODE_NODE,
    satisfies: mcodeNodeSatisfies,
    env,
  });
  if (!node || !resolveNpmCommand(node, env, env.FENJUE_MCODE_NPM))
    throw Error("mcode install requires Node >=22.19 <23 || >=24 <27 with npm");
  const target = version ?? (await minimaxCandidate(env)).version;
  if (!target) throw Error("mcode version is unavailable from the configured registry");
  await installManagedNpmPackage({
    packageName: MINIMAX_PACKAGE,
    version: target,
    prefix: minimaxInstallPrefix(env),
    binEntry: MINIMAX_BIN,
    node,
    env,
    npmOverride: env.FENJUE_MCODE_NPM,
  });
}
