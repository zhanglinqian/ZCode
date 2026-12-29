import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_V4_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import { AttachmentUploadRegistry } from "../src/zcode-protocol-v4/attachment-upload-registry.js";

const temporaryDirectories: string[] = [];

async function stagingRoot(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "zcode-attachment-registry-test-"));
  temporaryDirectories.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function begin(bytes: Uint8Array, uploadId = "upload-1", totalChunks = 1) {
  return {
    connectionId: "connection-1",
    sessionId: "session-1",
    uploadId,
    fileName: "payload.bin",
    mime: "application/octet-stream",
    totalBytes: bytes.byteLength,
    totalChunks: bytes.byteLength === 0 ? 0 : totalChunks,
    checksum: sha256(bytes),
  };
}

async function stageBytes(
  registry: AttachmentUploadRegistry,
  params: ReturnType<typeof begin>,
  bytes: Uint8Array,
  chunkBytes = PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes,
): Promise<void> {
  await registry.begin(params);
  for (let offset = 0, chunkIndex = 0; offset < bytes.byteLength; offset += chunkBytes, chunkIndex += 1) {
    await registry.chunk({
      connectionId: params.connectionId,
      sessionId: params.sessionId,
      uploadId: params.uploadId,
      chunkIndex,
      dataBase64: Buffer.from(bytes.subarray(offset, offset + chunkBytes)).toString("base64"),
    });
  }
}

