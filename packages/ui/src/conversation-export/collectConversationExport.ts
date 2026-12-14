// 会话导出的取数编排（非 React）。只读：不订阅、不下发命令、不建第二条写入路径。
//
// 产出是按文档顺序排好的文本片段（AsyncGenerator）：调用方拿到一片就写一片，整份 Markdown
// 从头到尾不在内存里攒齐。两类「大内容」都不经渲染器整段拼接，由这里顺序展开：
//   - 工具输出原件：渲染器在该行正文位置留占位符，这里逐块取回、解码、直写
//   - 子代理会话：在配对的 Agent 工具行之后递归展开，子会话同样逐片产出
import { PROTOCOL_V4_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import type {
  ConversationRow,
  SubagentRow,
  ToolCallRow,
} from "@zcode/shared/zcode-protocol-v4";
import { pairSubagentRows } from "@/v4/conversationAssistantWorkItems.js";
import type { AssistantWorkRow } from "@/v4/conversationTurnFlowItems.js";
import type { ConversationAttachmentReadParams, ConversationTransport } from "@/v4/transport.js";
import {
  STREAMED_ARTIFACT_FENCE,
  STREAMED_ARTIFACT_PLACEHOLDER,
  imageKey,
  renderConversationRows,
  type ConversationExportLabels,
  type ImageEmbedFailure,
  type RenderedToolContent,
} from "./renderConversationMarkdown.js";

/** 递归深度上限（顶层 = 1）与子会话总数上限；超限在对应位置写明，不静默截断。 */
export const SUBAGENT_MAX_DEPTH = 8;
export const SUBAGENT_MAX_SESSIONS = 200;
/** 运行中的会话边导边涨：翻页水位不一致时整批重取的次数上限。 */
const MAX_ROWS_PAGINATION_ATTEMPTS = 2;
/** 原件与附件的分块大小（协议同一常量）。 */
const READ_CHUNK_BYTES = PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes;

export interface ConversationExportScope {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

/** 编排层需要的全部用语。文档正文标签来自渲染器；以下几条是取数过程中的说明/省略文案。 */
export interface ConversationExportCollectLabels extends ConversationExportLabels {
  /** {sessionId}；Agent 行配对到了子会话，但读不到它的行。 */
  subagentUnavailable: string;
  /** {sessionId}；达到深度或总数上限，子会话内容未展开。 */
  subagentOmitted: string;
  /** 工具原件读到一半消失，下面的内容不完整。 */
  outputPartiallyLost: string;
  /**
   * 后台命令的输出文件在读取期间仍在增长：命令没跑完就不存在「完整输出」，
   * 这里写明导出里的是截至导出时刻的内容。无占位符。
   */
  bashOutputStillRunning: string;
}

export interface ConversationExportRequest {
  scope: ConversationExportScope;
  sessionId: string;
  /** 用户可见标题（文档 H1）。 */
  title: string;
  labels: ConversationExportCollectLabels;
  /** 顶层文档头（导出时间 / 工作区 / 会话 ID），排在标题之后；由调用方按界面语言拼好。 */
  headerMeta: string;
  signal?: AbortSignal;
}

/** 导出器对传输面的依赖（= ConversationTransport 的只读子集，便于测试注入）。 */
export type ConversationExportTransport = Pick<
  ConversationTransport,
  "rowsRange" | "toolOutputRead" | "bashOutputRead" | "attachmentReadRange"
>;

/** 取数失败、或会话在重试上限内持续变化。调用方据此中止并清理临时文件。 */
export class ConversationExportCollectError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ConversationExportCollectError";
    this.code = code;
  }
}

const TERMINAL_TOOL_STATUSES = new Set<ToolCallRow["status"]>([
  "success",
  "error",
  "cancelled",
]);

function isAssistantWorkRow(row: ConversationRow): row is AssistantWorkRow {
  return row.kind !== "turnHeader" && row.kind !== "userInput";
}

function scopeParams(scope: ConversationExportScope) {
  return {
    workspacePath: scope.workspacePath,
    ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
    ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}),
  };
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/gu, (match, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : match,
  );
}

// ── 翻页 ──

