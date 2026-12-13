// 会话导出的落盘编排：把 collectConversationExport 的文本流接到平台写入事务上。
// 不弹对话框、不设总量上限；任一步失败即中止事务，下载目录不留半份文件。
import type { IPlatformService } from "@zcode/shared";
import { dismissToast, toast, updateToast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import {
  ConversationExportCollectError,
  collectConversationExport,
  type ConversationExportCollectLabels,
  type ConversationExportRequest,
  type ConversationExportTransport,
} from "./collectConversationExport.js";
import { conversationExportFileName } from "./exportFileName.js";

/** 攒够这么多字节就发一片（与附件上传的片大小同量级；不是协议硬性规定）。 */
export const EXPORT_FLUSH_BYTES = 384 * 1024;
/** 进度 toast 的刷新间隔：每片都刷会让 React 每秒重渲染几十次。 */
const PROGRESS_UPDATE_INTERVAL_MS = 300;
/** 成功提示的停留时长（给「在文件管理器中显示」留出点击时间）。 */
const SUCCESS_TOAST_DURATION_MS = 10_000;

/** 导出器用到的平台能力（仅桌面端存在）。 */
export type ConversationExportPlatform = Pick<
  IPlatformService,
  "exportFileBegin" | "exportFileChunk" | "exportFileCommit" | "exportFileAbort"
>;

/** 落盘过程中的界面文案（toast），由调用方按界面语言填充。 */
export interface ConversationExportUiMessages {
  started: string;
  /** {written}（已格式化的字节数） */
  progress: string;
  /** {title} */
  succeeded: string;
  showInFileManager: string;
  /** {error} */
  failed: string;
  /** 平台方法缺失或拒绝。 */
  unavailable: string;
  alreadyRunning: string;
  /** 远端工作区连接尚未建立，不能导出。 */
  remoteNotReady: string;
}

export interface RunConversationExportInput {
  platform: ConversationExportPlatform;
  transport: ConversationExportTransport;
  request: ConversationExportRequest;
  messages: ConversationExportUiMessages;
  /** 进度用的字节格式化（渲染器内部有一个，这里复用调用方的）。 */
  formatBytes: (bytes: number) => string;
  /** 点击「在文件管理器中显示」：打开所在目录并定位到导出的文件。缺省时不渲染动作按钮。 */
  showInFileManager?: (path: string) => void;
}

export type ConversationExportResult =
  | { status: "saved"; path: string; bytes: number }
  | { status: "failed"; error: string }
  | { status: "unavailable" }
  | { status: "alreadyRunning" };

/** 进行中的导出（按 sessionId 去重）：同一会话重复点击不叠加第二次写入。 */
const inFlightSessions = new Set<string>();

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  // Uint8Array 可能是更大 buffer 的视图；复制出独立 ArrayBuffer 再走 IPC structured clone。
  return Uint8Array.from(bytes).buffer;
}

/**
 * 导出一个会话到系统下载目录。全程只读会话数据；写入经平台事务分片进行。
 * 任何失败路径都会 abort 事务，保证下载目录不残留临时文件或半份 .md。
 */
export async function runConversationExport(
  input: RunConversationExportInput,
): Promise<ConversationExportResult> {
  const { platform, messages } = input;
  const sessionId = input.request.sessionId;
  if (inFlightSessions.has(sessionId)) {
    toast(messages.alreadyRunning, { variant: "warning" });
    return { status: "alreadyRunning" };
  }
  const platformMethods = [
    platform.exportFileBegin,
    platform.exportFileChunk,
    platform.exportFileCommit,
    platform.exportFileAbort,
  ];
  if (platformMethods.some((method) => method === undefined)) {
    toast(messages.unavailable, { variant: "warning" });
    return { status: "unavailable" };
  }
  inFlightSessions.add(sessionId);
  // 导出前不知道总量（不预扫描），所以不显示进度条——一条定值或假递增的进度条是误导。
  // 用常驻 info toast 展示「已写入 N」，结束时在同一则 toast 上换成成功提示。
  const toastId = toast(messages.started, { variant: "info", durationMs: 0 });
  try {
    const result = await exportToFile(input, toastId);
    if (result.status === "saved") {
      updateToast(toastId, {
        message: fill(messages.succeeded, { title: input.request.title }),
        variant: "success",
        durationMs: SUCCESS_TOAST_DURATION_MS,
        // 旧 preload 没有显示文件的方法时不留一个点了没反应的按钮。
        ...(input.showInFileManager
          ? {
              actionLabel: messages.showInFileManager,
              onAction: () => input.showInFileManager?.(result.path),
            }
          : {}),
      });
    } else {
      dismissToast(toastId);
      toast(fill(messages.failed, { error: result.error }), { variant: "warning" });
    }
    return result;
  } finally {
    inFlightSessions.delete(sessionId);
  }
}

