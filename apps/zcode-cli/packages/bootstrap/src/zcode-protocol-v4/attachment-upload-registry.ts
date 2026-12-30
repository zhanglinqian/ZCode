import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  PROTOCOL_V4_LIMITS,
  type V4AttachmentBeginParams,
  type V4AttachmentBeginResult,
  type V4AttachmentChunkParams,
  type V4AttachmentChunkResult,
  type V4AttachmentCommitParams,
  type V4AttachmentCommitResult,
} from "@zcode/shared/zcode-protocol-v4";

interface UploadMetadata {
  fileName: string;
  mime: string;
  purpose: V4AttachmentBeginParams["purpose"];
  totalBytes: number;
  totalChunks: number;
  checksum: string;
}

interface StagedUpload {
  key: string;
  connectionId: string;
  sessionId: string;
  uploadId: string;
  metadata: UploadMetadata;
  path: string;
  chunkDigests: string[];
  receivedBytes: number;
  expiresAt: number;
  commitPromise: Promise<V4AttachmentCommitResult> | null;
  closing: boolean;
  chunkQueue: Promise<void>;
}

interface CommittedUpload {
  connectionId: string;
  sessionId: string;
  uploadId: string;
  metadata: UploadMetadata;
  nextChunkIndex: number;
  ref: string;
  expiresAt: number;
}

export interface AttachmentUploadRegistryOptions {
  now: () => number;
  stagingRootDir?: string;
  putSessionAttachment: (
    sessionId: string,
    input: { fileName: string; mime: string; bytes: Uint8Array },
  ) => Promise<{ ref: string }>;
  putSessionAttachmentFromFile?: (
    sessionId: string,
    input: { fileName: string; mime: string; path: string; totalBytes: number },
  ) => Promise<{ ref: string }>;
}

function uploadKey(connectionId: string, sessionId: string, uploadId: string): string {
  return `${connectionId}\0${sessionId}\0${uploadId}`;
}

function metadataOf(params: V4AttachmentBeginParams): UploadMetadata {
  return {
    fileName: params.fileName,
    mime: params.mime,
    purpose: params.purpose,
    totalBytes: params.totalBytes,
    totalChunks: params.totalChunks,
    checksum: params.checksum,
  };
}

