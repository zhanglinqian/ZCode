import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSessionId, createToolCallId } from "@zcode/contracts";
import {
  createStorageFsFaultInjector,
  resetStorageFsFaultInjectorForTests,
  setStorageFsFaultInjectorForTests,
} from "../src/storage/fs-fault-injection.js";
import { createNodeToolArtifactStore } from "../src/storage/index.js";

describe("Node tool artifact store", () => {
  afterEach(() => {
    resetStorageFsFaultInjectorForTests();
  });

  it("reuses projected history across concurrent writes and cold recovery", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "zcode-history-"));
    try {
      const store = createNodeToolArtifactStore({ rootDir, imageCacheRootDir: join(rootDir, "images"), videoCacheRootDir: join(rootDir, "videos") });
      const input = { sessionId: createSessionId("history"), toolCallId: "call", toolName: "read",
        content: "x".repeat(100_000), contentAddressed: true };
      const [a, b] = await Promise.all([store.writeToolResultArtifact(input), store.writeToolResultArtifact(input)]);
      expect(a.path).toEqual(b.path);
      expect(await readdir(dirname(a.path!))).toHaveLength(1);
      await unlink(a.path!);
      const recovered = await createNodeToolArtifactStore({ rootDir, imageCacheRootDir: join(rootDir, "images"), videoCacheRootDir: join(rootDir, "videos") }).writeToolResultArtifact(input);
      expect(recovered.uri).toBe(a.uri);
      expect(await readFile(recovered.path!, "utf8")).toBe(input.content);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("persists tool result artifacts under a session directory", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "zcode-tool-artifacts-"));
    const store = createNodeToolArtifactStore({
      imageCacheRootDir: join(rootDir, "image-cache"),
      rootDir,
      videoCacheRootDir: join(rootDir, "video-cache"),
    });

    try {
      const result = await store.writeToolResultArtifact({
        sessionId: createSessionId("artifact-session"),
        toolCallId: createToolCallId("artifact-call"),
        toolName: "BigTool",
        content: "large output",
        contentType: "text/plain",
        retention: "session",
      });

      expect(result.uri).toContain("zcode-artifact://");
      expect(result.path).toBeDefined();
      expect(result.bytes).toBe(Buffer.byteLength("large output", "utf8"));
      await expect(readFile(result.path!, "utf8")).resolves.toBe("large output");

      const read = await store.readToolResultArtifact({ uri: result.uri });
      expect(read).toMatchObject({
        bytes: Buffer.byteLength("large output", "utf8"),
        content: "large output",
        contentType: "text/plain",
        uri: result.uri,
      });

      await expect(store.statToolResultArtifact!({ uri: result.uri })).resolves.toMatchObject({
        uri: result.uri,
        bytes: Buffer.byteLength("large output", "utf8"),
        contentType: "text/plain",
        path: result.path,
      });
    } finally {
      await rm(rootDir, { force: true, recursive: true });
    }
  });

  // 上传附件以 data URL 文本落盘；stat 必须给出解码后的字节数，且不读入整段正文。
  it("reports the decoded payload size of data URL artifacts", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "zcode-tool-artifacts-"));
    const store = createNodeToolArtifactStore({
      imageCacheRootDir: join(rootDir, "image-cache"),
      rootDir,
      videoCacheRootDir: join(rootDir, "video-cache"),
    });
    const sessionId = createSessionId("artifact-session");

    try {
      // 3/4/5 字节分别对应 base64 无填充、两个 `=`、一个 `=`。
      for (const length of [3, 4, 5]) {
        const bytes = Buffer.from(Array.from({ length }, (_, index) => index + 1));
        const artifact = await store.writeToolResultArtifact({
          sessionId,
          toolCallId: createToolCallId(`data-url-${length}`),
          toolName: "prompt-attachment:upload",
          content: `data:image/png;base64,${bytes.toString("base64")}`,
          contentType: "text/plain",
          retention: "session",
        });
        await expect(
          store.statToolResultArtifact!({ uri: artifact.uri }),
        ).resolves.toMatchObject({ dataUrlPayloadBytes: length });
      }

      const plain = await store.writeToolResultArtifact({
        sessionId,
        toolCallId: createToolCallId("plain-text"),
        toolName: "BigTool",
        content: "large output",
        contentType: "text/plain",
        retention: "session",
      });
      const plainStat = await store.statToolResultArtifact!({ uri: plain.uri });
      expect(plainStat.dataUrlPayloadBytes).toBeUndefined();
    } finally {
      await rm(rootDir, { force: true, recursive: true });
    }
  });

  it("stores raw upload bytes and atomically materializes the original filename extension", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "zcode-tool-artifacts-"));
    const store = createNodeToolArtifactStore({
      imageCacheRootDir: join(rootDir, "image-cache"),
      pdfCacheRootDir: join(rootDir, "pdf-cache"),
      rootDir,
      videoCacheRootDir: join(rootDir, "video-cache"),
    });
    const sessionId = createSessionId("paired-raw");
    const sourcePath = join(rootDir, "staged.docx.part");
    const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x10]);

    try {
      await writeFile(sourcePath, bytes);
      const artifact = await store.writeToolResultBinaryArtifactFromFile!({
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        extension: ".docx",
        path: sourcePath,
        retention: "session",
        sessionId,
        toolCallId: createToolCallId("paired-upload"),
        toolName: "prompt-attachment:upload",
        totalBytes: bytes.byteLength,
      });
      await expect(store.readToolResultBinaryArtifact!({ uri: artifact.uri })).resolves.toMatchObject({
        bytes: new Uint8Array(bytes),
        contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      });
      await expect(store.statToolResultArtifact!({ uri: artifact.uri })).resolves.toMatchObject({
        rawBytes: bytes.byteLength,
      });
      const materialized = await store.ensureMediaAttachmentPath!({
        fileName: "quarterly-report.docx",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        uri: artifact.uri,
      });
      expect(materialized.status).toBe("ready");
      if (materialized.status === "ready") {
        expect(materialized.path.endsWith(".docx")).toBe(true);
        await expect(readFile(materialized.path)).resolves.toEqual(bytes);
      }
    } finally {
      await rm(rootDir, { force: true, recursive: true });
    }
  });

  it("injects fs faults before text artifact writes", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "zcode-tool-artifacts-"));
    const store = createNodeToolArtifactStore({
      imageCacheRootDir: join(rootDir, "image-cache"),
      rootDir,
      videoCacheRootDir: join(rootDir, "video-cache"),
    });
    const sessionId = createSessionId("artifact-session");

    setStorageFsFaultInjectorForTests(
      createStorageFsFaultInjector([
        {
          id: "D05-artifact-write-enospc",
          code: "ENOSPC",
          operations: ["writeFile"],
          pathRegex: "tool-result-.*\\.txt$",
        },
      ]),
    );

    try {
      await expect(
        store.writeToolResultArtifact({
          sessionId,
          toolCallId: createToolCallId("artifact-call"),
          toolName: "BigTool",
          content: "large output",
          contentType: "text/plain",
          retention: "session",
        }),
      ).rejects.toMatchObject({
        code: "ENOSPC",
        syscall: "writeFile",
        zcodeFsFaultId: "D05-artifact-write-enospc",
      });

      await expect(readdir(join(rootDir, sessionId))).resolves.toEqual([]);
    } finally {
      await rm(rootDir, { force: true, recursive: true });
    }
  });

  it("persists binary tool result artifacts without text encoding", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "zcode-tool-artifacts-"));
    const store = createNodeToolArtifactStore({
      imageCacheRootDir: join(rootDir, "image-cache"),
      rootDir,
      videoCacheRootDir: join(rootDir, "video-cache"),
    });
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);

    try {
      const result = await store.writeToolResultBinaryArtifact!({
        sessionId: createSessionId("artifact-session"),
        toolCallId: createToolCallId("artifact-call"),
        toolName: "McpScreenshot",
        content: pngBytes,
        contentType: "image/png",
        extension: ".png",
        retention: "session",
      });

      expect(result.path).toBeDefined();
      expect(result.path).toMatch(/\.png$/);
      expect(result.bytes).toBe(pngBytes.byteLength);
      expect(result.contentType).toBe("image/png");
      await expect(readFile(result.path!)).resolves.toEqual(Buffer.from(pngBytes));

      const read = await store.readToolResultArtifact({ uri: result.uri });
      expect(read).toMatchObject({
        bytes: pngBytes.byteLength,
        content: Buffer.from(pngBytes).toString("base64"),
        contentType: "image/png",
        uri: result.uri,
      });

      const rawBytes = Uint8Array.from([0x00, 0x01, 0x02, 0x03]);
      const rawResult = await store.writeToolResultBinaryArtifact!({
        sessionId: createSessionId("artifact-session"),
        toolCallId: createToolCallId("raw-call"),
        toolName: "RawBytes",
        content: rawBytes,
        contentType: "application/octet-stream",
        retention: "session",
      });

      expect(rawResult.path).toMatch(/\.bin$/);
      const rawRead = await store.readToolResultArtifact({ uri: rawResult.uri });
      expect(rawRead).toMatchObject({
        bytes: rawBytes.byteLength,
        content: Buffer.from(rawBytes).toString("base64"),
        contentType: "application/octet-stream",
        uri: rawResult.uri,
      });
    } finally {
      await rm(rootDir, { force: true, recursive: true });
    }
  });

  // Bug 根因（2026-09-04）：文本读回按文件名推 contentType，办公文件扩展名不在表里 → 当作
  // application/json 走 utf8 解码 → 字节损坏。二进制读回返回原始字节，不经任何编码。
  it("reads binary artifacts back as raw bytes regardless of extension", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "zcode-tool-artifacts-"));
    const store = createNodeToolArtifactStore({
      imageCacheRootDir: join(rootDir, "image-cache"),
      rootDir,
      videoCacheRootDir: join(rootDir, "video-cache"),
    });
    // 含无效 utf8 序列（0xff 0xfe）与 NUL：任何文本解码都会改写它。
    const xlsxLikeBytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x00, 0xc3, 0x28]);

    try {
      const written = await store.writeToolResultBinaryArtifact!({
        sessionId: createSessionId("artifact-session"),
        toolCallId: createToolCallId("dwfrun-1:artifact#1@1"),
        toolName: "CreateWorkflow",
        content: xlsxLikeBytes,
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        extension: ".xlsx",
        retention: "project",
      });
      expect(written.path).toMatch(/\.xlsx$/);

      const read = await store.readToolResultBinaryArtifact!({ uri: written.uri });
      expect(Array.from(read.bytes)).toEqual(Array.from(xlsxLikeBytes));
      expect(read.uri).toBe(written.uri);
      expect(read.path).toBe(written.path);
      // 原始 artifact 在文件名元数据内保留写入 MIME，不依赖通用扩展名兜底。
      expect(read.contentType).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");

      // 对照：文本读回在同一文件上的确会损坏（这是二进制读回存在的理由）。
      const text = await store.readToolResultArtifact({ uri: written.uri });
      expect(text.contentType).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      expect(text.content).toBe(Buffer.from(xlsxLikeBytes).toString("base64"));

      // 同一会话目录下不存在的 artifactId：定位失败要报「not found」，不是裸 ENOENT。
      await expect(
        store.readToolResultBinaryArtifact!({
          uri: written.uri.replace(/tool-result-[^/]+$/, "tool-result-missing"),
        }),
      ).rejects.toThrow(/not found/);
    } finally {
      await rm(rootDir, { force: true, recursive: true });
    }
  });

  it("primes one derived image path and rebuilds it from the durable data URL artifact", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "zcode-tool-artifacts-"));
    const rootDir = join(tempRoot, "artifacts");
    const imageCacheRootDir = join(tempRoot, "image-cache");
    const store = createNodeToolArtifactStore({
      imageCacheRootDir,
      rootDir,
      videoCacheRootDir: join(tempRoot, "video-cache"),
    });
    const sessionId = createSessionId("artifact-image-cache");
    const imageBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x01]);

    try {
      const artifact = await store.writeToolResultArtifact({
        sessionId,
        toolCallId: createToolCallId("prompt-image"),
        toolName: "prompt-attachment:upload",
        content: `data:image/png;base64,${Buffer.from(imageBytes).toString("base64")}`,
        contentType: "text/plain",
        retention: "session",
      });

      const primePromise = store.primeImageAttachmentPath!({
        bytes: imageBytes,
        mediaType: "image/png",
        uri: artifact.uri,
      });
      const ensurePromise = store.ensureMediaAttachmentPath!({
        mediaType: "image/png",
        uri: artifact.uri,
      });
      expect(ensurePromise).toBe(primePromise);
      const [primed, ensured] = await Promise.all([primePromise, ensurePromise]);
      if (primed.status !== "ready" || ensured.status !== "ready") {
        throw new Error("expected supported PNG image paths");
      }

      expect(dirname(artifact.path!)).toBe(join(rootDir, sessionId));
      expect(dirname(primed.path)).toBe(join(imageCacheRootDir, sessionId));
      expect(primed.path).toBe(ensured.path);
      expect(primed.path).toMatch(/\.png$/);
      await expect(readFile(primed.path)).resolves.toEqual(Buffer.from(imageBytes));
      expect(
        (await readdir(join(imageCacheRootDir, sessionId))).filter((name) => name.endsWith(".png")),
      ).toHaveLength(1);

      await unlink(primed.path);
      const rebuilt = await store.ensureMediaAttachmentPath!({
        mediaType: "image/png",
        uri: artifact.uri,
      });

      expect(rebuilt).toEqual({ status: "ready", path: primed.path });
      if (rebuilt.status !== "ready") throw new Error("expected rebuilt PNG image path");
      await expect(readFile(rebuilt.path)).resolves.toEqual(Buffer.from(imageBytes));
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("materializes one video path and rebuilds it from the durable data URL artifact", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "zcode-tool-artifacts-"));
    const rootDir = join(tempRoot, "artifacts");
    const videoCacheRootDir = join(tempRoot, "video-cache");
    const store = createNodeToolArtifactStore({
      imageCacheRootDir: join(tempRoot, "image-cache"),
      rootDir,
      videoCacheRootDir,
    });
    const sessionId = createSessionId("artifact-video-cache");
    const videoBytes = Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);

    try {
      const artifact = await store.writeToolResultArtifact({
        sessionId,
        toolCallId: createToolCallId("prompt-video"),
        toolName: "prompt-attachment:upload",
        content: `data:video/mp4;base64,${Buffer.from(videoBytes).toString("base64")}`,
        contentType: "text/plain",
        retention: "session",
      });

      const first = store.ensureMediaAttachmentPath!({
        mediaType: "video/mp4",
        uri: artifact.uri,
      });
      const second = store.ensureMediaAttachmentPath!({
        mediaType: "video/mp4",
        uri: artifact.uri,
      });
      expect(second).toBe(first);
      const materialized = await first;
      if (materialized.status !== "ready") throw new Error("expected supported MP4 video path");

      expect(dirname(materialized.path)).toBe(join(videoCacheRootDir, sessionId));
      expect(materialized.path).toMatch(/\.mp4$/);
      await expect(readFile(materialized.path)).resolves.toEqual(Buffer.from(videoBytes));

      await unlink(materialized.path);
      const rebuilt = await store.ensureMediaAttachmentPath!({
        mediaType: "video/mp4",
        uri: artifact.uri,
      });

      expect(rebuilt).toEqual({ status: "ready", path: materialized.path });
      if (rebuilt.status !== "ready") throw new Error("expected rebuilt MP4 video path");
      await expect(readFile(rebuilt.path)).resolves.toEqual(Buffer.from(videoBytes));
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("materializes one PDF path and rebuilds it from the durable data URL artifact", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "zcode-tool-artifacts-"));
    const rootDir = join(tempRoot, "artifacts");
    const pdfCacheRootDir = join(tempRoot, "pdf-cache");
    const store = createNodeToolArtifactStore({
      imageCacheRootDir: join(tempRoot, "image-cache"),
      pdfCacheRootDir,
      rootDir,
      videoCacheRootDir: join(tempRoot, "video-cache"),
    });
    const sessionId = createSessionId("artifact-pdf-cache");
    const pdfBytes = Buffer.from("%PDF-1.7\\nbody");

    try {
      const artifact = await store.writeToolResultArtifact({
        sessionId,
        toolCallId: createToolCallId("prompt-pdf"),
        toolName: "prompt-attachment:pdf",
        content: `data:application/pdf;base64,${pdfBytes.toString("base64")}`,
        contentType: "text/plain",
        retention: "session",
      });

      const first = store.ensureMediaAttachmentPath!({
        mediaType: "application/pdf",
        uri: artifact.uri,
      });
      const second = store.ensureMediaAttachmentPath!({
        mediaType: "application/pdf",
        uri: artifact.uri,
      });
      expect(second).toBe(first);
      const materialized = await first;
      if (materialized.status !== "ready") throw new Error("expected supported PDF path");

      expect(dirname(materialized.path)).toBe(join(pdfCacheRootDir, sessionId));
      expect(materialized.path).toMatch(/\.pdf$/);
      await expect(readFile(materialized.path)).resolves.toEqual(pdfBytes);

      await unlink(materialized.path);
      const rebuilt = await store.ensureMediaAttachmentPath!({
        mediaType: "application/pdf",
        uri: artifact.uri,
      });

      expect(rebuilt).toEqual({ status: "ready", path: materialized.path });
      if (rebuilt.status !== "ready") throw new Error("expected rebuilt PDF path");
      await expect(readFile(rebuilt.path)).resolves.toEqual(pdfBytes);
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });

  it("skips unsupported image cache media types without interrupting the attachment flow", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "zcode-tool-artifacts-"));
    const imageCacheRootDir = join(rootDir, "image-cache");
    const store = createNodeToolArtifactStore({
      imageCacheRootDir,
      rootDir,
      videoCacheRootDir: join(rootDir, "video-cache"),
    });
    const sessionId = createSessionId("artifact-unsupported-image-cache");
    const imageBytes = Uint8Array.from([0x42, 0x4d, 0x01, 0x02]);

    try {
      const artifact = await store.writeToolResultArtifact({
        sessionId,
        toolCallId: createToolCallId("prompt-image"),
        toolName: "prompt-attachment:upload",
        content: `data:image/bmp;base64,${Buffer.from(imageBytes).toString("base64")}`,
        contentType: "text/plain",
        retention: "session",
      });

      const primePromise = store.primeImageAttachmentPath!({
        bytes: imageBytes,
        mediaType: "image/bmp",
        uri: artifact.uri,
      });
      const ensurePromise = store.ensureMediaAttachmentPath!({
        mediaType: "image/bmp",
        uri: artifact.uri,
      });

      expect(ensurePromise).toBe(primePromise);
      await expect(primePromise).resolves.toEqual({ status: "unsupported" });
      await expect(
        store.ensureMediaAttachmentPath!({
          mediaType: "image/bmp",
          uri: artifact.uri,
        }),
      ).resolves.toEqual({ status: "unsupported" });
      await expect(readdir(join(imageCacheRootDir, sessionId))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(rootDir, { force: true, recursive: true });
    }
  });

  it("injects fs faults before binary artifact directory creation", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "zcode-tool-artifacts-"));
    const store = createNodeToolArtifactStore({
      imageCacheRootDir: join(rootDir, "image-cache"),
      rootDir,
      videoCacheRootDir: join(rootDir, "video-cache"),
    });
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);

    setStorageFsFaultInjectorForTests(
      createStorageFsFaultInjector([
        {
          id: "D05-artifact-mkdir-eacces",
          code: "EACCES",
          operations: ["mkdir"],
          pathIncludes: rootDir,
        },
      ]),
    );

    try {
      await expect(
        store.writeToolResultBinaryArtifact!({
          sessionId: createSessionId("artifact-session"),
          toolCallId: createToolCallId("artifact-call"),
          toolName: "McpScreenshot",
          content: pngBytes,
          contentType: "image/png",
          extension: ".png",
          retention: "session",
        }),
      ).rejects.toMatchObject({
        code: "EACCES",
        syscall: "mkdir",
        zcodeFsFaultId: "D05-artifact-mkdir-eacces",
      });

      await expect(readdir(rootDir)).resolves.toEqual([]);
    } finally {
      await rm(rootDir, { force: true, recursive: true });
    }
  });

  // 会话导出 Markdown（documents/方案设计/会话导出Markdown方案.md §4 1e）：
  // readToolResultArtifact / readToolResultBinaryArtifact 都把整个文件读进内存，一个几十 MB 的
  // Bash 原件就会在导出时被整体加载。分块读按 offset/limit 定位读取，供 v4/conversation/toolOutputRead
  // 一次取一片。
  describe("readToolResultArtifactRange", () => {
    async function storeWithContent(content: string) {
      const rootDir = await mkdtemp(join(tmpdir(), "zcode-tool-artifact-range-"));
      const store = createNodeToolArtifactStore({
        imageCacheRootDir: join(rootDir, "image-cache"),
        rootDir,
        videoCacheRootDir: join(rootDir, "video-cache"),
      });
      const written = await store.writeToolResultArtifact({
        sessionId: createSessionId("range-session"),
        toolCallId: createToolCallId("range-call"),
        toolName: "Bash",
        content,
        contentType: "text/plain",
        retention: "session",
      });
      return { rootDir, store, uri: written.uri };
    }

    it("reassembles the original bytes when read chunk by chunk", async () => {
      const chunkBytes = 384 * 1024;
      // 多字节字符让字节边界落在字符中间：分块必须按字节切，拼回后与原字节逐一相等。
      // 内容量要确定超过两片，否则这条用例退化成「读了一整块」。
      const content = "汉字输出line\n".repeat(120_000);
      const { rootDir, store, uri } = await storeWithContent(content);
      try {
        const original = Buffer.from(content, "utf8");
        expect(original.byteLength).toBeGreaterThan(2 * chunkBytes);
        const reassembled: Uint8Array[] = [];
        let offset = 0;
        for (;;) {
          const chunk = await store.readToolResultArtifactRange({ uri, offset, limit: chunkBytes });
          reassembled.push(chunk.bytes);
          if (chunk.nextOffset === null) break;
          expect(chunk.nextOffset).toBe(offset + chunk.bytes.byteLength);
          offset = chunk.nextOffset;
        }
        expect(reassembled.length).toBeGreaterThan(2);
        expect(Buffer.concat(reassembled).equals(original)).toBe(true);
      } finally {
        await rm(rootDir, { force: true, recursive: true });
      }
    });

    it("reports the artifact's content type and total size on every chunk", async () => {
      const { rootDir, store, uri } = await storeWithContent("hello world");
      try {
        const chunk = await store.readToolResultArtifactRange({ uri, offset: 0, limit: 4 });
        expect(chunk).toEqual({
          uri,
          bytes: Uint8Array.from(Buffer.from("hell")),
          contentType: "text/plain",
          totalBytes: 11,
          nextOffset: 4,
        });
      } finally {
        await rm(rootDir, { force: true, recursive: true });
      }
    });

    it("returns a short final chunk and a null nextOffset at the end", async () => {
      const { rootDir, store, uri } = await storeWithContent("0123456789");
      try {
        const chunk = await store.readToolResultArtifactRange({ uri, offset: 7, limit: 384 * 1024 });
        expect(Buffer.from(chunk.bytes).toString("utf8")).toBe("789");
        expect(chunk.nextOffset).toBeNull();
      } finally {
        await rm(rootDir, { force: true, recursive: true });
      }
    });

    it("treats an offset at or past the end as an empty chunk, not an error", async () => {
      // 与读到尾同形态：调用方不必区分「正好读完」和「多读了一次」。
      const { rootDir, store, uri } = await storeWithContent("abc");
      try {
        for (const offset of [3, 4, 10_000]) {
          const chunk = await store.readToolResultArtifactRange({ uri, offset, limit: 8 });
          expect(chunk.bytes.byteLength).toBe(0);
          expect(chunk.totalBytes).toBe(3);
          expect(chunk.nextOffset).toBeNull();
        }
      } finally {
        await rm(rootDir, { force: true, recursive: true });
      }
    });

    it("rejects a non-positive or non-integer limit before touching the file", async () => {
      const { rootDir, store, uri } = await storeWithContent("abc");
      try {
        for (const limit of [0, -1, 1.5, Number.NaN]) {
          await expect(store.readToolResultArtifactRange({ uri, offset: 0, limit })).rejects.toThrow(
            /limit/iu,
          );
        }
        for (const offset of [-1, 0.5]) {
          await expect(
            store.readToolResultArtifactRange({ uri, offset, limit: 1 }),
          ).rejects.toThrow(/offset/iu);
        }
      } finally {
        await rm(rootDir, { force: true, recursive: true });
      }
    });

    it("reports a missing artifact as not found, not a bare ENOENT", async () => {
      const { rootDir, store, uri } = await storeWithContent("abc");
      try {
        await expect(
          store.readToolResultArtifactRange({
            uri: uri.replace(/tool-result-[^/]+$/, "tool-result-missing"),
            offset: 0,
            limit: 1,
          }),
        ).rejects.toThrow(/not found/);
      } finally {
        await rm(rootDir, { force: true, recursive: true });
      }
    });

    it("honors an already-aborted signal without reading", async () => {
      const { rootDir, store, uri } = await storeWithContent("abc");
      try {
        const controller = new AbortController();
        controller.abort(new Error("export cancelled"));
        await expect(
          store.readToolResultArtifactRange({ uri, offset: 0, limit: 1 }, { signal: controller.signal }),
        ).rejects.toThrow("export cancelled");
      } finally {
        await rm(rootDir, { force: true, recursive: true });
      }
    });
  });
});
