import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { createNodeToolArtifactStore } from "../../adapters/src/storage/index.js";
import { MessageHistoryImpl } from "../../core/src/agent/message-history.js";
import { hydrateMessageHistoryFromSession } from "../../core/src/agent/session-history-hydrator.js";
import { buildProviderRequestMessages } from "../../core/src/runtime/helpers/provider-request-messages.js";
import {
  projectMessagesWithMediaAttachmentPaths,
  projectUnsupportedMediaAsReferences,
} from "../../core/src/runtime/helpers/media-attachment-path.js";
import { createCodexHistory } from "../src/codex-engine/content.js";
import { describe, it, expect } from "vitest";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import { createSessionId, createProjectId } from "@zcode/contracts";
import { importEngineContext } from "../src/engine-context/index.js";
import { engineContextSchema } from "../src/engine-context/contract.js";

describe("structured engine context atomic import", () => {
  it("preserves settled tools and retries atomically without rewriting later messages", async () => {
    const store = await createSqliteSessionStore({ dbPath: ":memory:" });
    const sessionId = createSessionId("engine-context");
    try {
      await store.createSession({
        id: sessionId,
        projectID: createProjectId("probe"),
        slug: "probe",
        directory: "/tmp/probe",
        title: "probe",
        version: "test",
      });
      const context = engineContextSchema.parse({
        version: 1,
        source: "codex",
        batchId: "first",
        expectedLastMessageId: null,
        messages: [
          { role: "user", text: "Project ORCHID-731" },
          {
            role: "assistant",
            text: "violet",
            tools: [
              {
                callId: "read-1",
                name: "synthetic_read",
                input: {},
                output: "4826",
                isError: false,
              },
            ],
          },
        ],
      });
      await importEngineContext({ sessionId, workspacePath: "/tmp/probe", context, store });
      const first = await store.messages({ sessionID: sessionId });
      expect(first).toHaveLength(2);
      expect(first[1]?.parts.find((p) => p.type === "tool")).toMatchObject({
        tool: "synthetic_read",
        state: { status: "completed", output: "4826" },
      });
      const second = engineContextSchema.parse({
        version: 1,
        source: "zcode",
        batchId: "second",
        expectedLastMessageId: first.at(-1)!.info.id,
        messages: [{ role: "user", text: "newer fact" }],
      });
      await importEngineContext({ sessionId, workspacePath: "/tmp/probe", context: second, store });
      await importEngineContext({ sessionId, workspacePath: "/tmp/probe", context, store });
      expect(await store.messages({ sessionID: sessionId })).toHaveLength(3);
      await expect(
        importEngineContext({
          sessionId,
          workspacePath: "/tmp/probe",
          context: { ...context, messages: [{ role: "user", text: "changed", tools: [] }] },
          store,
        }),
      ).rejects.toThrow("hash conflict");
      await expect(
        importEngineContext({
          sessionId,
          workspacePath: "/tmp/probe",
          context: { ...context, batchId: "stale" },
          store,
        }),
      ).rejects.toThrow("revision conflict");
      expect(await store.messages({ sessionID: sessionId })).toHaveLength(3);
    } finally {
      await store.close();
    }
  });
  it("rejects unsupported content and tool impersonation before storage", () => {
    expect(
      engineContextSchema.safeParse({
        version: 1,
        source: "codex",
        batchId: "bad",
        expectedLastMessageId: null,
        messages: [
          {
            role: "user",
            text: "x",
            tools: [{ callId: "1", name: "Bash", input: {}, output: "x", isError: false }],
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      engineContextSchema.safeParse({
        version: 1,
        source: "codex",
        batchId: "bad",
        expectedLastMessageId: null,
        messages: [{ role: "user", text: "x", attachments: [{}] }],
      }).success,
    ).toBe(false);
  });
});

// v2 不改变 v1 的摘要合同，附件和工具始终通过同一原子批次进入现有 SessionStore。
describe("engine context v2 attachment imports", () => {
  it("persists original user/tool attachments once and cold-hydrates their roles", async () => {
    const root = await mkdtemp(join(tmpdir(), "fenjue-import-media-"));
    const store = await createSqliteSessionStore({ dbPath: ":memory:" });
    try {
      const sessionId = createSessionId("attachment-import");
      await store.createSession({
        id: sessionId,
        projectID: createProjectId("media"),
        slug: "media",
        directory: root,
        title: "media",
        version: "test",
      });
      const artifactStore = createNodeToolArtifactStore({
        rootDir: join(root, "artifacts"),
        imageCacheRootDir: join(root, "images"),
        videoCacheRootDir: join(root, "videos"),
      });
      const write = vi.spyOn(artifactStore, "writeToolResultArtifact");
      const context = engineContextSchema.parse({
        version: 2,
        source: "codex",
        batchId: "media",
        expectedLastMessageId: null,
        messages: [
          {
            role: "user",
            text: "compare",
            attachments: [
              {
                mediaType: "image/png",
                name: "image.png",
                dataUrl: "data:image/png;base64,aW1hZ2U=",
              },
            ],
          },
          {
            role: "assistant",
            text: "tool originals",
            tools: [
              {
                callId: "read",
                name: "Read",
                input: {},
                isError: false,
                output: "original results",
                attachments: [
                  {
                    mediaType: "application/pdf",
                    name: "report.pdf",
                    dataUrl: "data:application/pdf;base64,JVBERi0xLjc=",
                  },
                  {
                    mediaType: "audio/wav",
                    name: "voice.wav",
                    dataUrl: "data:audio/wav;base64,YXVkaW8=",
                  },
                ],
              },
            ],
          },
          { role: "user", text: "continue" },
        ],
      });
      const input = { sessionId, workspacePath: root, context, store, artifactStore };
      await importEngineContext(input);
      await importEngineContext(input);
      expect(write).toHaveBeenCalledTimes(3);
      const messages = await store.messages({ sessionID: sessionId });
      expect(messages).toHaveLength(3);
      const history = new MessageHistoryImpl();
      await hydrateMessageHistoryFromSession({ sessionId, messages, history, artifactStore });
      const projected = projectUnsupportedMediaAsReferences(
        await projectMessagesWithMediaAttachmentPaths(
          buildProviderRequestMessages({ entries: history.toRuntimeEntries() }).messages,
          artifactStore,
        ),
        { supportsText: true, supportsImage: true, supportsPdf: false, supportsVideo: false },
      );
      const codex = await createCodexHistory({ messages: projected });
      expect(codex.items.find((item) => item.type === "function_call_output")).toMatchObject({
        output: expect.arrayContaining([
          expect.objectContaining({ text: expect.stringContaining("audio/wav") }),
        ]),
      });
      await expect(
        importEngineContext({
          ...input,
          context: { ...context, messages: [{ role: "user", text: "changed", tools: [] }] },
        }),
      ).rejects.toThrow("hash conflict");
      expect(write).toHaveBeenCalledTimes(3);
      await expect(
        importEngineContext({
          ...input,
          context: { ...context, batchId: "missing-store" },
          artifactStore: undefined,
        }),
      ).rejects.toThrow("artifact store");
      expect(await store.messages({ sessionID: sessionId })).toHaveLength(3);
    } finally {
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  it("rejects legacy-version attachments, invalid payloads and role impersonation", () => {
    const attachment = { mediaType: "audio/wav", dataUrl: "data:audio/wav;base64,YQ==" };
    for (const candidate of [
      { version: 1, messages: [{ role: "user", text: "x", attachments: [attachment] }] },
      {
        version: 2,
        messages: [
          {
            role: "user",
            text: "x",
            attachments: [{ ...attachment, dataUrl: "data:audio/wav;base64,broken!" }],
          },
        ],
      },
      { version: 2, messages: [{ role: "assistant", text: "x", attachments: [attachment] }] },
    ])
      expect(
        engineContextSchema.safeParse({
          source: "codex",
          batchId: "invalid",
          expectedLastMessageId: null,
          ...candidate,
        }).success,
      ).toBe(false);
  });
});