async function exportToFile(
  input: RunConversationExportInput,
  toastId: number,
): Promise<Extract<ConversationExportResult, { status: "saved" | "failed" }>> {
  const { platform, transport, request } = input;
  const fileName = conversationExportFileName(request.title, request.sessionId);
  const begin = await platform.exportFileBegin!({ fileName });
  if (!begin.success) {
    return { status: "failed", error: begin.error };
  }
  const exportId = begin.exportId;
  const abort = () => void platform.exportFileAbort!({ exportId }).catch(() => undefined);
  try {
    let chunkIndex = 0;
    let writtenBytes = 0;
    let lastProgressAt = 0;
    const encoder = new TextEncoder();

    /** 写出一片（≤ 平台单片上限）。按字节写：切点落在多字节字符中间也没关系，字节流整体仍是合法 UTF-8。 */
    const writeChunk = async (bytes: Uint8Array) => {
      const chunk = await platform.exportFileChunk!({
        exportId,
        chunkIndex,
        data: toOwnedArrayBuffer(bytes),
      });
      if (!chunk.success) throw new Error(`export_chunk_failed: ${chunk.error}`);
      chunkIndex += 1;
      writtenBytes += bytes.byteLength;
      const now = Date.now();
      if (now - lastProgressAt >= PROGRESS_UPDATE_INTERVAL_MS) {
        lastProgressAt = now;
        updateToast(toastId, {
          message: `${input.messages.started} ${fill(input.messages.progress, {
            written: input.formatBytes(writtenBytes),
          })}`,
        });
      }
    };

    // 按**真实 UTF-8 字节数**攒片（不能用 string.length：那是 UTF-16 码元数，
    // 中文内容会少算两倍，攒出的片超过单片上限而整次导出失败）。
    let buffered: Uint8Array[] = [];
    let bufferedBytes = 0;
    const flush = async () => {
      if (bufferedBytes === 0) return;
      const merged = new Uint8Array(bufferedBytes);
      let offset = 0;
      for (const part of buffered) {
        merged.set(part, offset);
        offset += part.byteLength;
      }
      buffered = [];
      bufferedBytes = 0;
      await writeChunk(merged);
    };

    for await (const text of collectConversationExport(transport, request)) {
      const bytes = encoder.encode(text);
      let start = 0;
      // 单个文本片本身可能就超过上限（流式原件的一块解码后含多字节字符会膨胀）：按上限再切。
      while (start < bytes.byteLength) {
        // 上限要扣掉缓冲区里已有的字节：切片是相对本片起点算的，缓冲里若已攒了 B 字节
        // （B < EXPORT_FLUSH_BYTES，尚未 flush），再切满一片合并后就是 B + EXPORT_FLUSH_BYTES，
        // B > 128 KiB 时超过主进程的单片上限（512 KiB）而整次导出失败。
        // 修复依据：预览版 4.0.42-a.4 上导出含大截图的会话报 chunk_too_large；用真实导出函数复现，
        // 图前正文 131000 字节时首块 524344 字节被拒，修复后最大块恒为 393216。
        const end = Math.min(start + (EXPORT_FLUSH_BYTES - bufferedBytes), bytes.byteLength);
        const slice = bytes.subarray(start, end);
        buffered.push(slice);
        bufferedBytes += slice.byteLength;
        start = end;
        if (bufferedBytes >= EXPORT_FLUSH_BYTES) await flush();
      }
    }
    await flush();
    const commit = await platform.exportFileCommit!({ exportId });
    if (!commit.success) throw new Error(`export_commit_failed: ${commit.error}`);
    return { status: "saved", path: commit.path, bytes: writtenBytes };
  } catch (error) {
    await abort();
    logger.lifecycle.warn("conversation export failed", {
      event: "conversation.export.failed",
      module: "ui.conversation_export",
      sessionId: request.sessionId,
      reason: error instanceof ConversationExportCollectError ? error.code : "unexpected",
    });
    return {
      status: "failed",
      error: error instanceof ConversationExportCollectError ? error.code : describeError(error),
    };
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/gu, (match, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : match,
  );
}

/** 注入的 labels 类型在 collect 侧已包含；这里再导出便于调用方一次性取齐。 */
export type { ConversationExportCollectLabels };
