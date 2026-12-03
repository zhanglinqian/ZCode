/** Imports synthetic media into the existing isolated acceptance session only. */
import { readFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createSqliteSessionStore } from "../../apps/zcode-cli/packages/adapters/src/storage/session-store.js";
import { createNodeToolArtifactStore } from "../../apps/zcode-cli/packages/adapters/src/storage/index.js";
import { importEngineContext } from "../../apps/zcode-cli/packages/bootstrap/src/engine-context/index.js";
import { engineContextSchema } from "../../apps/zcode-cli/packages/bootstrap/src/engine-context/contract.js";
if (!process.argv[2] || !process.argv[3])
  throw new Error("Usage: import-media-native <synthetic-probe-root> <media-fixture-root>");
const root = resolve(process.argv[2]);
const media = resolve(process.argv[3]);
const storageRoot = join(media, "native-storage", "cli");
const store = await createSqliteSessionStore({ dbPath: join(root, "native-probe.sqlite") });
try {
  const sessions = await store.listSessions();
  if (sessions.length !== 1 || sessions[0]!.directory !== root)
    throw new Error("Expected the isolated synthetic acceptance session");
  const session = sessions[0]!;
  const messages = await store.messages({ sessionID: session.id });
  const artifactStore = createNodeToolArtifactStore({
    rootDir: join(storageRoot, "artifacts"),
    imageCacheRootDir: join(storageRoot, "image-cache"),
    videoCacheRootDir: join(storageRoot, "video-cache"),
  });
  const attachments = [];
  for (const [name, mediaType] of [
    ["image.png", "image/png"],
    ["report.pdf", "application/pdf"],
    ["clip.mp4", "video/mp4"],
    ["voice.wav", "audio/wav"],
    ["archive.zip", "application/zip"],
  ])
    attachments.push({
      name,
      mediaType,
      dataUrl: `data:${mediaType};base64,${(await readFile(join(media, name!))).toString("base64")}`,
    });
  await importEngineContext({
    sessionId: session.id,
    workspacePath: root,
    store,
    artifactStore,
    context: engineContextSchema.parse({
      version: 2,
      source: "zcode",
      batchId: `synthetic-media-${Date.now()}`,
      expectedLastMessageId: messages.at(-1)?.info.id ?? null,
      messages: [
        {
          role: "user",
          text: "New synthetic media originals for engine migration acceptance. Their image content must be read from the actual image, not inferred from filenames.",
          attachments,
        },
        {
          role: "assistant",
          text: "The original attachments are retained in this synthetic session.",
        },
      ],
    }),
  });
  console.log("Synthetic v2 media imported into the isolated session");
} finally {
  await store.close();
}