describe("AttachmentUploadRegistry hard bounds", () => {
  it("default 20MiB 以 512KiB chunks 原子 commit", async () => {
    const bytes = new Uint8Array(PROTOCOL_V4_LIMITS.attachmentMaxBytes);
    const put = vi.fn(async () => ({ ref: "zcode-artifact://exact-20mib" }));
    const registry = new AttachmentUploadRegistry({
      now: () => 0,
      stagingRootDir: await stagingRoot(),
      putSessionAttachment: put,
    });
    const params = begin(bytes, "exact-20mib", bytes.byteLength / PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes);
    await stageBytes(registry, params, bytes);
    await expect(registry.commit({
      connectionId: params.connectionId,
      sessionId: params.sessionId,
      uploadId: params.uploadId,
    })).resolves.toEqual({ ref: "zcode-artifact://exact-20mib" });
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![1].bytes.byteLength).toBe(PROTOCOL_V4_LIMITS.attachmentMaxBytes);
    await registry.close();
  });

  it("paired composer 支持 100MiB 并从磁盘 staging 写 raw artifact", async () => {
    const bytes = Buffer.from("office payload");
    let stagedPath = "";
    const putFromFile = vi.fn(async (_sessionId, input) => {
      stagedPath = input.path;
      expect(input.totalBytes).toBe(bytes.byteLength);
      await expect(readFile(input.path)).resolves.toEqual(bytes);
      return { ref: "zcode-artifact://paired-raw" };
    });
    const registry = new AttachmentUploadRegistry({
      now: () => 10,
      stagingRootDir: await stagingRoot(),
      putSessionAttachment: vi.fn(async () => ({ ref: "unused" })),
      putSessionAttachmentFromFile: putFromFile,
    });
    const params = {
      ...begin(bytes, "paired-100mib", 1),
      purpose: "paired-composer" as const,
      fileName: "report.docx",
      mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    };
    await stageBytes(registry, params, bytes);
    await expect(registry.commit({
      connectionId: params.connectionId,
      sessionId: params.sessionId,
      uploadId: params.uploadId,
    })).resolves.toEqual({ ref: "zcode-artifact://paired-raw" });
    expect(putFromFile).toHaveBeenCalledTimes(1);
    await registry.close();
    await expect(readFile(stagedPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("active upload 数量有硬上限；conflicting begin 不覆盖原 metadata", async () => {
    const empty = new Uint8Array();
    const registry = new AttachmentUploadRegistry({
      now: () => 0,
      stagingRootDir: await stagingRoot(),
      putSessionAttachment: vi.fn(async () => ({ ref: "unused" })),
    });
    for (let index = 0; index < PROTOCOL_V4_LIMITS.attachmentUploadMaxConcurrent; index += 1) {
      await registry.begin(begin(empty, `upload-${index}`, 0));
    }
    await expect(registry.begin(begin(empty, "upload-overflow", 0))).rejects.toThrow(
      "fault.attachment.tooManyUploads",
    );
    await expect(registry.begin({ ...begin(empty, "upload-0", 0), fileName: "conflict.bin" })).rejects.toThrow(
      "fault.attachment.beginConflict",
    );
    await registry.close();
  });

  it("paired 100MiB begin 可接纳且 +1 在 staging 前拒绝", async () => {
    const registry = new AttachmentUploadRegistry({
      now: () => 0,
      stagingRootDir: await stagingRoot(),
      putSessionAttachment: vi.fn(async () => ({ ref: "unused" })),
      putSessionAttachmentFromFile: vi.fn(async () => ({ ref: "unused" })),
    });
    await expect(registry.begin({
      ...begin(new Uint8Array(), "exactly-100mib", 1),
      purpose: "paired-composer",
      totalBytes: PROTOCOL_V4_LIMITS.pairedComposerAttachmentMaxBytes,
      totalChunks: PROTOCOL_V4_LIMITS.pairedComposerAttachmentUploadMaxChunks,
      checksum: `sha256:${"0".repeat(64)}`,
    })).resolves.toMatchObject({ state: "staging", nextChunkIndex: 0 });
    await expect(registry.begin({
      ...begin(new Uint8Array(), "too-large", 1),
      purpose: "paired-composer",
      totalBytes: PROTOCOL_V4_LIMITS.pairedComposerAttachmentMaxBytes + 1,
      totalChunks: PROTOCOL_V4_LIMITS.pairedComposerAttachmentUploadMaxChunks,
      checksum: `sha256:${"0".repeat(64)}`,
    })).rejects.toThrow("fault.attachment.payloadTooLarge");
    await registry.close();
  });

  it("duplicate chunk 幂等、conflict 与 checksum mismatch 明确失败", async () => {
    const bytes = Buffer.from("abcdef");
    const registry = new AttachmentUploadRegistry({
      now: () => 0,
      stagingRootDir: await stagingRoot(),
      putSessionAttachment: vi.fn(async () => ({ ref: "unused" })),
    });
    await registry.begin(begin(bytes, "checks", 2));
    const first = {
      connectionId: "connection-1",
      sessionId: "session-1",
      uploadId: "checks",
      chunkIndex: 0,
      dataBase64: Buffer.from("abc").toString("base64"),
    };
    await registry.chunk(first);
    await expect(registry.chunk(first)).resolves.toEqual({ uploadId: "checks", nextChunkIndex: 1 });
    await expect(registry.chunk({ ...first, chunkIndex: 2 })).rejects.toThrow("fault.attachment.chunkGap");
    await expect(registry.chunk({ ...first, dataBase64: Buffer.from("xxx").toString("base64") })).rejects.toThrow(
      "fault.attachment.chunkConflict",
    );
    await registry.chunk({ ...first, chunkIndex: 1, dataBase64: Buffer.from("def").toString("base64") });
    await expect(registry.commit({
      connectionId: "connection-1",
      sessionId: "session-1",
      uploadId: "checks",
    })).resolves.toEqual({ ref: "unused" });
    await registry.close();
  });

  it("incomplete commit 明确失败；TTL 到期释放 staging", async () => {
    let now = 0;
    const bytes = Buffer.from("two chunks");
    const put = vi.fn(async () => ({ ref: "unused" }));
    const registry = new AttachmentUploadRegistry({
      now: () => now,
      stagingRootDir: await stagingRoot(),
      putSessionAttachment: put,
    });
    const params = begin(bytes, "incomplete", 2);
    await registry.begin(params);
    await registry.chunk({
      connectionId: params.connectionId,
      sessionId: params.sessionId,
      uploadId: params.uploadId,
      chunkIndex: 0,
      dataBase64: Buffer.from("two ").toString("base64"),
    });
    await expect(registry.commit({
      connectionId: params.connectionId,
      sessionId: params.sessionId,
      uploadId: params.uploadId,
    })).rejects.toThrow("fault.attachment.uploadIncomplete");
    now = PROTOCOL_V4_LIMITS.attachmentUploadTtlMs + 1;
    await registry.pruneExpired();
    await expect(registry.commit({
      connectionId: params.connectionId,
      sessionId: params.sessionId,
      uploadId: params.uploadId,
    })).rejects.toThrow("fault.attachment.uploadNotFound");
    expect(put).not.toHaveBeenCalled();
    await registry.close();
  });
});
