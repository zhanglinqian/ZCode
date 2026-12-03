import { mkdtemp, rm, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSessionId, createMessageId, createPartId } from "@zcode/contracts";
import { createNodeToolArtifactStore } from "../../adapters/src/storage/index.js";
import { resolveTurnAttachments } from "../../core/src/runtime/helpers/attachments.js";
import { filePartToContentBlock } from "../../core/src/agent/file-part-hydration.js";
import {
  projectMessagesWithMediaAttachmentPaths,
  projectUnsupportedMediaAsReferences,
} from "../../core/src/runtime/helpers/media-attachment-path.js";
import { createCodexHistory } from "../src/codex-engine/content.js";

it("rebuilds original audio and binary attachments after cache deletion and cold hydration", async () => {
  const root = await mkdtemp(join(tmpdir(), "fenjue-media-recovery-"));
  try {
    const store = createNodeToolArtifactStore({
      rootDir: join(root, "artifacts"),
      imageCacheRootDir: join(root, "images"),
      pdfCacheRootDir: join(root, "pdfs"),
      videoCacheRootDir: join(root, "videos"),
    });
    const sessionId = createSessionId("synthetic-media-recovery");
    for (const mime of ["audio/wav", "application/octet-stream", "application/zip"]) {
      const original = Buffer.from("synthetic original bytes");
      const [resolved] = await resolveTurnAttachments(
        [
          {
            type: "file",
            filename: "untrusted../../file",
            content: `data:${mime};base64,${original.toString("base64")}`,
          },
        ],
        { artifactStore: store, sessionId, workingDirectory: root, traceContext: {} as never },
      );
      expect(resolved?.mime).toBe(mime);
      const block = await filePartToContentBlock(
        {
          id: createPartId("media"),
          type: "file",
          messageID: createMessageId("message"),
          sessionID: sessionId,
          mime,
          filename: "original",
          url: resolved!.url,
          metadata: resolved!.metadata,
        },
        store,
      );
      const first = await projectMessagesWithMediaAttachmentPaths(
        [{ role: "user", content: [block] }],
        store,
      );
      const fileBlock = (first[0]!.content as (typeof block)[])[0]!;
      if (fileBlock.type !== "file" || !fileBlock.source?.path)
        throw Error("original not materialized");
      expect(await readFile(fileBlock.source.path)).toEqual(original);
      await writeFile(fileBlock.source.path, "modified derived cache");
      await projectMessagesWithMediaAttachmentPaths([{ role: "user", content: [block] }], store);
      expect(await readFile(fileBlock.source.path)).toEqual(original);
      await unlink(fileBlock.source.path);
      const restored = await projectMessagesWithMediaAttachmentPaths(
        [{ role: "user", content: [block] }],
        store,
      );
      expect(await readFile(fileBlock.source.path)).toEqual(original);
      const messages = projectUnsupportedMediaAsReferences(restored, {
        supportsText: true,
        supportsImage: true,
        supportsPdf: false,
        supportsAudio: false,
        supportsVideo: false,
      });
      const history = await createCodexHistory({ messages });
      expect(JSON.stringify(history)).not.toContain("base64");
      expect(JSON.stringify(history)).toContain("not decoded media");
      expect(resolved!.url).toMatch(/^zcode-artifact:/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
