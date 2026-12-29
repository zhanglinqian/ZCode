// Storage adapters - EventStore, ArtifactStore, MemoryStore implementations

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type {
  ImageAttachmentPathPrimeRequest,
  MediaAttachmentPathPrimeRequest,
  MediaAttachmentPathEnsureRequest,
  MediaAttachmentPathResult,
  ToolBinaryArtifactWriteRequest,
  ToolBinaryArtifactFileWriteRequest,
  ToolArtifactRangeReadRequest,
  ToolArtifactRangeReadResult,
  ToolArtifactStorePort,
  ToolArtifactReadRequest,
  ToolArtifactReadResult,
  ToolArtifactStatRequest,
  ToolArtifactStatResult,
  ToolArtifactWriteRequest,
  ToolArtifactWriteResult,
  ToolBinaryArtifactReadResult,
} from "@zcode/contracts";
import { maybeThrowStorageFsFault } from "./fs-fault-injection.js";

export * from "./session-store.js";
export * from "./session-data-files/index.js";

// 内存 event store 实现已下沉到 @zcode/contracts，
// 这里保持 `@zcode/adapters/storage` 的导出路径不变，避免调用方改 import。
export {
  InMemorySessionEventStore,
  createInMemorySessionEventStore,
  type InMemorySessionEventStoreOptions,
} from "@zcode/contracts";

export interface NodeToolArtifactStoreOptions {
  imageCacheRootDir: string;
  pdfCacheRootDir?: string;
  rootDir: string;
  videoCacheRootDir: string;
}

export class NodeToolArtifactStore implements ToolArtifactStorePort {
  private readonly imageCacheRootDir: string;
  private readonly pdfCacheRootDir: string;
  private readonly rootDir: string;
  private readonly videoCacheRootDir: string;
  private readonly mediaAttachmentPathFlights = new Map<
    string,
    Promise<MediaAttachmentPathResult>
  >();

  constructor(options: NodeToolArtifactStoreOptions) {
    this.imageCacheRootDir = options.imageCacheRootDir;
    this.rootDir = options.rootDir;
    this.pdfCacheRootDir = options.pdfCacheRootDir ?? join(dirname(options.rootDir), "pdf-cache");
    this.videoCacheRootDir = options.videoCacheRootDir;
  }

  async writeToolResultArtifact(
    request: ToolArtifactWriteRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactWriteResult> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Tool artifact write cancelled");
    }

    const contentType = request.contentType ?? "application/json";
    const digest = request.contentAddressed
      ? createHash("sha256").update(JSON.stringify([request.sessionId, contentType])).update(request.content).digest("hex")
      : undefined;
    const artifactId = `tool-result-${digest ?? randomUUID()}`;
    const extension = extensionForContentType(contentType);
    const sessionDir = join(this.rootDir, sanitizePathSegment(request.sessionId));
    const fileName = digest ? `${artifactId}${extension}` : `${sanitizePathSegment(String(request.toolCallId))}-${artifactId}${extension}`;
    const path = join(sessionDir, fileName);

