import { compareSemverVersions } from "@zcode/shared";
import type { CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { latestSource, readSource } from "./codex-engine/engine-source.js";
import { readCodexVersion } from "./codex-engine/runtime-info.js";
import { desktopDsh } from "./codex-engine/dsh-manager.js";
import { workbuddyStatus } from "./workbuddy-engine/index.js";
import { workbuddyInstallInfo } from "./workbuddy-engine/install.js";
import { minimaxStatus, minimaxInstallInfo } from "./minimax-engine/index.js";

/**
 * 执行引擎官方版本检查（只读）：
 * - 只查询设置里下载源解析到的 npm registry `/<pkg>/latest`，不下载归档、不改 selection；
 * - 是否更新由用户决定，更新仍走各引擎既有受管安装命令。
 * 规格：documents/方案设计/焚诀执行引擎版本检查与用户确认更新方案.md。
 */
export type EngineUpdateEngine = "codex" | "dsh" | "workbuddy" | "minimax";
export type EngineUpdateStatus = "update" | "current" | "ahead";
export type EngineUpdateNote = "snapshot" | "unmanaged" | "node";

class RegistryCheckError extends Error {}
class RuntimeCheckError extends Error {}

type CodexCheck = Awaited<ReturnType<typeof readCodexVersion>>;
type DshStatus = Awaited<ReturnType<ReturnType<typeof desktopDsh>["status"]>>;
type WorkbuddyStatus = Awaited<ReturnType<typeof workbuddyStatus>>;
type MinimaxStatus = Awaited<ReturnType<typeof minimaxStatus>>;

export interface EngineUpdateDeps {
  readLatestVersion(packageName: string): Promise<{ version: string; mirrorOnly: boolean }>;
  readCodexVersion(check: boolean): Promise<CodexCheck>;
  readDshStatus(): Promise<DshStatus>;
  workbuddyStatus(): Promise<WorkbuddyStatus>;
  workbuddyNodeReady(version: string): Promise<boolean>;
  minimaxStatus(): Promise<MinimaxStatus>;
  minimaxNodeReady(version: string): Promise<boolean>;
}

async function defaultReadLatestVersion(
  packageName: string,
): Promise<{ version: string; mirrorOnly: boolean }> {
  const { value, mirrorOnly } = await latestSource(await readSource(), packageName);
  const version =
    value && typeof value === "object" && "version" in value ? value.version : undefined;
  if (typeof version !== "string" || compareSemverVersions(version, version) === null)
    throw new RegistryCheckError("Invalid latest version");
  return { version, mirrorOnly };
}

const defaults: EngineUpdateDeps = {
  readLatestVersion: defaultReadLatestVersion,
  readCodexVersion,
  readDshStatus: () => desktopDsh().status(),
  workbuddyStatus: () => workbuddyStatus(),
  workbuddyNodeReady: async (version) =>
    (
      await workbuddyInstallInfo(process.env, {
        candidate: Promise.resolve({ version }),
      })
    ).nodeReady,
  minimaxStatus: () => minimaxStatus(),
  minimaxNodeReady: async (version) =>
    (
      await minimaxInstallInfo(process.env, {
        candidate: Promise.resolve({ version }),
      })
    ).nodeReady,
};

function compareVersions(current: string, latest: string): EngineUpdateStatus {
  if (compareSemverVersions(current, current) === null)
    throw new RuntimeCheckError("Invalid current version");
  if (compareSemverVersions(latest, latest) === null)
    throw new RegistryCheckError("Invalid latest version");
  const order = compareSemverVersions(current, latest);
  if (order === null) throw new RuntimeCheckError("Uncomparable version");
  return order < 0 ? "update" : order === 0 ? "current" : "ahead";
}

function updateResult(input: {
  engine: EngineUpdateEngine;
  current: string;
  latest: string;
  status: EngineUpdateStatus;
  checkedAt: number;
  mirrorOnly?: boolean;
  updatable: boolean;
  note?: EngineUpdateNote;
}): CodexManagementResult {
  return {
    kind: "engineUpdate",
    engine: input.engine,
    current: input.current,
    latest: input.latest,
    status: input.status,
    checkedAt: input.checkedAt,
    ...(input.mirrorOnly ? { mirrorOnly: true } : {}),
    updatable: input.updatable,
    ...(input.note ? { note: input.note } : {}),
  };
}

export async function checkEngineUpdate(
  engine: EngineUpdateEngine,
  overrides: Partial<EngineUpdateDeps> = {},
): Promise<CodexManagementResult> {
  const deps = { ...defaults, ...overrides };
  try {
    if (engine === "codex") {
      // Codex 既有检查已核对官方稳定版与镜像回落；这里只映射为统一结果形状。
      const version = await deps.readCodexVersion(true);
      if (version.kind !== "version") return version;
      if (!version.release) return { kind: "error", reason: "registry" };
      return updateResult({
        engine,
        current: version.version,
        latest: version.release.version,
        status: version.release.status,
        checkedAt: version.release.checkedAt,
        updatable: version.release.status === "update" && version.generation !== undefined,
      });
    }
    if (engine === "dsh") {
      const status = await deps.readDshStatus();
      const current = status.state === "installed" ? status.version : undefined;
      if (!current) throw new RuntimeCheckError("DSH is not installed");
      const checkedAt = Date.now();
      const latest = await deps.readLatestVersion("@deepseek-ai/dsh");
      const state = compareVersions(current, latest.version);
      // 受管 DSH 只能安装当前焚诀携带的审核快照版本；官方更新版本不能绕过快照校验直接安装。
      return updateResult({
        engine,
        current,
        latest: latest.version,
        status: state,
        checkedAt,
        mirrorOnly: latest.mirrorOnly,
        updatable: false,
        ...(state === "update" ? { note: "snapshot" as const } : {}),
      });
    }
    if (engine === "workbuddy") {
      const status = await deps.workbuddyStatus();
      const current =
        status.state === "installed" ? (status.cliVersion ?? status.version) : undefined;
      if (!current) throw new RuntimeCheckError("WorkBuddy CLI is not installed");
      const checkedAt = Date.now();
      const latest = await deps.readLatestVersion("@tencent-ai/codebuddy-code");
      const state = compareVersions(current, latest.version);
      let updatable = false;
      let note: EngineUpdateNote | undefined;
      if (state === "update") {
        if (status.source !== "managed") note = "unmanaged";
        else if (await deps.workbuddyNodeReady(latest.version)) updatable = true;
        else note = "node";
      }
      return updateResult({
        engine,
        current,
        latest: latest.version,
        status: state,
        checkedAt,
        mirrorOnly: latest.mirrorOnly,
        updatable,
        note,
      });
    }
    const status = await deps.minimaxStatus();
    const current = status.state === "installed" ? (status.cliVersion ?? status.version) : undefined;
    if (!current) throw new RuntimeCheckError("MiniMax Code is not installed");
    const checkedAt = Date.now();
    const latest = await deps.readLatestVersion("@minimax-ai/code");
    const state = compareVersions(current, latest.version);
    let updatable = false;
    let note: EngineUpdateNote | undefined;
    if (state === "update") {
      if (status.source !== "managed") note = "unmanaged";
      else if (await deps.minimaxNodeReady(latest.version)) updatable = true;
      else note = "node";
    }
    return updateResult({
      engine: "minimax",
      current,
      latest: latest.version,
      status: state,
      checkedAt,
      mirrorOnly: latest.mirrorOnly,
      updatable,
      note,
    });
  } catch (error) {
    if (error instanceof RuntimeCheckError) return { kind: "error", reason: "runtime" };
    return { kind: "error", reason: "registry" };
  }
}
