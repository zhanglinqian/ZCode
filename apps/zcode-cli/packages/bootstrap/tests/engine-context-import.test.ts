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
