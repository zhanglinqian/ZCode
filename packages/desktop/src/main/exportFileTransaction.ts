import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain } from "electron";
import type {
  ExportFileAbortResult,
  ExportFileBeginResult,
  ExportFileChunkResult,
  ExportFileCommitResult,
} from "@zcode/shared";
import { PlatformChannels } from "@zcode/shared";

/**
 * 会话导出的分块写入事务（documents/方案设计/会话导出Markdown方案.md §3d）。
 *
 * 为什么不走 saveFile：saveFile 把整份内容当**一个 ArrayBuffer 一次跨进程发送**，上限 50 MiB；
 * 会话导出不设总量上限，必须边渲染边写。形状照附件上传的 begin / chunk / commit / abort。
 *
 * 安全边界：**入参不接受任何路径**。下载目录由 main 用 app.getPath("downloads") 自取，
 * renderer 只提供文件名与字节（resourceManagerStorage.ts 的纪律：renderer 传来的路径
 * 不能成为系统操作的定位目标）。
 */

/** 单片解码后的字节上限。这是**单片**上限不是总量上限——总量由渲染进程分片决定，不设限。 */
export const EXPORT_FILE_MAX_CHUNK_BYTES = 512 * 1024;
/**
 * 文件名（含扩展名）的 UTF-8 **字节**上限。字符规则与 workflowArtifactFile.ts 的 sanitizeFileName 一致，
 * 但长度必须按字节而不是码元计：这里保留中文标题，而各文件系统对单个路径段的限制并不统一——
 * APFS / HFS+ / exFAT / NTFS 按 255 个 UTF-16 单元，Linux 的 ext4 按 255 **字节**。
 * 修复原因：原先与 workflowArtifactFile 一样按 120 个码元截断，纯中文标题是 360 字节，
 * 在 Linux 上会 ENAMETOOLONG 导致导出失败。渲染层已按同一上限裁过，这里是 IPC 边界的二道防线。
 */
const MAX_FILE_NAME_BYTES = 240;
/** 事务超过这个时间没有新片视为遗弃（渲染进程崩溃 / 窗口被强杀），清理孤儿临时文件。 */
const EXPORT_FILE_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const TEMP_FILE_SUFFIX = ".zcode-export.partial";
const FALLBACK_FILE_NAME = "conversation.md";

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/iu;

/** 与 workflowArtifactFile.ts 的 sanitizeFileName 同一规则；清洗后为空则用固定名。 */
export function sanitizeExportFileName(fileName: string): string {
  const leaf = fileName.split(/[\\/]/u).at(-1) ?? "";
  let cleaned = leaf
    // oxlint-disable-next-line no-control-regex -- 控制字符正是要替换掉的东西。
    .replace(/[<>:"|?*\u0000-\u001f]/gu, "_")
    .trim()
    .replace(/^\.+/u, "")
    .replace(/[. ]+$/u, "");
  if (cleaned.length === 0) cleaned = FALLBACK_FILE_NAME;
  if (WINDOWS_RESERVED_NAME.test(cleaned)) cleaned = `_${cleaned}`;
  if (Buffer.byteLength(cleaned, "utf8") > MAX_FILE_NAME_BYTES) {
    // 与原逻辑同一意图：保住扩展名（它决定系统用哪个 App 打开），只裁主名。
    const dot = cleaned.lastIndexOf(".");
    const extension = dot > 0 && cleaned.length - dot <= 16 ? cleaned.slice(dot) : "";
    cleaned = truncateUtf8Bytes(cleaned, MAX_FILE_NAME_BYTES - Buffer.byteLength(extension, "utf8")) + extension;
  }
  return cleaned;
}

/** 按码点截到不超过 maxBytes 个 UTF-8 字节，不切断多字节字符（代理对作为一个整体）。 */
function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let end = 0;
  let bytes = 0;
  for (const char of value) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    end += char.length;
  }
  return value.slice(0, end);
}

class ExportFileError extends Error {
  constructor(
    readonly code: string,
    options?: { cause?: unknown },
  ) {
    super(code, options);
  }
}