/** 翻页取全一个会话的行。水位（atRevision / atLogEpoch）跨页不一致 → 整批重取，最多两次。 */
async function loadAllRows(
  transport: ConversationExportTransport,
  scope: ConversationExportScope,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ConversationRow[]> {
  for (let attempt = 1; attempt <= MAX_ROWS_PAGINATION_ATTEMPTS; attempt += 1) {
    try {
      return await loadAllRowsOnce(transport, scope, sessionId, signal);
    } catch (error) {
      const changed =
        error instanceof ConversationExportCollectError && error.code === "rows_changed";
      if (!changed || attempt === MAX_ROWS_PAGINATION_ATTEMPTS) {
        throw error;
      }
    }
  }
  // 循环必在内部 return 或 throw；这里只为类型完备。
  throw new ConversationExportCollectError("rows_unstable", "unreachable");
}

// 与 conversationShareService.loadAllRows 同一翻页形状，差异只在水位不一致时：
// 分享直接拒绝（发出去的必须是一致快照），导出整批重取（运行中任务允许导出快照）。
async function loadAllRowsOnce(
  transport: ConversationExportTransport,
  scope: ConversationExportScope,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ConversationRow[]> {
  const pages: ConversationRow[][] = [];
  let beforeRowId: number | undefined;
  let logEpoch: string | undefined;
  let revision: number | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const result = await transport.rowsRange({
      ...scopeParams(scope),
      sessionId,
      ...(beforeRowId === undefined ? {} : { beforeRowId }),
      limit: PROTOCOL_V4_LIMITS.rowsRangeMaxLimit,
    });
    if (
      (logEpoch !== undefined && result.atLogEpoch !== logEpoch) ||
      (revision !== undefined && result.atRevision !== revision)
    ) {
      throw new ConversationExportCollectError("rows_changed", "Conversation changed while paging");
    }
    logEpoch = result.atLogEpoch;
    revision = result.atRevision;
    pages.unshift(result.rows);
    if (!result.hasMore) break;
    const firstRowId = result.rows[0]?.rowId;
    if (firstRowId === undefined || firstRowId === beforeRowId) {
      throw new ConversationExportCollectError(
        "pagination_stalled",
        "Conversation row pagination did not advance",
      );
    }
    beforeRowId = firstRowId;
  }
  return pages.flat();
}

// ── 工具输出原件 ──

/**
 * streamToolArtifact 的终态。
 * - complete：原件读完。
 * - unavailable：**一块都没让出**就发现读不到（首块即 unavailable / 空原件 0 字节除外）。
 *   此时调用方还没写出任何东西，可以整行改按「不可恢复」渲染。
 * - lost：已经让出部分正文后原件消失。此时代码块已开头，调用方必须把围栏闭合并标注。
 * - growing（仅 Bash 输出文件）：读到了导出时刻的末尾，但读取期间文件还在变长——后台命令
 *   没跑完就不存在「完整输出」。调用方闭合围栏并如实标注「截至导出时刻」。
 */
type ArtifactStreamResult = "complete" | "unavailable" | "lost" | "growing";

/**
 * 读完整一个工具输出原件，每取回一块就解码让出（调用方立刻写盘，不在内存里攒整份）。
 * 原件按 UTF-8 解码；非 UTF-8 字节由 TextDecoder 替换成 U+FFFD，导出不因二进制输出失败。
 * 结果用返回值表达而不是「是否让出过」：空原件（0 字节）合法，不能被当成读不到。
 */
async function* streamToolArtifact(
  transport: ConversationExportTransport,
  scope: ConversationExportScope,
  sessionId: string,
  toolCallId: string,
  signal?: AbortSignal,
): AsyncGenerator<string, ArtifactStreamResult, void> {
  let offset = 0;
  let totalBytes: number | undefined;
  const decoder = new TextDecoder();
  for (;;) {
    signal?.throwIfAborted();
    const chunk = await transport.toolOutputRead({
      ...scopeParams(scope),
      sessionId,
      toolCallId,
      offset,
      limit: READ_CHUNK_BYTES,
    });
    signal?.throwIfAborted();
    if (chunk.state === "unavailable") {
      // 首块就读不到：调用方尚未写出任何东西，可整行改按不可恢复渲染。
      // 中途才读不到：部分正文已写出、代码块已开头，调用方需闭合围栏并标注。
      return offset === 0 ? "unavailable" : "lost";
    }
    totalBytes ??= chunk.totalBytes;
    const bytes = decodeBase64(chunk.dataBase64 ?? "");
    const nextOffset = offset + bytes.byteLength;
    if (chunk.totalBytes !== totalBytes) {
      throw new ConversationExportCollectError(
        "artifact_changed_during_read",
        "Tool output artifact changed while reading",
      );
    }
    if (chunk.nextOffset !== null && chunk.nextOffset !== nextOffset) {
      throw new ConversationExportCollectError(
        "artifact_offset_mismatch",
        "Tool output artifact chunk offset mismatch",
      );
    }
    const text = decoder.decode(bytes, { stream: true });
    if (text) yield text;
    if (chunk.nextOffset === null) {
      const tail = decoder.decode();
      if (tail) yield tail;
      if (nextOffset !== totalBytes) {
        throw new ConversationExportCollectError(
          "artifact_truncated",
          "Tool output artifact ended before its declared size",
        );
      }
      return "complete";
    }
    if (bytes.byteLength === 0) {
      throw new ConversationExportCollectError(
        "artifact_empty_chunk",
        "Tool output artifact returned an empty chunk",
      );
    }
    offset = chunk.nextOffset;
  }
}

/**
 * 后台命令在协议行上的 text 的**行首**特征。只决定**是否发起一次查询**，读不读得到完全由 CLI 侧的
 * 授权与路径校验决定，所以判据不准的最坏结果是多一次返回 unavailable 的往返，不会读错东西。
 *
 * 为什么按行首、而不是「包含」——同一个后台命令，协议行上的 text 会随时间变：
 *   - 命令还在跑：启动回执。四种入口都以「Command …」开头，后面某处才出现
 *     「Output is being written to: <路径>」（core/src/tool/handlers/bash-model-content.ts 的
 *     formatBackgroundStartForModel / formatBackgroundOutputPaths：run_in_background、用户手动转后台、
 *     超时自动转后台、助手模式阻塞预算超限，共四种句式）。
 *   - 命令结束后：**被换成完成摘要**，以「Background command "」开头
 *     （product-projection.ts 的 applyBackgroundTaskNotificationBlock：通知那一轮按 tool-use-id 找到
 *     工具行并整个覆盖它的 output；摘要有 completed / failed / was stopped / state was lost 四种）。
 *
 * ⚠ 第二种是常态：用户导出时会话里的后台命令基本都已结束。早先只认第一种，是因为统计的是
 * **会话库**里的 part.output（append-only，保留启动回执），而导出读的是**协议行**——两者不是同一份数据。
 *
 * 修复原因（预览版 4.0.42-a.7 实测）：启动回执原先是按「text **包含**『Output is being written to:』」判的。
 * 普通前台命令的输出里这句话很常见（命令打印的是日志、导出文件、测试输出，里面原样带着它），
 * 于是被当成后台命令去取全文；取不到之后写出「命令输出过长，以下只是开头部分。完整输出文件已不在本机」——
 * 两句都不实：那种输出只有几百到几千字节，导出里写的就是全文。一个真实会话里 1617 次 Bash 有 13 次这样。
 * 这句话在启动回执里从不在行首，所以改成只认行首：四种启动句式与完成摘要各给一个前缀。
 * 前缀必须与上面两个源文件里的句式逐字对应，改动那两处句式时要同步这里。
 */
const BACKGROUND_RECEIPT_PREFIXES: readonly string[] = [
  // run_in_background
  "Command running in background with ID: ",
  // 用户手动转后台
  "Command was manually backgrounded by user with ID: ",
  // 超时自动转后台：「Command did not complete within its 120s timeout and was moved to the background」
  "Command did not complete within its ",
  // 助手模式阻塞预算超限：「Command exceeded the assistant-mode blocking budget (…s) and was moved to the background」
  "Command exceeded the assistant-mode blocking budget (",
  // 命令结束后的完成摘要
  'Background command "',
];

/** 这一行工具调用的 text 是否以后台命令的启动回执或完成摘要开头。 */
function hasBackgroundReceiptAtStart(text: string): boolean {
  const firstLine = text.split("\n", 1)[0] ?? "";
  return BACKGROUND_RECEIPT_PREFIXES.some((prefix) => firstLine.startsWith(prefix));
}

/** 读完整一个 Bash 调用的输出文件，每取回一块就解码让出；语义与 streamToolArtifact 相同。 */
async function* streamBashOutput(
  transport: ConversationExportTransport,
  scope: ConversationExportScope,
  sessionId: string,
  toolCallId: string,
  signal?: AbortSignal,
): AsyncGenerator<string, ArtifactStreamResult, void> {
  let offset = 0;
  let totalBytes: number | undefined;
  let grewDuringRead = false;
  const decoder = new TextDecoder();
  for (;;) {
    signal?.throwIfAborted();
    const chunk = await transport.bashOutputRead({
      ...scopeParams(scope),
      sessionId,
      toolCallId,
      offset,
      limit: READ_CHUNK_BYTES,
    });
    signal?.throwIfAborted();
    if (chunk.state === "unavailable") {
      // 首块就读不到：调用方尚未写出任何东西，可整行改按「不可恢复」渲染。
      // 中途才读不到：部分正文已写出、代码块已开头，调用方需闭合围栏并标注。
      // 后台命令还在跑时文件会持续变长，totalBytes 随之变——那不是不一致，见下方判断。
      return offset === 0 ? "unavailable" : "lost";
    }
    // schema 把 chunk 的四个字段都声明成 optional（由 superRefine 保证 chunk 态在场），
    // 这里一次收窄成局部常量，下面的比较与赋值都不再面对 undefined。
    const { dataBase64, totalBytes: declaredTotalBytes, nextOffset: declaredNextOffset } = chunk;
    if (
      typeof dataBase64 !== "string" ||
      typeof declaredTotalBytes !== "number" ||
      declaredNextOffset === undefined
    ) {
      throw new ConversationExportCollectError(
        "bash_output_malformed_chunk",
        "Bash output chunk is missing required fields",
      );
    }
    totalBytes ??= declaredTotalBytes;
    const bytes = decodeBase64(dataBase64);
    const nextOffset = offset + bytes.byteLength;
    if (declaredTotalBytes < totalBytes) {
      throw new ConversationExportCollectError(
        "bash_output_changed_during_read",
        "Bash output file shrank while reading",
      );
    }
    // 读取期间文件变长 = 后台命令还在跑（导出允许在任务运行中进行）。不抛错也不去追：
    // 命令没结束就不存在「完整输出」，这里读到导出时刻的末尾为止，由调用方如实标注。
    if (declaredTotalBytes > totalBytes) grewDuringRead = true;
    totalBytes = declaredTotalBytes;
    if (declaredNextOffset !== null && declaredNextOffset !== nextOffset) {
      throw new ConversationExportCollectError(
        "bash_output_offset_mismatch",
        "Bash output chunk offset mismatch",
      );
    }
    const text = decoder.decode(bytes, { stream: true });
    if (text) yield text;
    if (declaredNextOffset === null) {
      const tail = decoder.decode();
      if (tail) yield tail;
      return grewDuringRead ? "growing" : "complete";
    }
    if (bytes.byteLength === 0) {
      throw new ConversationExportCollectError(
        "bash_output_empty_chunk",
        "Bash output returned an empty chunk",
      );
    }
    offset = declaredNextOffset;
  }
}

/**
 * 这一行工具调用是否该去取 Bash 的完整输出，以及用哪个查询。只在终态判定（进行中的行还没有
 * 完整的输出事实）。顺序有讲究：
 *   1. 行上带原件定位键的，走既有的 toolOutputRead——那是更早落地、覆盖 artifact store 原件的路径，
 *      Bash 行若有 artifactUri 也属于它（库里确有 90 条这样的记录），优先级最高，行为保持不变。
 *   2. 前台大输出：display.kind === "bash_output" 且 truncated（输出超过了落盘阈值，才有文件）。
 *   3. 后台命令（没有 bash_output display）：行上 text 以启动回执或完成摘要**开头**——见上面前缀列表的说明。
 * 30 KB 以内的前台命令从不落盘（persistOutput = on_truncate），库里没有路径也没有文件；它们的全文
 * 本来就在行上，所以不在上面的判据里——对它们发查询只会得到 unavailable（真实数据里占 96%）。
 */
function bashOutputSourceForTerminalRow(row: ToolCallRow): "display" | "receipt" | undefined {
  if (!TERMINAL_TOOL_STATUSES.has(row.status) || row.toolName !== "Bash") return undefined;
  const display = row.output?.display;
  if (display?.kind === "bash_output" && display.truncated) return "display";
  // 后台命令没有 display；有 display 的行不走这条（它的 text 是 <persisted-output> 模型包装）。
  if (display === undefined && hasBackgroundReceiptAtStart(row.output?.text ?? "")) {
    return "receipt";
  }
  return undefined;
}

/** 一行工具调用的原件导出方式。只在终态判定：进行中的行还没有完整的输出事实。 */
function truncatedBytesForTerminalRow(row: ToolCallRow): number | undefined {
  const truncated = row.output?.truncated;
  if (!truncated || !TERMINAL_TOOL_STATUSES.has(row.status)) return undefined;
  return truncated.totalBytes;
}

// ── 附件图片 ──

type AttachmentReadOutcome = { dataUrl: string } | { failure: ImageEmbedFailure };

/**
 * 分块读完一个图片附件，编成 data URL。图片必须整体内嵌，无法逐块直写，所以这一处攒在内存。
 * 读到一半发现不一致（大小/类型变了、offset 错位、空块）返回失败：不内嵌，不阻断导出——
 * 但原因会带出去，由渲染器在该图片的清单行下写明，不再静默。
 */
async function readAttachmentDataUrl(
  transport: ConversationExportTransport,
  params: ConversationAttachmentReadParams,
): Promise<AttachmentReadOutcome> {
  let offset = 0;
  const parts: Uint8Array[] = [];
  let totalBytes: number | undefined;
  let mediaType: string | undefined;
  for (;;) {
    params.signal?.throwIfAborted();
    const result = await transport.attachmentReadRange({
      ...params,
      offset,
      limit: READ_CHUNK_BYTES,
    });
    params.signal?.throwIfAborted();
    totalBytes ??= result.totalBytes;
    mediaType ??= result.mediaType;
    const nextOffset = offset + result.bytes.byteLength;
    if (
      result.totalBytes !== totalBytes ||
      result.mediaType !== mediaType ||
      (result.nextOffset !== null && result.nextOffset !== nextOffset) ||
      nextOffset > result.totalBytes
    ) {
      return { failure: "inconsistent" };
    }
    parts.push(result.bytes);
    if (result.nextOffset === null) {
      if (nextOffset !== totalBytes) return { failure: "inconsistent" };
      const bytes = new Uint8Array(totalBytes);
      let writeOffset = 0;
      for (const part of parts) {
        bytes.set(part, writeOffset);
        writeOffset += part.byteLength;
      }
      // base64 必须按字节算：btoa 只认 Latin-1 字符串。
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return { dataUrl: `data:${mediaType};base64,${btoa(binary)}` };
    }
    if (result.bytes.byteLength === 0) return { failure: "inconsistent" };
    offset = result.nextOffset;
  }
}

/** 行上的附件里挑出图片，逐个读成 data URL。读不到的图片不阻断导出，只是不内嵌。 */
async function collectImageDataUrls(
  transport: ConversationExportTransport,
  scope: ConversationExportScope,
  sessionId: string,
  rows: readonly ConversationRow[],
  signal?: AbortSignal,
): Promise<{ dataUrls: Map<string, string>; failures: Map<string, ImageEmbedFailure> }> {
  const dataUrls = new Map<string, string>();
  const failures = new Map<string, ImageEmbedFailure>();
  for (const row of rows) {
    if (row.kind !== "userInput") continue;
    for (const [index, attachment] of (row.attachments ?? []).entries()) {
      const mime = attachment.mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      if (!mime.startsWith("image/")) continue;
      signal?.throwIfAborted();
      // 授权全在 CLI 侧：target 与 attachmentIndex 取自权威行本身，不是 renderer 自报。
      // entityId 在旧快照上缺省；缺省时不带 target，CLI 走 ref-only 兼容分支（图片在该分支内放行）。
      const outcome = await readAttachmentDataUrl(transport, {
        sessionId,
        ref: attachment.previewRef ?? attachment.ref,
        mediaType: attachment.mime,
        ...(row.entityId ? { target: { rowId: row.rowId, entityId: row.entityId } } : {}),
        attachmentIndex: index,
        ...(signal ? { signal } : {}),
      }).catch((error: unknown): AttachmentReadOutcome => {
        // 用户取消不是「图片读不到」：照常往上抛，让导出中止。
        signal?.throwIfAborted();
        void error;
        return { failure: "unavailable" };
      });
      const key = imageKey(row.rowId, index);
      if ("dataUrl" in outcome) dataUrls.set(key, outcome.dataUrl);
      else failures.set(key, outcome.failure);
    }
  }
  return { dataUrls, failures };
}

/** 把一片渲染结果按原件占位符切成 [头, 尾]；不含占位符时尾为空串。 */
function splitAroundArtifactPlaceholder(markdown: string): [string, string] {
  const index = markdown.indexOf(STREAMED_ARTIFACT_PLACEHOLDER);
  if (index < 0) return [markdown, ""];
  return [
    markdown.slice(0, index),
    markdown.slice(index + STREAMED_ARTIFACT_PLACEHOLDER.length),
  ];
}

function isRecoverableToolRow(row: ToolCallRow): boolean {
  return (
    truncatedBytesForTerminalRow(row) !== undefined &&
    row.output?.truncated?.artifactUri !== undefined
  );
}

/** 内部片段：continuation = true 表示它是上一片的延续（同一行内），拼接时前面不空行。 */
interface Draft {
  text: string;
  continuation: boolean;
}

/**
 * 导出一个会话：产出按文档顺序的 Markdown 片段，片段之间空一行（与整会话渲染的
 * parts.join("\n\n") 一致）。流式原件的头 / 各块 / 尾属于同一行，之间不空行。
 */
export async function* collectConversationExport(
  transport: ConversationExportTransport,
  request: ConversationExportRequest,
): AsyncGenerator<string, void, void> {
  const { scope, labels, signal } = request;
  const visitedSessionIds = new Set<string>([request.sessionId]);
  let expandedSessions = 0;

  async function* collectSession(
    sessionId: string,
    depth: number,
  ): AsyncGenerator<Draft, void, void> {
    signal?.throwIfAborted();
    const rows = await loadAllRows(transport, scope, sessionId, signal);
    // 与界面同一份配对（按 parentToolCallId 精确配对）：决定哪些 Agent 行后面展开子会话。
    const { subagentByAgentToolRowId, claimedSubagentRowIds } = pairSubagentRows(
      rows.filter(isAssistantWorkRow),
    );
    const toolContent = new Map<string, RenderedToolContent>();
    // 要去取 Bash 完整输出的行 → 它的判据来源（display / receipt）。读不到时才知道该回退成什么。
    const bashOutputSources = new Map<string, "display" | "receipt">();
    for (const row of rows) {
      if (row.kind !== "toolCall") continue;
      if (isRecoverableToolRow(row)) {
        // 行上带原件定位键：走既有的 toolOutputRead，优先于 Bash 判据（见 bashOutputSourceForTerminalRow）。
        toolContent.set(row.toolCallId, { streamed: true });
        continue;
      }
      const bashOutputSource = bashOutputSourceForTerminalRow(row);
      if (bashOutputSource !== undefined) {
        // 先登记、不设任何标注：读得到就该干干净净地写全文，读不到再回退（见下方的流式分支）。
        bashOutputSources.set(row.toolCallId, bashOutputSource);
        continue;
      }
      const truncatedUnavailableBytes = truncatedBytesForTerminalRow(row);
      if (truncatedUnavailableBytes !== undefined) {
        toolContent.set(row.toolCallId, { truncatedUnavailableBytes });
      }
    }
    // 没配对到 Agent 行的 subagent 行：有 childSessionId 也无法按界面语义归位，原位写明。
    const orphanSubagentNotes = new Map<number, string>();
    for (const row of rows) {
      if (row.kind !== "subagent" || claimedSubagentRowIds.has(row.rowId)) continue;
      orphanSubagentNotes.set(row.rowId, row.summaryText);
    }
    const { dataUrls: imageDataUrls, failures: imageFailures } = await collectImageDataUrls(
      transport,
      scope,
      sessionId,
      rows,
      signal,
    );

    for (const piece of renderConversationRows({
      rows,
      labels,
      depth,
      ...(depth === 1 ? { title: request.title, headerMeta: request.headerMeta } : {}),
      toolContent,
      imageDataUrls,
      imageFailures,
      orphanSubagentNotes,
    })) {
      const { row } = piece;
      // Bash 行：进循环前把渲染状态切到「全文待流式」，这样这一片的正文位置才是占位符。
      const bashOutputSource =
        row?.kind === "toolCall" ? bashOutputSources.get(row.toolCallId) : undefined;
      const isStreamed =
        row?.kind === "toolCall" && toolContent.get(row.toolCallId)?.streamed === true;
      if (row?.kind === "toolCall" && (isStreamed || bashOutputSource !== undefined)) {
        const toolCallId = row.toolCallId;
        // Bash 行进循环时渲染状态还是空的（预扫描只登记、不设标注），当前这一片里没有占位符。
        // 先把状态切到「全文待流式」，再单独重渲染这一行来取带占位符的 markdown。
        let markdown = piece.markdown;
        if (bashOutputSource !== undefined) {
          toolContent.set(toolCallId, { bashOutputStreaming: true });
          for (const rerendered of rerenderRow(
            row,
            rows,
            depth,
            toolContent,
            imageDataUrls,
            imageFailures,
            orphanSubagentNotes,
          )) {
            markdown = rerendered.text;
            break;
          }
        }
        const [head, tail] = splitAroundArtifactPlaceholder(markdown);
        const stream =
          bashOutputSource === undefined
            ? streamToolArtifact(transport, scope, sessionId, toolCallId, signal)
            : streamBashOutput(transport, scope, sessionId, toolCallId, signal);
        let next: IteratorResult<string, ArtifactStreamResult>;
        try {
          next = await stream.next();
        } catch (error) {
          signal?.throwIfAborted();
          if (bashOutputSource === undefined) throw error;
          // Bash 查询在首块就抛错：最常见的是旧 CLI 不认识这个方法（method-not-found）。
          // 对导出来说这与「读不到」是同一个事实——按回退渲染，不让整次导出失败。
          // 用户取消不走这里：上面的 throwIfAborted 已经把它重新抛出。
          next = { done: true, value: "unavailable" };
        }
        if (next.done) {
          // 一个正文片都没让出就结束了：unavailable（读不到）或 complete（空原件）。
          if (next.value === "unavailable") {
            // 还什么都没写出 → 整行按「读不到」重新渲染，不留半截代码块。
            if (bashOutputSource === undefined) {
              toolContent.set(toolCallId, {
                truncatedUnavailableBytes: truncatedBytesForTerminalRow(row),
              });
            } else {
              toolContent.set(toolCallId, { bashOutputUnavailable: true });
            }
            yield* rerenderRow(
              row,
              rows,
              depth,
              toolContent,
              imageDataUrls,
              imageFailures,
              orphanSubagentNotes,
            );
            continue;
          }
          if (head) yield { text: head, continuation: false };
          if (tail) yield { text: tail, continuation: true };
        } else {
          // 首块可读：此后才写 head（含代码块开头），再逐块写正文。
          if (head) yield { text: head, continuation: false };
          for (;;) {
            yield { text: next.value, continuation: true };
            next = await stream.next();
            if (next.done) break;
          }
          if (next.value === "lost" || next.value === "growing") {
            // 部分正文已写出、代码块已开头：闭合并标注，不让后面的文档被吞进代码块。
            yield { text: `\n${STREAMED_ARTIFACT_FENCE}\n`, continuation: true };
            yield {
              text: `> ⚠ ${
                next.value === "growing"
                  ? labels.bashOutputStillRunning
                  : fill(labels.outputPartiallyLost, {})
              }`,
              continuation: false,
            };
          } else if (tail) {
            yield { text: tail, continuation: true };
          }
        }
      } else {
        yield { text: piece.markdown, continuation: false };
      }
      // 配对的子会话在 Agent 工具行之后展开（占位符机制只用于原件，见文件头）。
      if (row?.kind === "toolCall") {
        const subagent = subagentByAgentToolRowId.get(row.rowId);
        if (subagent) yield* expandSubagent(subagent, depth);
      }
    }
  }

  function* rerenderRow(
    row: ToolCallRow,
    rows: readonly ConversationRow[],
    depth: number,
    toolContent: ReadonlyMap<string, RenderedToolContent>,
    imageDataUrls: ReadonlyMap<string, string>,
    imageFailures: ReadonlyMap<string, ImageEmbedFailure>,
    orphanSubagentNotes: ReadonlyMap<number, string>,
  ): Generator<Draft, void, void> {
    // 复用逐行渲染器，只取这一行的那一片。
    // 修复原因：这片曾被标成「上一片的延续」，拼接时前面不空行也不换行。但重渲染只发生在
    // 「一个正文片都还没写出」的时候（首块就读不到），它前面是上一行的末尾，不是本行的 head——
    // 标成延续会把这一行的标题粘到上一段后面（「…选一个稳定的锚点。### 工具调用: Bash」），
    // 标题不再成其为标题；上一段若以代码围栏结尾，关闭围栏还会和标题同行，让代码块不闭合。
    // 这里产出的永远是独立的一片。
    const iter = renderConversationRows({
      rows,
      labels,
      depth,
      toolContent,
      imageDataUrls,
      imageFailures,
      orphanSubagentNotes,
    });
    for (const piece of iter) {
      if (piece.row === row) {
        yield { text: piece.markdown, continuation: false };
        return;
      }
    }
  }

  async function* expandSubagent(
    subagent: SubagentRow,
    depth: number,
  ): AsyncGenerator<Draft, void, void> {
    const childSessionId = subagent.childSessionId;
    if (!childSessionId) return;
    if (visitedSessionIds.has(childSessionId)) return; // 防环：同一子会话只展开一次
    visitedSessionIds.add(childSessionId);
    if (depth + 1 > SUBAGENT_MAX_DEPTH || expandedSessions >= SUBAGENT_MAX_SESSIONS) {
      yield { text: `> ${fill(labels.subagentOmitted, { sessionId: childSessionId })}`, continuation: false };
      return;
    }
    expandedSessions += 1;
    try {
      yield* collectSession(childSessionId, depth + 1);
    } catch (error) {
      // 单个子会话读不到不拖垮整份导出：在对应位置写明，继续。
      if (error instanceof ConversationExportCollectError || isRowsReadFailure(error)) {
        yield {
          text: `> ${fill(labels.subagentUnavailable, { sessionId: childSessionId })}`,
          continuation: false,
        };
        return;
      }
      throw error;
    }
  }

  // 最外层是唯一负责片段分隔的地方：行与行之间空一行，行内延续原样相接。
  let started = false;
  for await (const draft of collectSession(request.sessionId, 1)) {
    if (!draft.text) continue;
    if (started && !draft.continuation) yield "\n\n";
    yield draft.text;
    started = true;
  }
  // 文件以换行结尾（POSIX 文本文件惯例；末行恰好是流式原件时原件自身可能不以 \n 结束）。
  if (started) yield "\n";
}

/** 子会话行读取失败的形态：CLI 的 proto.* / fault.* 业务错误。AbortSignal 的中止不在此列。 */
function isRowsReadFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return false;
  return /^(proto|fault)\./u.test(error.message);
}