    maybeThrowStorageFsFault({ operation: "mkdir", path: sessionDir });
    await mkdir(sessionDir, { recursive: true });
    maybeThrowStorageFsFault({ operation: "writeFile", path });
    if (digest) {
      // 先写独立临时文件再发布，读者不会看到并发写入的半份历史。
      try {
        const handle = await open(path, "r");
        await handle.close();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const temporaryPath = join(sessionDir, randomUUID());
        try {
          await writeFile(temporaryPath, request.content, { signal: options?.signal });
          await rename(temporaryPath, path);
        } finally {
          await unlink(temporaryPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          });
        }
      }
    } else {
      await writeFile(path, request.content, "utf8");
    }

    return {
      id: artifactId,
      uri: `zcode-artifact://${encodeURIComponent(request.sessionId)}/${encodeURIComponent(artifactId)}`,
      path,
      bytes: Buffer.byteLength(request.content, "utf8"),
      contentType,
      createdAt: new Date(),
    };
  }

  async writeToolResultBinaryArtifact(
    request: ToolBinaryArtifactWriteRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactWriteResult> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Tool binary artifact write cancelled");
    }

    const artifactId = `tool-result-${crypto.randomUUID()}`;
    const extension = normalizeArtifactExtension(
      request.extension ?? extensionForBinaryContentType(request.contentType),
    );
    const sessionDir = join(this.rootDir, sanitizePathSegment(request.sessionId));
    const fileName = `${sanitizePathSegment(String(request.toolCallId))}-${artifactId}${extension}`;
    const path = join(sessionDir, fileName);
    const content = Buffer.from(request.content);

    maybeThrowStorageFsFault({ operation: "mkdir", path: sessionDir });
    await mkdir(sessionDir, { recursive: true });
    maybeThrowStorageFsFault({ operation: "writeFile", path });
    await writeFile(path, content);

    return {
      id: artifactId,
      uri: `zcode-artifact://${encodeURIComponent(request.sessionId)}/${encodeURIComponent(artifactId)}`,
      path,
      bytes: content.byteLength,
      contentType: request.contentType,
      createdAt: new Date(),
    };
  }

  async writeToolResultBinaryArtifactFromFile(
    request: ToolBinaryArtifactFileWriteRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactWriteResult> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Tool binary artifact write cancelled");
    }
    if (!Number.isSafeInteger(request.totalBytes) || request.totalBytes < 0) {
      throw new Error(`Tool binary artifact size is invalid: ${request.totalBytes}`);
    }

    const sourceStat = await stat(request.path);
    if (!sourceStat.isFile() || sourceStat.size !== request.totalBytes) {
      throw new Error("Tool binary artifact source does not match the committed size");
    }
    const artifactId = `tool-result-${randomUUID()}`;
    const extension = normalizeArtifactExtension(
      request.extension ?? extensionForBinaryContentType(request.contentType),
    );
    const sessionDir = join(this.rootDir, sanitizePathSegment(request.sessionId));
    const mimeHex = Buffer.from(request.contentType, "utf8").toString("hex");
    const fileName = `${sanitizePathSegment(String(request.toolCallId))}-${artifactId}.raw-${mimeHex}${extension}`;
    const path = join(sessionDir, fileName);
    const temporaryPath = join(sessionDir, `${artifactId}.tmp-${randomUUID()}`);

    maybeThrowStorageFsFault({ operation: "mkdir", path: sessionDir });
    await mkdir(sessionDir, { recursive: true });
    try {
      maybeThrowStorageFsFault({ operation: "writeFile", path: temporaryPath });
      await copyFile(request.path, temporaryPath);
      options?.signal?.throwIfAborted();
      const copiedStat = await stat(temporaryPath);
      if (!copiedStat.isFile() || copiedStat.size !== request.totalBytes) {
        throw new Error("Tool binary artifact copy does not match the committed size");
      }
      maybeThrowStorageFsFault({ operation: "rename", path });
      await rename(temporaryPath, path);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }

    return {
      id: artifactId,
      uri: `zcode-artifact://${encodeURIComponent(request.sessionId)}/${encodeURIComponent(artifactId)}`,
      path,
      bytes: request.totalBytes,
      contentType: request.contentType,
      createdAt: new Date(),
    };
  }

  async readToolResultArtifact(
    request: ToolArtifactReadRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactReadResult> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Tool artifact read cancelled");
    }

    const { path, contentType, bytes } = await this.readArtifactFile(request.uri);
    const content = isTextArtifactContentType(contentType)
      ? bytes.toString("utf8")
      : bytes.toString("base64");
    return {
      uri: request.uri,
      path,
      content,
      bytes: bytes.byteLength,
      contentType,
    };
  }

  /**
   * 直接读取原始字节，供 v4 分块查询和查看器使用，避免编解码改变内容。
   * contentType 仍按文件名推断，仅作兜底。
   */
  async readToolResultBinaryArtifact(
    request: ToolArtifactReadRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolBinaryArtifactReadResult> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Tool artifact read cancelled");
    }
    const { path, contentType, bytes } = await this.readArtifactFile(request.uri);
    return { uri: request.uri, path, bytes: new Uint8Array(bytes), contentType };
  }

  /**
   * 定位 artifact 文件但不读取内容。uri → 会话目录里含 artifactId 的那个文件。
   * 整体读回与分块读共用这一份寻址，避免两处各判一次归属。
   */
  private async locateArtifactFile(
    uri: string,
  ): Promise<{ path: string; contentType: string; rawFile: boolean }> {
    const { artifactId, sessionId } = parseArtifactUri(uri);
    const sessionDir = join(this.rootDir, sanitizePathSegment(sessionId));
    const entries = await readdir(sessionDir);
    const fileName = entries.find((entry) => entry.includes(artifactId));
    if (!fileName) {
      throw new Error(`Tool artifact not found: ${uri}`);
    }
    return {
      path: join(sessionDir, fileName),
      contentType: contentTypeForFileName(fileName),
      rawFile: /\.raw-[0-9a-f]+(?:\.[a-z0-9]+)?$/iu.test(fileName),
    };
  }

  /** 整体读回：定位后把文件全部读入。分块读走 locateArtifactFile + readToolResultArtifactRange。 */
  private async readArtifactFile(
    uri: string,
  ): Promise<{ path: string; contentType: string; bytes: Buffer }> {
    const { path, contentType } = await this.locateArtifactFile(uri);
    return { path, contentType, bytes: await readFile(path) };
  }

  /**
   * 按偏移读取原件的一片。readArtifactFile 把整个文件读进内存，一个几十 MB 的 Bash 原件
   * 就会在会话导出时被整体加载；这里用 open + read 只取请求的字节区间。
   * offset 到达或越过末尾返回空块 + nextOffset:null，与读到尾同形态，不是错误。
   */
  async readToolResultArtifactRange(
    request: ToolArtifactRangeReadRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactRangeReadResult> {
    if (!Number.isSafeInteger(request.offset) || request.offset < 0) {
      throw new Error(`Tool artifact range offset must be a non-negative integer: ${request.offset}`);
    }
    if (!Number.isSafeInteger(request.limit) || request.limit <= 0) {
      throw new Error(`Tool artifact range limit must be a positive integer: ${request.limit}`);
    }
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Tool artifact read cancelled");
    }
    const { path, contentType } = await this.locateArtifactFile(request.uri);
    const handle = await open(path, "r");
    try {
      const totalBytes = (await handle.stat()).size;
      const start = Math.min(request.offset, totalBytes);
      const length = Math.min(request.limit, totalBytes - start);
      const bytes = Buffer.alloc(length);
      if (length > 0) {
        // 短读在读到文件末尾以外的区间时合法；循环直到读满或确实无更多字节。
        let readSoFar = 0;
        while (readSoFar < length) {
          options?.signal?.throwIfAborted();
          const { bytesRead } = await handle.read(bytes, readSoFar, length - readSoFar, start + readSoFar);
          if (bytesRead === 0) break;
          readSoFar += bytesRead;
        }
        if (readSoFar < length) {
          return {
            uri: request.uri,
            bytes: new Uint8Array(bytes.subarray(0, readSoFar)),
            contentType,
            totalBytes,
            nextOffset: null,
          };
        }
      }
      const end = start + length;
      return {
        uri: request.uri,
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        contentType,
        totalBytes,
        nextOffset: end < totalBytes ? end : null,
      };
    } finally {
      await handle.close();
    }
  }

  async statToolResultArtifact(
    request: ToolArtifactStatRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactStatResult> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Tool artifact stat cancelled");
    }
    const artifactFile = await this.locateArtifactFile(request.uri);
    const artifactStat = await stat(artifactFile.path);
    const dataUrlPayloadBytes = artifactFile.rawFile
      ? undefined
      : await readDataUrlPayloadBytes(artifactFile.path, artifactStat.size);
    return {
      uri: request.uri,
      bytes: artifactStat.size,
      contentType: artifactFile.contentType,
      path: artifactFile.path,
      mtimeMs: artifactStat.mtimeMs,
      ...(dataUrlPayloadBytes === undefined ? {} : { dataUrlPayloadBytes }),
      ...(artifactFile.rawFile ? { rawBytes: artifactStat.size } : {}),
    };
  }

  primeImageAttachmentPath(
    request: ImageAttachmentPathPrimeRequest,
  ): Promise<MediaAttachmentPathResult> {
    return this.primeMediaAttachmentPath(request);
  }

  primeMediaAttachmentPath(
    request: MediaAttachmentPathPrimeRequest,
  ): Promise<MediaAttachmentPathResult> {
    return this.runMediaAttachmentPathFlight(request.uri, () =>
      this.writeDerivedMediaAttachment(request.uri, request.mediaType, Buffer.from(request.bytes)),
    );
  }

  ensureMediaAttachmentPath(
    request: MediaAttachmentPathEnsureRequest,
  ): Promise<MediaAttachmentPathResult> {
    return this.runMediaAttachmentPathFlight(request.uri, async () => {
      const requestedPath = derivedMediaAttachmentPath(
        this.imageCacheRootDir,
        this.pdfCacheRootDir,
        this.videoCacheRootDir,
        request.uri,
        request.mediaType,
        request.fileName,
      );
      if (!requestedPath) return { status: "unsupported" };
      const artifactFile = await this.locateArtifactFile(request.uri);
      if (artifactFile.rawFile) {
        return this.writeDerivedMediaAttachmentFromFile(
          request.uri,
          artifactFile.path,
          requestedPath,
        );
      }
      const artifact = await this.readToolResultArtifact({ uri: request.uri });
      const decoded = decodeMediaDataUrlArtifact(
        artifact.content,
        request.uri,
        mediaKindForContentType(request.mediaType)!,
      );
      if (mediaKindForContentType(decoded.mediaType) === "pdf" && !isPdfBytes(decoded.bytes)) {
        throw new Error(`Media attachment artifact is not a PDF: ${request.uri}`);
      }
      return this.writeDerivedMediaAttachment(request.uri, decoded.mediaType, decoded.bytes);
    });
  }

  private async writeDerivedMediaAttachmentFromFile(
    uri: string,
    sourcePath: string,
    path: string,
  ): Promise<MediaAttachmentPathResult> {
    const sourceStat = await stat(sourcePath);
    if (!sourceStat.isFile()) throw new Error(`Media attachment artifact is not a file: ${uri}`);
    if (await isRegularFile(path)) {
      const [sourceHash, cacheHash] = await Promise.all([
        hashFile(sourcePath),
        hashFile(path),
      ]);
      if (sourceHash === cacheHash) return { status: "ready", path };
    }

    const temporaryPath = `${path}.tmp-${randomUUID()}`;
    maybeThrowStorageFsFault({ operation: "mkdir", path: dirname(path) });
    await mkdir(dirname(path), { recursive: true });
    try {
      maybeThrowStorageFsFault({ operation: "writeFile", path: temporaryPath });
      await copyFile(sourcePath, temporaryPath);
      const copiedStat = await stat(temporaryPath);
      if (!copiedStat.isFile() || copiedStat.size !== sourceStat.size) {
        throw new Error(`Media attachment copy is incomplete: ${uri}`);
      }
      maybeThrowStorageFsFault({ operation: "rename", path });
      await rename(temporaryPath, path);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
    return { status: "ready", path };
  }

  private runMediaAttachmentPathFlight(
    uri: string,
    materialize: () => Promise<MediaAttachmentPathResult>,
  ): Promise<MediaAttachmentPathResult> {
    const inFlight = this.mediaAttachmentPathFlights.get(uri);
    if (inFlight) return inFlight;

    // paste 落盘与紧随其后的发送会并发进入物化；URI 级 singleflight
    // 保证发送等待同一写任务，不会对同一派生媒体重复落盘。
    let flight!: Promise<MediaAttachmentPathResult>;
    flight = materialize().finally(() => {
      if (this.mediaAttachmentPathFlights.get(uri) === flight) {
        this.mediaAttachmentPathFlights.delete(uri);
      }
    });
    this.mediaAttachmentPathFlights.set(uri, flight);
    return flight;
  }

  private async writeDerivedMediaAttachment(
    uri: string,
    mediaType: string,
    bytes: Buffer,
  ): Promise<MediaAttachmentPathResult> {
    const path = derivedMediaAttachmentPath(
      this.imageCacheRootDir,
      this.pdfCacheRootDir,
      this.videoCacheRootDir,
      uri,
      mediaType,
    );
    // 既有媒体处理链可接收派生缓存无法命名的格式。
    // 派生 path 是增强信息，不支持该 MIME 时应跳过，不能阻断原 media/base64 请求。
    if (!path) return { status: "unsupported" };
    // 派生缓存可被工具修改；必须与本会话 durable 原件逐字节一致，不能以存在即有效。
    if (await isRegularFile(path) && (await readFile(path)).equals(bytes)) return { status: "ready", path };

    const sessionDir = dirname(path);
    const temporaryPath = `${path}.tmp-${randomUUID()}`;
    maybeThrowStorageFsFault({ operation: "mkdir", path: sessionDir });
    await mkdir(sessionDir, { recursive: true });
    try {
      maybeThrowStorageFsFault({ operation: "writeFile", path: temporaryPath });
      await writeFile(temporaryPath, bytes);
      maybeThrowStorageFsFault({ operation: "rename", path });
      await rename(temporaryPath, path);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
    return { status: "ready", path };
  }
}

export function createNodeToolArtifactStore(
  options: NodeToolArtifactStoreOptions,
): ToolArtifactStorePort {
  return new NodeToolArtifactStore(options);
}

function sanitizePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "unknown";
}

