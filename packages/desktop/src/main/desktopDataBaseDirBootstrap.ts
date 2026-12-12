import { existsSync, readFileSync } from "node:fs";
import { setDataBaseDir } from "@zcode/services/node";
import {
  resolveDesktopBootstrapSettingsFile,
  resolveDesktopInstanceDataBaseDir,
  ZCODE_DESKTOP_BOOTSTRAP_SETTINGS_FILE_ENV,
  ZCODE_DESKTOP_INSTANCE_DATA_BASE_DIR_ENV,
} from "@zcode/shared/node";
import { ZCODE_CREDENTIALS_FILE_ENV } from "@zcode/shared/credential-security";

export function extractBootstrapDataBaseDir(rawValue: unknown): string | null {
  if (!rawValue || typeof rawValue !== "object") {
    return null;
  }

  const dataBaseDir = (rawValue as { dataBaseDir?: unknown }).dataBaseDir;
  if (typeof dataBaseDir !== "string") {
    return null;
  }

  const trimmed = dataBaseDir.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readBootstrapDataBaseDirFromDisk(
  settingsFile: string = resolveDesktopBootstrapSettingsFile(),
): string | null {
  if (!existsSync(settingsFile)) {
    return null;
  }

  try {
    const raw = readFileSync(settingsFile, "utf-8");
    return extractBootstrapDataBaseDir(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function applyEarlyDataBaseDirBootstrap(): string | null {
  // Bug 原因（评审 CR-01）：ZCODE_CREDENTIALS_FILE 是 Source Server Core 的进程装配，凭据路径解析
  // 会优先采用它。Desktop 从设置了该变量的 shell / launchctl 环境启动时，Main cipher、Host 凭据服务
  // 与 Agent 会整体改用外部指定的凭据库（例如 Server 自有库）。Desktop 不是该变量的合法来源，
  // 在任何凭据读写方创建、Host fork 之前删除一次，Main、Host 与 Agent 都只用 Desktop 数据根。
  delete process.env[ZCODE_CREDENTIALS_FILE_ENV];
  // 当前进程重新固定启动位置，避免继承其他 Desktop 实例的选择指针。
  delete process.env[ZCODE_DESKTOP_BOOTSTRAP_SETTINGS_FILE_ENV];
  const bootstrapSettingsFile = resolveDesktopBootstrapSettingsFile();
  process.env[ZCODE_DESKTOP_BOOTSTRAP_SETTINGS_FILE_ENV] = bootstrapSettingsFile;
  // 设置选中的 App 根会在启动 Host 时覆盖 ZCODE_DATA_BASE_DIR，CLI 必须继续使用启动根。
  process.env[ZCODE_DESKTOP_INSTANCE_DATA_BASE_DIR_ENV] = resolveDesktopInstanceDataBaseDir();
  const dataBaseDir = readBootstrapDataBaseDirFromDisk(bootstrapSettingsFile);
  if (dataBaseDir) {
    // 启动早期就把 dataBaseDir 注入进来，避免 logger / crashReporter 先按默认 HOME 建目录，
    // 导致后续再切换到自定义目录时，日志和 crash dump 落在两套路径里。
    setDataBaseDir(dataBaseDir);
  }
  return dataBaseDir;
}