interface ExportTransaction {
  handle: Awaited<ReturnType<typeof open>>;
  tempPath: string;
  finalPath: string;
  /** 已写入的片数 = 期望的下一个 chunkIndex。 */
  receivedChunks: number;
  /** 上一片的字节，用于重发同一片时的幂等校验。 */
  lastChunkBytes: Buffer | null;
  /** 发起窗口的 id；窗口销毁时自动中止。 */
  windowId: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

type ExportLogger = { warn: (...args: unknown[]) => void };

/** exportId → 事务。模块级单例：IPC handler 与窗口销毁钩子共用同一张表。 */
const transactions = new Map<string, ExportTransaction>();
/** windowId → 该窗口发起的全部 exportId。 */
const exportsByWindow = new Map<number, Set<string>>();
/** 已经挂过 closed 监听的窗口。 */
const windowsWithCloseHook = new Set<number>();

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 窗口关闭即中止它发起的全部导出：渲染进程已不在，事务不可能再 commit。
 * 在 begin 时对**发起导出的那个窗口**挂 closed（按窗口去重），而不是监听 app 的
 * browser-window-created——后者只对之后新建的窗口触发，而点导出时窗口早已存在，
 * 那条路永远罩不住真正发起导出的窗口。
 * id 在挂监听前缓存：closed 阶段 window 对象已开始销毁，回调里不碰它（与 desktopMainIpcRemote 同一纪律）。
 */
function ensureWindowCloseHook(window: BrowserWindow): void {
  const windowId = window.id;
  if (windowsWithCloseHook.has(windowId)) return;
  windowsWithCloseHook.add(windowId);
  window.on("closed", () => {
    windowsWithCloseHook.delete(windowId);
    // 先取出再逐个中止：abortTransaction 会改动这张集合，不能边遍历边删。
    const exportIds = exportsByWindow.get(windowId);
    if (!exportIds) return;
    for (const exportId of exportIds) {
      void abortTransaction(exportId);
    }
  });
}

/** 从表中移除并关闭句柄；不动磁盘上的临时文件。对已结束的事务是 no-op。 */
async function closeTransaction(exportId: string): Promise<ExportTransaction | null> {
  const transaction = transactions.get(exportId);
  if (!transaction) return null;
  if (transaction.idleTimer !== null) clearTimeout(transaction.idleTimer);
  transactions.delete(exportId);
  const windowExports = exportsByWindow.get(transaction.windowId);
  windowExports?.delete(exportId);
  if (windowExports && windowExports.size === 0) exportsByWindow.delete(transaction.windowId);
  await transaction.handle.close().catch(() => undefined);
  return transaction;
}

/** 中止：关闭句柄并删除临时文件，下载目录不留半份文件。对已结束的事务是 no-op。 */
async function abortTransaction(exportId: string): Promise<void> {
  const transaction = await closeTransaction(exportId);
  if (transaction) await rm(transaction.tempPath, { force: true }).catch(() => undefined);
}

function takeTransaction(exportId: string): ExportTransaction {
  const transaction = transactions.get(exportId);
  if (!transaction) throw new ExportFileError("export_not_found");
  return transaction;
}

/** 从 IPC 载荷里取出 exportId；缺失或类型不对时抛稳定错误码。 */
function readExportId(payload: unknown): string {
  const exportId =
    typeof payload === "object" && payload !== null
      ? (payload as { exportId?: unknown }).exportId
      : undefined;
  if (typeof exportId !== "string" || exportId.length === 0) {
    throw new ExportFileError("invalid_export_id");
  }
  return exportId;
}

function armIdleTimer(exportId: string, transaction: ExportTransaction): void {
  if (transaction.idleTimer !== null) clearTimeout(transaction.idleTimer);
  transaction.idleTimer = setTimeout(() => {
    void abortTransaction(exportId);
  }, EXPORT_FILE_IDLE_TIMEOUT_MS);
  // 遗弃清理计时器不应拖住进程退出。
  transaction.idleTimer.unref?.();
}

async function beginExport(
  event: Electron.IpcMainInvokeEvent,
  payload: unknown,
): Promise<ExportFileBeginResult> {
  const fileName =
    typeof payload === "object" && payload !== null
      ? (payload as { fileName?: unknown }).fileName
      : undefined;
  if (typeof fileName !== "string" || fileName.length === 0) {
    return { success: false, error: "invalid_file_name" };
  }
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window) return { success: false, error: "no_sender_window" };
  ensureWindowCloseHook(window);

  const downloadsDir = app.getPath("downloads");
  await mkdir(downloadsDir, { recursive: true });
  const finalPath = join(downloadsDir, sanitizeExportFileName(fileName));
  // 临时文件与最终文件同目录同文件系统：commit 时的 rename 才是原子的。
  const tempPath = join(downloadsDir, `.${randomUUID()}${TEMP_FILE_SUFFIX}`);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(tempPath, "wx");
  } catch (error) {
    return { success: false, error: "open_failed", detail: describeError(error) };
  }
  const exportId = randomUUID();
  const transaction: ExportTransaction = {
    handle,
    tempPath,
    finalPath,
    receivedChunks: 0,
    lastChunkBytes: null,
    windowId: window.id,
    idleTimer: null,
  };
  transactions.set(exportId, transaction);
  let windowExports = exportsByWindow.get(window.id);
  if (!windowExports) {
    windowExports = new Set();
    exportsByWindow.set(window.id, windowExports);
  }
  windowExports.add(exportId);
  armIdleTimer(exportId, transaction);
  return { success: true, exportId };
}

