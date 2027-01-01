import { traceContextToLogContext } from "../deps.js";
import type {
  Logger,
  ModelInputMessage,
  ModelMessageContent,
  ModelMessageContentBlock,
  TraceContext,
} from "../deps.js";
import {
  officialCuaImageRefIndexesForUnavailableMedia,
  officialCuaRasterUnavailableBlock,
} from "./official-cua-media.js";

const MAX_COMPACT_FILE_TEXT_CHARS = 8000;

export interface CompactMediaSummaryProjection {
  messages: ModelInputMessage[];
  strippedMediaCount: number;
  strippedMediaBytes: number;
}

export function projectCompactMediaForSummary(
  messages: readonly ModelInputMessage[],
): CompactMediaSummaryProjection {
  let strippedMediaCount = 0;
  let strippedMediaBytes = 0;
  const projectedMessages = messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((block) => {
      const projected = compactSummaryBlock(block);
      if (!projected) return cloneCompactBlock(block);
      changed = true;
      strippedMediaCount++;
      strippedMediaBytes += projected.bytes;
      return { type: "text" as const, text: projected.text };
    });
    if (!changed) return message;
    return {
      ...message,
      cacheControl: message.cacheControl ? { ...message.cacheControl } : undefined,
      content,
      toolCalls: message.toolCalls?.map((toolCall) => ({ ...toolCall })),
    };
  });
  return { messages: projectedMessages, strippedMediaCount, strippedMediaBytes };
}

export function logCompactMediaSummaryProjection(
  logger: Logger | undefined,
  traceContext: TraceContext,
  projection: CompactMediaSummaryProjection,
): void {
  if (projection.strippedMediaCount === 0) return;
  logger?.debug("Compact summary media payloads replaced with attachment descriptions", {
    ...traceContextToLogContext(traceContext),
    event: "compact.request.media_summary_projection",
    module: "core.runtime",
    strippedMediaBytes: projection.strippedMediaBytes,
    strippedMediaCount: projection.strippedMediaCount,
    status: "completed",
  });
}

function compactSummaryBlock(block: ModelMessageContentBlock):
  | { text: string; bytes: number }
  | undefined {
  if (block.type === "image" || block.type === "video") {
    return {
      text: attachmentSummaryText(
        block.mediaType,
        undefined,
        block.source?.sizeBytes ?? mediaPayloadBytes(block.dataUrl),
      ),
      bytes: block.source?.sizeBytes ?? mediaPayloadBytes(block.dataUrl),
    };
  }
  if (block.type !== "file") return undefined;
  const descriptor = attachmentSummaryText(
    block.mediaType,
    block.name,
    block.source?.sizeBytes ?? (block.dataUrl ? mediaPayloadBytes(block.dataUrl) : undefined),
  );
  return {
    text: block.text ? `${compactFilePreview(block.text)}\n${descriptor}` : descriptor,
    bytes: block.dataUrl ? block.source?.sizeBytes ?? mediaPayloadBytes(block.dataUrl) : 0,
  };
}

function compactFilePreview(text: string): string {
  if (text.length <= MAX_COMPACT_FILE_TEXT_CHARS) return text;
  const half = Math.floor(MAX_COMPACT_FILE_TEXT_CHARS / 2);
  return `${text.slice(0, half)}\n[Attachment text preview truncated for compact summary.]\n${text.slice(-half)}`;
}

function attachmentSummaryText(
  mediaType: string,
  name: string | undefined,
  sizeBytes: number | undefined,
): string {
  const details = [mediaType, name, sizeBytes === undefined ? undefined : formatCompactMediaSize(sizeBytes)]
    .filter(Boolean)
    .join(" · ");
  return `[Attached ${details || "media"}; original media omitted from compact summary.]`;
}

