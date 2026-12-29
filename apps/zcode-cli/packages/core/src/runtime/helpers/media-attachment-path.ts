import type {
  ModelInputMessage,
  ModelMessageContentBlock,
  ToolArtifactStorePort,
  ModelInputFormat,
} from "../deps.js";

export type PathProjectableMediaBlock = Extract<
  ModelMessageContentBlock,
  { type: "image" | "video" | "file" }
>;

export async function projectMessagesWithMediaAttachmentPaths(
  messages: ModelInputMessage[],
  artifactStore: ToolArtifactStorePort | undefined,
  options: {
    /** 这些块的路径写在它们自己的文字里，不再追加单独的路径行；`source.path` 照常解析。 */
    omitPathTextFor?: (block: PathProjectableMediaBlock) => boolean;
  } = {},
): Promise<ModelInputMessage[]> {
  let changed = false;
  const projected = await Promise.all(
    messages.map(async (message) => {
      if (!Array.isArray(message.content)) return message;

      const mediaBlocks = message.content.filter(isPathProjectableUserMedia);
      if (mediaBlocks.length === 0) return message;
      const paths = await Promise.all(
        mediaBlocks.map((block) => resolveMediaAttachmentPath(block, artifactStore)),
      );
      const pathByBlock = new Map<PathProjectableMediaBlock, string>();
      mediaBlocks.forEach((block, index) => {
        const path = paths[index];
        if (path) pathByBlock.set(block, path);
      });
      if (pathByBlock.size === 0) return message;

      changed = true;
      const content = message.content.map((block) => {
        if (!isPathProjectableUserMedia(block) || !pathByBlock.has(block)) {
          return cloneContentBlock(block);
        }
        return {
          ...block,
          source: { ...block.source!, path: pathByBlock.get(block)! },
        };
      });
      content.push(
        ...[...pathByBlock.entries()]
          .filter(([block]) => !options.omitPathTextFor?.(block))
          .map(([block, path]) => ({
            type: "text" as const,
            text: mediaSourceText(block, path),
          })),
      );
      return {
        ...message,
        cacheControl: message.cacheControl ? { ...message.cacheControl } : undefined,
        content,
        toolCalls: message.toolCalls?.map((toolCall) => ({ ...toolCall })),
      };
    }),
  );
  return changed ? projected : messages;
}

function isPathProjectableUserMedia(
  block: ModelMessageContentBlock,
): block is PathProjectableMediaBlock {
  // inline 只表示 provider-ready 媒体，不保证存在可重建的 durable artifact。
  // path 是可选增强；只有 artifact URI 或已有本地 path 才参与物化，避免阻断既有媒体发送。
  return (
    (block.type === "image" || block.type === "video" || block.type === "file") &&
    ((block.source?.kind === "inline" &&
      block.source.uri?.startsWith("zcode-artifact://") === true) ||
      (block.source?.kind === "local_file" && Boolean(block.source.path)))
  );
}

async function resolveMediaAttachmentPath(
  block: PathProjectableMediaBlock,
  artifactStore: ToolArtifactStorePort | undefined,
): Promise<string | undefined> {
  const source = block.source!;
  const mediaType = block.type;
  if (source.kind === "local_file" && source.path) return source.path;

  const uri = source.uri;
  if (!uri?.startsWith("zcode-artifact://") || !artifactStore?.ensureMediaAttachmentPath) {
    throw mediaAttachmentMaterializationError(mediaType, source.placeholder ?? uri ?? source.id);
  }
  try {
    // inline 的派生 path 不是会话事实，即使输入中意外残留旧 path，
    // 也必须通过 durable artifact URI 重新检查，缺失时由 store 重建。
    const result = await artifactStore.ensureMediaAttachmentPath({
      ...(block.type === "file" && block.name ? { fileName: block.name } : {}),
      mediaType: source.mimeType ?? block.mediaType,
      uri,
    });
    if (result.status === "unsupported") return undefined;
    if (!result.path.trim()) throw new Error("empty derived path");
    return result.path;
  } catch (error) {
    throw mediaAttachmentMaterializationError(mediaType, source.placeholder ?? uri, error);
  }
}

function mediaAttachmentMaterializationError(
  type: "image" | "video" | "file",
  label: string,
  cause?: unknown,
): Error {
  return new Error(`Unable to materialize ${type} attachment path: ${label}`, {
    cause: cause instanceof Error ? cause : undefined,
  });
}

function mediaSourceText(block: PathProjectableMediaBlock, path: string): string {
  // PDF 沿用独立的来源标签，合并后普通文件的路径投影仍使用 File。
  const isPdf =
    block.type === "file" &&
    block.mediaType.split(";", 1)[0]?.trim().toLowerCase() === "application/pdf";
  const label = isPdf ? "PDF" : { image: "Image", video: "Video", file: "File" }[block.type];
  return `[${label}: source: ${path}]`;
}

function cloneContentBlock(block: ModelMessageContentBlock): ModelMessageContentBlock {
  if (block.type === "image" || block.type === "video" || block.type === "file") {
    return { ...block, source: block.source ? { ...block.source } : undefined };
  }
  return { ...block };
}

/** 引用型适配器保留原件，不把不支持的二进制误当作模型已理解的原生媒体。 */
export function projectUnsupportedMediaAsReferences(
  messages: ModelInputMessage[],
  input: ModelInputFormat,
): ModelInputMessage[] {
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map((block) => {
        const reference =
          (block.type === "video" && !input.supportsVideo) ||
          (block.type === "image" && !input.supportsImage) ||
          (block.type === "file" &&
            (block.mediaType.startsWith("audio/") ||
              !input.supportsPdf ||
              block.mediaType !== "application/pdf"));
        if (
          !reference ||
          (block.type !== "image" && block.type !== "video" && block.type !== "file")
        )
          return block;
        const path = block.source?.path;
        const sourceUri = block.source?.uri ?? (block.type === "file" ? block.uri : undefined);
        const uri =
          sourceUri && /^(?:zcode-artifact|https?):/iu.test(sourceUri) ? sourceUri : undefined;
        const text = block.type === "file" ? block.text : undefined;
        if (!path && uri?.startsWith("zcode-artifact://"))
          throw new Error("Attachment original is unavailable for file-reference input");
        if (!path && !uri?.startsWith("https:") && !uri?.startsWith("http:") && !text) {
          throw new Error("Attachment original is unavailable for file-reference input");
        }
        return {
          type: "file" as const,
          mediaType: block.mediaType,
          ...(block.type === "file" && block.name ? { name: block.name } : {}),
          source: block.source,
          ...(uri ? { uri } : {}),
          text: [
            text,
            `[Unparsed attachment original: ${JSON.stringify({ mediaType: block.mediaType, path, uri })}]`,
          ]
            .filter(Boolean)
            .join("\n"),
        };
      }),
    };
  });
}
