import { basename, dirname, join } from "node:path";
import { createProjectId, type ProjectId } from "@zcode/contracts";
import { resolveZCodeCliDir } from "@zcode/shared/node";
import { resolveProjectMemoryRoot } from "@zcode/core";

/** contracts DefaultRuntimeConfig.storage.dir 的缺省字面量；等值时按数据根解析。 */
export const DEFAULT_STORAGE_DIR = "~/.zcode";

/**
 * 默认 CLI 资源与用户配置使用同一个实例根，避免 App 换根后另建 cli 目录。
 * 未设置（正式版）时解析结果与历史路径一致。显式配置的 storage.dir 仍按
 * resolvePath 的 ~/ → 真实家目录语义展开，不受影响。
 */
export function resolveDefaultStorageRoot(): string {
  return dirname(resolveZCodeCliDir());
}

export function getCliStorageRoot(storageRoot: string): string {
  return basename(storageRoot) === "cli" ? storageRoot : join(storageRoot, "cli");
}

/** 子代理输出目录（output.txt、metadata.json）的根；runtime 写入与子代理投影读取共用。 */
export function getSubagentOutputRootDir(cliStorageRoot: string): string {
  return join(cliStorageRoot, "agents");
}

export function getPluginStorageRoot(cliStorageRoot: string): string {
  return join(cliStorageRoot, "plugins");
}

export function getModelIoDir(cliStorageRoot: string, isDevelopment: boolean): string {
  return join(cliStorageRoot, isDevelopment ? "debug" : "rollout");
}

export function getProjectMemoryRoot(
  cliStorageRoot: string,
  workingDirectory: string,
  workspaceIdentity?: string,
): string {
  return resolveProjectMemoryRoot({
    cliStorageRoot,
    workspaceIdentity,
    workspacePath: workingDirectory,
  });
}

export function projectIdFromDirectory(directory: string): ProjectId {
  return createProjectId(
    directory
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "default",
  );
}