function extensionForContentType(contentType: string): string {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (mime) {
    case "text/plain":
      return ".txt";
    case "text/markdown":
      return ".md";
    case "application/json":
      return ".json";
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    case "application/pdf":
      return ".pdf";
    default:
      return ".json";
  }
}

function extensionForBinaryContentType(contentType: string): string {
  const extension = extensionForContentType(contentType);
  return extension === ".json" && !contentType.toLowerCase().includes("json") ? ".bin" : extension;
}

function normalizeArtifactExtension(extension: string): string {
  const withDot = extension.startsWith(".") ? extension : `.${extension}`;
  const sanitized = withDot
    .replace(/[^a-zA-Z0-9.]/g, "")
    .slice(0, 16)
    .toLowerCase();
  return /^\.[a-z0-9]+$/.test(sanitized) ? sanitized : ".bin";
}

function contentTypeForFileName(fileName: string): string {
  const rawMime = /\.raw-([0-9a-f]+)(?:\.[a-z0-9]+)?$/iu.exec(fileName)?.[1];
  if (rawMime && rawMime.length % 2 === 0) {
    const contentType = Buffer.from(rawMime, "hex").toString("utf8");
    if (/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(?:;[ -~]*)?$/iu.test(contentType)) {
      return contentType;
    }
  }
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".txt")) return "text/plain";
  if (lower.endsWith(".md")) return "text/markdown";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".docx")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (lower.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (lower.endsWith(".pptx")) return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (lower.endsWith(".doc")) return "application/msword";
  if (lower.endsWith(".xls")) return "application/vnd.ms-excel";
  if (lower.endsWith(".ppt")) return "application/vnd.ms-powerpoint";
  if (lower.endsWith(".bin")) return "application/octet-stream";
  // dwf 产物按原扩展名落盘（`extension` 入参），推断表补齐它们。文本类给 text/*
  // （utf8 读回正确），办公文件与 svg 之外的未知二进制一律 octet-stream——**绝不**再让一个
  // 不认识的扩展名落到 application/json 走 utf8（那正是读回损坏的根因）。
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  // 文本写入的默认扩展名就是 .json（extensionForContentType 的 default），所以既有文件全部
  // 落在上面的分支里；到这里的只有按原扩展名落盘的二进制产物（.xlsx / .docx / .pptx …）。
  if (lower.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function isTextArtifactContentType(contentType: string): boolean {
  return contentType === "application/json" || contentType.startsWith("text/");
}

function isPdfBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

type DerivedMediaKind = "image" | "video" | "pdf" | "file";

function derivedMediaAttachmentPath(
  imageCacheRootDir: string,
  pdfCacheRootDir: string,
  videoCacheRootDir: string,
  uri: string,
  mediaType: string,
  fileName?: string,
): string | undefined {
  const { sessionId } = parseArtifactUri(uri);
  const kind = mediaKindForContentType(mediaType);
  const extension = extensionForFileName(fileName) ?? extensionForDerivedMediaContentType(mediaType);
  if (!kind || !extension) return undefined;
  const cacheRootDir =
    kind === "image" ? imageCacheRootDir : kind === "video" ? videoCacheRootDir : kind === "pdf" ? pdfCacheRootDir : join(dirname(pdfCacheRootDir), "attachment-cache");
  const uriHash = createHash("sha256").update(uri).digest("hex").slice(0, 32);
  return join(cacheRootDir, sanitizePathSegment(sessionId), `${kind}-${uriHash}${extension}`);
}

function mediaKindForContentType(mediaType: string): DerivedMediaKind | undefined {
  const normalized = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized.startsWith("image/")) return "image";
  if (normalized.startsWith("video/")) return "video";
  if (normalized === "application/pdf") return "pdf";
  if (/^(?:audio|application|text)\/[a-z0-9.+-]+$/u.test(normalized)) return "file";
  return undefined;
}

function extensionForDerivedMediaContentType(mediaType: string): string | undefined {
  const normalized = mediaType.split(";")[0]?.trim().toLowerCase();
  switch (normalized) {
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    case "video/mp4":
      return ".mp4";
    case "video/quicktime":
      return ".mov";
    case "video/webm":
      return ".webm";
    case "video/x-matroska":
      return ".mkv";
    case "video/x-m4v":
      return ".m4v";
    case "video/x-msvideo":
      return ".avi";
    case "application/pdf":
      return ".pdf";
    case "audio/wav":
    case "audio/x-wav":
      return ".wav";
    case "audio/mpeg":
      return ".mp3";
    case "audio/mp4":
      return ".m4a";
    case "audio/ogg":
      return ".ogg";
    case "audio/flac":
      return ".flac";
    default:
      return mediaKindForContentType(mediaType) === "file" ? ".bin" : undefined;
  }
}

function decodeMediaDataUrlArtifact(
  content: string,
  uri: string,
  expectedKind: DerivedMediaKind,
): { bytes: Buffer; mediaType: string } {
  const commaIndex = content.indexOf(",");
  const headerParts =
    content.slice(0, "data:".length).toLowerCase() === "data:" && commaIndex >= 0
      ? content.slice("data:".length, commaIndex).split(";")
      : [];
  const mediaType = headerParts.shift()?.trim();
  if (
    mediaKindForContentType(mediaType ?? "") !== expectedKind ||
    headerParts.at(-1)?.trim().toLowerCase() !== "base64" ||
    commaIndex < 0
  ) {
    throw new Error(`Media attachment artifact is not a base64 ${expectedKind} data URL: ${uri}`);
  }
  const bytes = Buffer.from(content.slice(commaIndex + 1), "base64");
  if (bytes.byteLength === 0) {
    throw new Error(`Media attachment artifact is empty: ${uri}`);
  }
  return { bytes, mediaType: mediaType! };
}

function extensionForFileName(fileName: string | undefined): string | undefined {
  if (!fileName) return undefined;
  const match = /\.([a-z0-9]{1,12})$/iu.exec(fileName);
  return match ? `.${match[1]!.toLowerCase()}` : undefined;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function parseArtifactUri(uri: string): { artifactId: string; sessionId: string } {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch (error) {
    throw new Error(`Invalid tool artifact URI: ${uri}`, {
      cause: error instanceof Error ? error : undefined,
    });
  }

  if (parsed.protocol !== "zcode-artifact:") {
    throw new Error(`Unsupported tool artifact URI: ${uri}`);
  }

  const sessionId = decodeURIComponent(parsed.hostname);
  const artifactId = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  if (!sessionId || !artifactId) {
    throw new Error(`Invalid tool artifact URI: ${uri}`);
  }

  return { artifactId, sessionId };
}
export * from "./workspace-hook-trust-store.js";

/** data URL 头部（`data:<mime>;base64,`）的最大读取长度；MIME 不会超过这个长度。 */
const DATA_URL_HEADER_MAX_BYTES = 512;
const DATA_URL_PREFIX = "data:";
const DATA_URL_BASE64_SUFFIX = ";base64";
const BASE64_QUANTUM_CHARS = 4;
const BASE64_QUANTUM_BYTES = 3;

/**
 * 只读头部与最后 2 个字节，按 base64 长度换算 data URL payload 的解码字节数，不加载正文。
 * Share 预检会并发 stat 多个附件；整段读入会让大附件同时占用内存。内容不是 base64 data URL 时返回 undefined。
 */
async function readDataUrlPayloadBytes(path: string, size: number): Promise<number | undefined> {
  const handle = await open(path, "r");
  try {
    const head = Buffer.alloc(Math.min(size, DATA_URL_HEADER_MAX_BYTES));
    await handle.read(head, 0, head.length, 0);
    const headText = head.toString("latin1");
    const commaIndex = headText.indexOf(",");
    const header = commaIndex >= 0 ? headText.slice(0, commaIndex).toLowerCase() : "";
    const payloadLength = size - commaIndex - 1;
    if (
      !header.startsWith(DATA_URL_PREFIX) ||
      !header.endsWith(DATA_URL_BASE64_SUFFIX) ||
      payloadLength % BASE64_QUANTUM_CHARS !== 0
    ) {
      return undefined;
    }
    const tail = Buffer.alloc(Math.min(payloadLength, 2));
    await handle.read(tail, 0, tail.length, size - tail.length);
    const padding = tail.toString("latin1").split("").filter((char) => char === "=").length;
    return (payloadLength / BASE64_QUANTUM_CHARS) * BASE64_QUANTUM_BYTES - padding;
  } finally {
    await handle.close();
  }
}
