import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserWindow } from "electron";
import { shell } from "electron";
import {
  isExecutableFilePath,
  type ConfirmExecutableFileOpen,
} from "@desktop/main/file-open-apps/index.js";

type DesktopIpcLogger = {
  info?: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
};

export async function openFileUrlInDefaultApp(
  url: string,
  logger: DesktopIpcLogger,
  confirmExecutableOpen: ConfirmExecutableFileOpen,
): Promise<void> {
  try {
    const filePath = fileURLToPath(url);
    await openPathInDefaultApp(filePath, logger, confirmExecutableOpen);
  } catch (error) {
    logger.warn("[open-external] file URL 打开失败", {
      url,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function openPathInDefaultApp(
  rawPath: string,
  logger: DesktopIpcLogger,
  confirmExecutableOpen: ConfirmExecutableFileOpen,
): Promise<{ success: boolean; error?: string; cancelled?: boolean }> {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) {
    const error = "empty path";
    logger.warn("[open-external] 本地文件打开失败", { path: rawPath, error });
    return { success: false, error };
  }

  const normalized = normalize(trimmed);
  let target = normalized;
  try {
    target = await realpath(normalized);
  } catch {
    // 路径不存在或无法解析时仍尝试用规范化后的原路径，让系统返回更具体的错误。
  }

  // 系统默认打开会直接执行 .terminal/.command/.bat 等文件；先让用户确认。取消不是失败。
  if ((await isExecutableFilePath(target)) && !(await confirmExecutableOpen(target))) {
    logger.info?.("[open-external] 用户取消打开可执行类文件", { path: target });
    return { success: true, cancelled: true };
  }

  try {
    const error = await shell.openPath(target);
    if (error) {
      logger.warn("[open-external] 本地文件打开失败", { path: target, error });
      return { success: false, error };
    }
    logger.info?.("[open-external] 本地文件打开成功", { path: target });
    return { success: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn("[open-external] 本地文件打开失败", { path: target, error: message });
    return { success: false, error: message };
  }
}

export async function openPathInFileManager(
  rawPath: string,
  logger: DesktopIpcLogger,
): Promise<{ success: boolean; error?: string }> {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) {
    return { success: false, error: "empty path" };
  }
  const normalized = normalize(trimmed);
  let target = normalized;
  try {
    target = await realpath(normalized);
  } catch {
    // 路径不存在或无法解析时仍尝试用规范化后的原路径打开，便于定位权限等问题。
  }

  if (process.platform === "darwin") {
    return openDarwinPathInFileManager(target, logger);
  }

  const error = await shell.openPath(target);
  if (error) {
    logger.warn("[open-in-file-manager] shell.openPath 失败", {
      path: target,
      error,
    });
    return { success: false, error };
  }
  return { success: true };
}

/**
 * 在系统文件管理器中显示一个文件：打开所在目录并定位到它，不用任何应用打开文件。
 *
 * 修复原因：会话导出的成功 toast 原先调用 openPathInFileManager，而那个方法只对**目录**是
 * 「打开文件管理器」——对文件路径，它在 macOS 上执行 `open <文件>`、在 Windows/Linux 上走
 * shell.openPath，都是「用默认程序打开」。结果是点「在文件管理器中显示」直接打开了导出的 .md。
 * 该方法另有调用点依赖「打开文件」的语义（技能条目、未配置编辑器时的「前往配置」兜底），
 * 所以不改它，另加这条只做「显示」的路径。shell.showItemInFolder 是仓库里日志导出
 * （exportLogs.ts）与「在 Finder/资源管理器中显示」（openInEditor.ts）的既有做法。
 *
 * success: true 只表示请求已发出。shell.showItemInFolder 没有返回值，三端失败时都不向调用方
 * 报错（Electron 44.7.0：macOS 的 selectFile 失败只打 LOG(WARNING)，Windows 的 COM 初始化失败
 * 直接返回，Linux 是异步 D-Bus 调用），所以这里无法得知系统文件管理器是否真的打开。
 * success: false 只用于路径为空、文件不存在或不是普通文件。
 */
export async function showItemInFileManager(
  rawPath: string,
): Promise<{ success: boolean; error?: string }> {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed) {
    return { success: false, error: "empty path" };
  }
  let target = normalize(trimmed);
  try {
    target = await realpath(target);
  } catch {
    // 解析失败时沿用规范化后的原路径，由下面的 stat 给出准确原因。
  }
  try {
    const fileStat = await stat(target);
    if (!fileStat.isFile()) {
      return { success: false, error: "not a file" };
    }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
  shell.showItemInFolder(target);
  return { success: true };
}

export async function captureWindowScreenshot(senderWindow: BrowserWindow | null) {
  if (!senderWindow || senderWindow.isDestroyed()) {
    return null;
  }

  // 报错横幅里的反馈需要带上用户看到的现场。
  // 这里在 main 进程截当前窗口，避免 renderer 走屏幕录制权限或只能截到局部 DOM。
  const image = await senderWindow.webContents.capturePage();
  const buffer = image.toPNG();
  return {
    dataBase64: buffer.toString("base64"),
    filename: `zcode-error-${new Date().toISOString().replace(/[:.]/g, "-")}.png`,
    contentType: "image/png",
    size: buffer.byteLength,
  };
}

async function openDarwinPathInFileManager(target: string, logger: DesktopIpcLogger) {
  const runOpen = (args: string[]) =>
    new Promise<void>((resolve, reject) => {
      execFile("open", args, (error) => (error ? reject(error) : resolve()));
    });

  try {
    await runOpen([target]);
    return { success: true };
  } catch (firstError) {
    try {
      await runOpen(["-a", "Finder", target]);
      return { success: true };
    } catch (finderError) {
      const shellMessage = await shell.openPath(target);
      if (!shellMessage) {
        return { success: true };
      }
      logger.warn("[open-in-file-manager] macOS 打开目录均失败", {
        path: target,
        shellMessage,
        firstError: firstError instanceof Error ? firstError.message : String(firstError),
        finderError: finderError instanceof Error ? finderError.message : String(finderError),
      });
      return { success: false, error: shellMessage };
    }
  }
}