function mediaPayloadBytes(dataUrl: string): number {
  const payload = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

function formatCompactMediaSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = units[0]!;
  for (let index = 1; value >= 1024 && index < units.length; index++) {
    value /= 1024;
    unit = units[index]!;
  }
  return `${value.toFixed(1).replace(/\.0$/u, "")}${unit}`;
}

export interface CompactMediaPlaceholderProjection {
  messages: ModelInputMessage[];
  replacedMediaCount: number;
}

export function projectCompactMediaForRetry(
  messages: readonly ModelInputMessage[],
): CompactMediaPlaceholderProjection {
  let replacedMediaCount = 0;
  const projectedMessages = messages.map((message) => {
    const projectedContent = projectCompactContent(message.content);
    replacedMediaCount += projectedContent.replacedMediaCount;
    if (projectedContent.replacedMediaCount === 0) return message;

    return {
      ...message,
      cacheControl: message.cacheControl ? { ...message.cacheControl } : undefined,
      content: projectedContent.content,
      toolCalls: message.toolCalls?.map((toolCall) => ({ ...toolCall })),
    };
  });

  return {
    messages: projectedMessages,
    replacedMediaCount,
  };
}

export function logCompactMediaRetryProjection(
  logger: Logger | undefined,
  traceContext: TraceContext,
  projection: CompactMediaPlaceholderProjection,
): void {
  if (projection.replacedMediaCount === 0) return;
  logger?.debug("Compact request media replaced with placeholders", {
    ...traceContextToLogContext(traceContext),
    event: "compact.request.media_placeholder_projection",
    module: "core.runtime",
    replacedMediaCount: projection.replacedMediaCount,
    status: "completed",
  });
}

function projectCompactContent(content: ModelMessageContent): {
  content: ModelMessageContent;
  replacedMediaCount: number;
} {
  if (!Array.isArray(content)) {
    return { content, replacedMediaCount: 0 };
  }

  const replacedIndexes = new Set<number>();
  const projectedBlocks = content.map((block, blockIndex) => {
    const projectedBlock = projectCompactBlock(block);
    if (projectedBlock.replaced) replacedIndexes.add(blockIndex);
    return projectedBlock.block;
  });

  const imageRefIndexes = officialCuaImageRefIndexesForUnavailableMedia(content, replacedIndexes);
  for (const imageRefIndex of imageRefIndexes) {
    projectedBlocks[imageRefIndex - 1] = officialCuaRasterUnavailableBlock();
    projectedBlocks[imageRefIndex] = { type: "text", text: "" };
  }

  return {
    content: replacedIndexes.size > 0 ? projectedBlocks : content,
    replacedMediaCount: replacedIndexes.size,
  };
}

function projectCompactBlock(block: ModelMessageContentBlock): {
  block: ModelMessageContentBlock;
  replaced: boolean;
} {
  if (block.type === "image") {
    return { block: compactPlaceholderBlock("[image]"), replaced: true };
  }
  // video 与 image/document 同语义：retry 媒体瘦身漏掉 video 会让大体积 base64
  // 原样穿过 retry 请求，违背占位投影的目的。
  if (block.type === "video") {
    return { block: compactPlaceholderBlock("[video]"), replaced: true };
  }
  if (block.type === "file" && isCompactDocumentMedia(block)) {
    return { block: compactPlaceholderBlock("[document]"), replaced: true };
  }
  return { block: cloneCompactBlock(block), replaced: false };
}

function isCompactDocumentMedia(
  block: Extract<ModelMessageContentBlock, { type: "file" }>,
): boolean {
  if (block.text !== undefined && block.text.length > 0) return false;
  return Boolean(block.dataUrl || block.uri);
}

function compactPlaceholderBlock(
  text: "[document]" | "[image]" | "[video]",
): ModelMessageContentBlock {
  return { type: "text", text };
}

function cloneCompactBlock(block: ModelMessageContentBlock): ModelMessageContentBlock {
  if ("source" in block && block.source) {
    return { ...block, source: { ...block.source } };
  }
  return { ...block };
}