function sameMetadata(left: UploadMetadata, right: UploadMetadata): boolean {
  return (
    left.fileName === right.fileName &&
    left.mime === right.mime &&
    left.purpose === right.purpose &&
    left.totalBytes === right.totalBytes &&
    left.totalChunks === right.totalChunks &&
    left.checksum === right.checksum
  );
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function byteLimitFor(params: V4AttachmentBeginParams): number {
  return params.purpose === "paired-composer"
    ? PROTOCOL_V4_LIMITS.pairedComposerAttachmentMaxBytes
    : PROTOCOL_V4_LIMITS.attachmentMaxBytes;
}

function chunkLimitFor(params: V4AttachmentBeginParams): number {
  return params.purpose === "paired-composer"
    ? PROTOCOL_V4_LIMITS.pairedComposerAttachmentUploadMaxChunks
    : PROTOCOL_V4_LIMITS.attachmentUploadMaxChunks;
}

/** 进程 staging 目录内的属主 pid 标记文件名。 */
const PROCESS_PID_FILE_NAME = "pid";

/** 读取其他进程 staging 目录的属主 pid；标记缺失或内容非法时返回 null。 */
async function readStaleOwnerPid(dir: string): Promise<number | null> {
  const raw = await readFile(join(dir, PROCESS_PID_FILE_NAME), "utf8").catch(() => null);
  if (raw === null) return null;
  const pid = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/**
 * 探测属主进程是否存活。kill(pid, 0) 无副作用：
 * ESRCH = 进程已退出；EPERM = 存在但无权限（同样视为存活）。
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * CLI 进程内 attachment staging 权威表。
 *
 * 默认事务保持 20MiB；paired composer 使用专属 100MiB 上限。两种事务都落磁盘 staging，
 * commit 前不把整份附件保留在内存。paired composer 原始文件由 session artifact adapter 从
 * staging 路径原子写入，不创建 4/3 大小的 data URL 副本。
 */
export class AttachmentUploadRegistry {
  private readonly staged = new Map<string, StagedUpload>();
  private readonly committed = new Map<string, CommittedUpload>();
  private readonly stagingRootDir: string;
  private readonly processStagingDir: string;
  private readonly ready: Promise<void>;
  private stagedBytes = 0;
  private defaultStagedBytes = 0;

  constructor(private readonly options: AttachmentUploadRegistryOptions) {
    this.stagingRootDir = options.stagingRootDir ?? join(tmpdir(), "zcode-v4-attachment-upload");
    this.processStagingDir = join(
      this.stagingRootDir,
      `process-${process.pid}-${randomUUID()}`,
    );
    this.ready = this.prepareStagingDirectory();
  }

  async begin(params: V4AttachmentBeginParams): Promise<V4AttachmentBeginResult> {
    await this.ready;
    await this.pruneExpired();
    const key = uploadKey(params.connectionId, params.sessionId, params.uploadId);
    const metadata = metadataOf(params);
    const committed = this.committed.get(key);
    if (committed) {
      if (!sameMetadata(committed.metadata, metadata)) {
        throw new Error("fault.attachment.beginConflict");
      }
      return {
        uploadId: params.uploadId,
        state: "committed",
        nextChunkIndex: committed.nextChunkIndex,
        ref: committed.ref,
      };
    }
    const existing = this.staged.get(key);
    if (existing?.closing) throw new Error("fault.attachment.uploadNotFound");
    if (existing) {
      if (!sameMetadata(existing.metadata, metadata)) {
        throw new Error("fault.attachment.beginConflict");
      }
      existing.expiresAt = this.options.now() + PROTOCOL_V4_LIMITS.attachmentUploadTtlMs;
      return {
        uploadId: params.uploadId,
        state: "staging",
        nextChunkIndex: existing.chunkDigests.length,
      };
    }
    if (this.staged.size >= PROTOCOL_V4_LIMITS.attachmentUploadMaxConcurrent) {
      throw new Error("fault.attachment.tooManyUploads");
    }
    if (params.totalBytes > byteLimitFor(params) || params.totalChunks > chunkLimitFor(params)) {
      throw new Error("fault.attachment.payloadTooLarge");
    }
    if (
      params.totalChunks > 0 &&
      params.totalBytes > params.totalChunks * PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes
    ) {
      throw new Error("fault.attachment.chunkCountInsufficient");
    }
    const path = join(this.processStagingDir, `${createHash("sha256").update(key).digest("hex")}.part`);
    await appendFile(path, new Uint8Array(0));
    this.staged.set(key, {
      key,
      connectionId: params.connectionId,
      sessionId: params.sessionId,
      uploadId: params.uploadId,
      metadata,
      path,
      chunkDigests: [],
      receivedBytes: 0,
      expiresAt: this.options.now() + PROTOCOL_V4_LIMITS.attachmentUploadTtlMs,
      commitPromise: null,
      closing: false,
      chunkQueue: Promise.resolve(),
    });
    return { uploadId: params.uploadId, state: "staging", nextChunkIndex: 0 };
  }

  async chunk(params: V4AttachmentChunkParams): Promise<V4AttachmentChunkResult> {
    await this.ready;
    await this.pruneExpired();
    const key = uploadKey(params.connectionId, params.sessionId, params.uploadId);
    const upload = this.staged.get(key);
    if (!upload || upload.closing) throw new Error("fault.attachment.uploadNotFound");

    const previousChunk = upload.chunkQueue;
    let releaseChunk!: () => void;
    upload.chunkQueue = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    await previousChunk;
    try {
      if (upload.closing) throw new Error("fault.attachment.uploadNotFound");
      if (upload.commitPromise) throw new Error("fault.attachment.commitInProgress");
      const bytes = new Uint8Array(Buffer.from(params.dataBase64, "base64"));
      if (bytes.byteLength === 0) throw new Error("fault.attachment.emptyChunk");
      if (bytes.byteLength > PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes) {
        throw new Error("fault.attachment.chunkTooLarge");
      }
      const digest = sha256(bytes);
      if (params.chunkIndex < upload.chunkDigests.length) {
        if (upload.chunkDigests[params.chunkIndex] !== digest) {
          throw new Error("fault.attachment.chunkConflict");
        }
        return { uploadId: params.uploadId, nextChunkIndex: upload.chunkDigests.length };
      }
      if (params.chunkIndex > upload.chunkDigests.length) {
        throw new Error("fault.attachment.chunkGap");
      }
      if (params.chunkIndex >= upload.metadata.totalChunks) {
        throw new Error("fault.attachment.tooManyChunks");
      }
      if (upload.receivedBytes + bytes.byteLength > upload.metadata.totalBytes) {
        throw new Error("fault.attachment.totalBytesExceeded");
      }
      if (
        this.stagedBytes + bytes.byteLength >
        PROTOCOL_V4_LIMITS.pairedComposerAttachmentUploadMaxStagedBytes
      ) {
        throw new Error("fault.attachment.stagingCapacityExceeded");
      }
      if (
        upload.metadata.purpose !== "paired-composer" &&
        this.defaultStagedBytes + bytes.byteLength >
        PROTOCOL_V4_LIMITS.attachmentUploadMaxStagedBytes
      ) {
        throw new Error("fault.attachment.stagingCapacityExceeded");
      }
      await appendFile(upload.path, bytes);
      upload.chunkDigests.push(digest);
      upload.receivedBytes += bytes.byteLength;
      upload.expiresAt = this.options.now() + PROTOCOL_V4_LIMITS.attachmentUploadTtlMs;
      this.stagedBytes += bytes.byteLength;
      if (upload.metadata.purpose !== "paired-composer") {
        this.defaultStagedBytes += bytes.byteLength;
      }
      await utimes(this.processStagingDir, new Date(this.options.now()), new Date(this.options.now()));
      return { uploadId: params.uploadId, nextChunkIndex: upload.chunkDigests.length };
    } finally {
      releaseChunk();
    }
  }

  async commit(params: V4AttachmentCommitParams): Promise<V4AttachmentCommitResult> {
    await this.ready;
    await this.pruneExpired();
    const key = uploadKey(params.connectionId, params.sessionId, params.uploadId);
    const committed = this.committed.get(key);
    if (committed) return { ref: committed.ref };
    const upload = this.staged.get(key);
    if (!upload || upload.closing) throw new Error("fault.attachment.uploadNotFound");
    if (upload.commitPromise) return upload.commitPromise;
    const promise = upload.chunkQueue.then(() => this.commitStaged(upload));
    upload.commitPromise = promise;
    try {
      return await promise;
    } catch (error) {
      if (this.staged.get(key) === upload) upload.commitPromise = null;
      throw error;
    }
  }

  async abort(params: V4AttachmentCommitParams): Promise<void> {
    await this.ready;
    await this.pruneExpired();
    const key = uploadKey(params.connectionId, params.sessionId, params.uploadId);
    const upload = this.staged.get(key);
    if (upload?.commitPromise) {
      await upload.commitPromise;
      return;
    }
    if (upload) {
      upload.closing = true;
      await upload.chunkQueue;
    }
    await this.deleteStaged(key);
  }

  clearConnection(connectionId: string): void {
    this.clearWhere((upload) => upload.connectionId === connectionId);
    for (const [key, upload] of this.committed) {
      if (upload.connectionId === connectionId) this.committed.delete(key);
    }
  }

  clearSession(sessionId: string): void {
    this.clearWhere((upload) => upload.sessionId === sessionId);
    for (const [key, upload] of this.committed) {
      if (upload.sessionId === sessionId) this.committed.delete(key);
    }
  }

  clear(): void {
    this.clearWhere(() => true);
    this.committed.clear();
  }

  async close(): Promise<void> {
    const commits = [...this.staged.values()]
      .map((upload) => upload.commitPromise)
      .filter((promise): promise is Promise<V4AttachmentCommitResult> => promise !== null);
    const writes = [...this.staged.values()].map((upload) => upload.chunkQueue);
    await Promise.allSettled([...commits, ...writes]);
    this.staged.clear();
    this.committed.clear();
    this.stagedBytes = 0;
    this.defaultStagedBytes = 0;
    await rm(this.processStagingDir, { recursive: true, force: true });
  }

  async pruneExpired(): Promise<void> {
    const now = this.options.now();
    const expired = [...this.staged.values()].filter(
      (upload) => upload.expiresAt <= now && upload.commitPromise === null,
    );
    for (const upload of expired) {
      upload.closing = true;
      await upload.chunkQueue;
      if (upload.expiresAt <= this.options.now() && upload.commitPromise === null) {
        await this.deleteStaged(upload.key);
      } else if (this.staged.get(upload.key) === upload) {
        upload.closing = false;
      }
    }
    for (const [key, upload] of this.committed) {
      if (upload.expiresAt <= now) this.committed.delete(key);
    }
  }

  private async prepareStagingDirectory(): Promise<void> {
    await mkdir(this.stagingRootDir, { recursive: true });
    await mkdir(this.processStagingDir, { recursive: true });
    // 进程内写 pid 标记：目录清理方据此判断属主进程是否存活。
    // 背景（2026-12-30 真机踩坑）：清理只看目录 mtime，长期空闲但存活的 CLI 会话目录
    // 被新启动的 CLI 进程误删，旧会话再发附件时报 ENOENT（attachmentBeginV4 失败）。
    await writeFile(join(this.processStagingDir, PROCESS_PID_FILE_NAME), String(process.pid), "utf8");
    const now = this.options.now();
    const entries = await readdir(this.stagingRootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("process-") || entry.name === basename(this.processStagingDir)) {
        continue;
      }
      const stalePath = join(this.stagingRootDir, entry.name);
      const info = await stat(stalePath).catch(() => null);
      if (!info || now - info.mtimeMs < PROTOCOL_V4_LIMITS.attachmentUploadTtlMs) {
        continue;
      }
      // 属主进程仍存活（含无权限探测到 EPERM 的情形）时绝不删除；
      // 只有 pid 标记缺失（历史目录）或进程已退出才按 TTL 清理。
      const ownerPid = await readStaleOwnerPid(stalePath);
      if (ownerPid !== null && isProcessAlive(ownerPid)) {
        continue;
      }
      await rm(stalePath, { recursive: true, force: true });
    }
  }

  private async commitStaged(upload: StagedUpload): Promise<V4AttachmentCommitResult> {
    if (
      upload.chunkDigests.length !== upload.metadata.totalChunks ||
      upload.receivedBytes !== upload.metadata.totalBytes
    ) {
      throw new Error("fault.attachment.uploadIncomplete");
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(upload.path)) hash.update(chunk);
    if (`sha256:${hash.digest("hex")}` !== upload.metadata.checksum) {
      throw new Error("fault.attachment.checksumMismatch");
    }

    let result: { ref: string };
    if (upload.metadata.purpose === "paired-composer") {
      if (!this.options.putSessionAttachmentFromFile) {
        throw new Error("fault.attachment.fileStoreUnsupported");
      }
      result = await this.options.putSessionAttachmentFromFile(upload.sessionId, {
        fileName: upload.metadata.fileName,
        mime: upload.metadata.mime,
        path: upload.path,
        totalBytes: upload.metadata.totalBytes,
      });
    } else {
      const bytes = new Uint8Array(await readFile(upload.path));
      result = await this.options.putSessionAttachment(upload.sessionId, {
        fileName: upload.metadata.fileName,
        mime: upload.metadata.mime,
        bytes,
      });
    }

    if (this.staged.get(upload.key) === upload) await this.deleteStaged(upload.key, true);
    this.committed.set(upload.key, {
      connectionId: upload.connectionId,
      sessionId: upload.sessionId,
      uploadId: upload.uploadId,
      metadata: upload.metadata,
      nextChunkIndex: upload.chunkDigests.length,
      ref: result.ref,
      expiresAt: this.options.now() + PROTOCOL_V4_LIMITS.attachmentUploadTtlMs,
    });
    return { ref: result.ref };
  }

  private async deleteStaged(key: string, force = false): Promise<void> {
    const upload = this.staged.get(key);
    if (!upload || (upload.commitPromise && !force)) return;
    this.staged.delete(key);
    this.stagedBytes -= upload.receivedBytes;
    if (upload.metadata.purpose !== "paired-composer") {
      this.defaultStagedBytes -= upload.receivedBytes;
    }
    await rm(upload.path, { force: true });
  }

  private clearWhere(predicate: (upload: StagedUpload) => boolean): void {
    for (const [key, upload] of this.staged) {
      if (!predicate(upload)) continue;
      upload.closing = true;
      void upload.chunkQueue
        .catch(() => undefined)
        .then(() => upload.commitPromise?.catch(() => undefined))
        .then(() => this.deleteStaged(key, true));
    }
  }
}