async function appendChunk(exportId: string, payload: unknown): Promise<ExportFileChunkResult> {
  const transaction = takeTransaction(exportId);
  const { chunkIndex, data } = (payload ?? {}) as { chunkIndex?: unknown; data?: unknown };
  if (
    typeof chunkIndex !== "number" ||
    !Number.isInteger(chunkIndex) ||
    chunkIndex < 0 ||
    !(data instanceof ArrayBuffer)
  ) {
    throw new ExportFileError("invalid_chunk_payload");
  }
  const bytes = Buffer.from(data);
  if (bytes.byteLength > EXPORT_FILE_MAX_CHUNK_BYTES) throw new ExportFileError("chunk_too_large");
  if (chunkIndex > transaction.receivedChunks) {
    // 不允许乱序：渲染进程串行等待上一片，跳号只可能是 bug 或伪造。
    throw new ExportFileError("chunk_out_of_order");
  }
  if (chunkIndex < transaction.receivedChunks) {
    // 重发已收到的片：只有与刚写入的那一片完全相同才是幂等成功（attachment-upload-registry 同规则）。
    // 只保留最后一片的字节用于比对，更早的重发一律拒绝。
    const isSameAsLastChunk =
      chunkIndex === transaction.receivedChunks - 1 &&
      transaction.lastChunkBytes !== null &&
      transaction.lastChunkBytes.equals(bytes);
    if (isSameAsLastChunk) return { success: true, receivedChunks: transaction.receivedChunks };
    throw new ExportFileError("chunk_conflict");
  }
  try {
    await transaction.handle.write(bytes);
  } catch (error) {
    // 写失败后事务已不可信：连同临时文件一起清掉，不让调用方继续往坏事务里写。
    await abortTransaction(exportId);
    throw new ExportFileError("write_failed", { cause: error });
  }
  transaction.receivedChunks += 1;
  transaction.lastChunkBytes = bytes;
  armIdleTimer(exportId, transaction);
  return { success: true, receivedChunks: transaction.receivedChunks };
}

async function commitExport(exportId: string): Promise<ExportFileCommitResult> {
  const transaction = takeTransaction(exportId);
  let synced = true;
  try {
    await transaction.handle.sync();
  } catch {
    synced = false;
  } finally {
    // 句柄无论如何都要关：事务在此结束，之后的操作只针对路径。
    await closeTransaction(exportId);
  }
  if (!synced) {
    // 数据可能没落盘：宁可不出文件，也不留一份不完整的「成功」导出。
    await rm(transaction.tempPath, { force: true }).catch(() => undefined);
    return { success: false, error: "commit_failed", detail: "sync_failed" };
  }
  try {
    // 同一会话重复导出覆盖同一个文件（文件名带会话 ID，重导 = 更新到最新全量）。
    // POSIX rename 原子覆盖；Windows 上目标已存在时 rename 报 EPERM/EEXIST，先删再改名。
    // maxRetries：Windows 上杀毒/索引器可能短暂持有目标文件。
    await rename(transaction.tempPath, transaction.finalPath).catch(async (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EEXIST") throw error;
      await rm(transaction.finalPath, { force: true, maxRetries: 3 }).catch(() => undefined);
      return rename(transaction.tempPath, transaction.finalPath);
    });
  } catch (error) {
    await rm(transaction.tempPath, { force: true }).catch(() => undefined);
    return { success: false, error: "commit_failed", detail: describeError(error) };
  }
  return { success: true, path: transaction.finalPath };
}

export function registerExportFileIpcHandlers(logger: ExportLogger) {
  ipcMain.handle(PlatformChannels.ExportFileBegin, async (event, payload: unknown) => {
    try {
      return await beginExport(event, payload);
    } catch (error) {
      logger.warn(`[export-file] begin 失败 error=${describeError(error)}`);
      return { success: false, error: "open_failed" };
    }
  });
  ipcMain.handle(PlatformChannels.ExportFileChunk, async (_event, payload: unknown) => {
    try {
      return await appendChunk(readExportId(payload), payload);
    } catch (error) {
      // 预期内的校验失败不记日志；write_failed 已在 abort 时清理，记一条便于定位磁盘问题。
      if (error instanceof ExportFileError && error.code === "write_failed") {
        logger.warn(`[export-file] chunk 写入失败 error=${describeError(error.cause)}`);
      }
      return { success: false, error: toExportFileErrorCode(error) };
    }
  });
  ipcMain.handle(PlatformChannels.ExportFileCommit, async (_event, payload: unknown) => {
    try {
      return await commitExport(readExportId(payload));
    } catch (error) {
      return { success: false, error: toExportFileErrorCode(error) };
    }
  });
  ipcMain.handle(PlatformChannels.ExportFileAbort, async (_event, payload: unknown): Promise<ExportFileAbortResult> => {
    const exportId =
      typeof payload === "object" && payload !== null
        ? (payload as { exportId?: unknown }).exportId
        : undefined;
    // abort 尽力而为：exportId 无效或事务已结束都不是错误（渲染进程可能在 commit 之后才清理）。
    if (typeof exportId === "string" && exportId.length > 0) await abortTransaction(exportId);
    return { success: true };
  });
}

/** 请求来自 renderer（IPC 边界），统一把内部错误转成稳定错误码；非预期错误记为 export_failed。 */
function toExportFileErrorCode(error: unknown): string {
  return error instanceof ExportFileError ? error.code : "export_failed";
}
