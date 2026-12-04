import { describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  type Logger,
  type SessionEntryInfo,
  type SessionStorePort,
} from "@zcode/contracts";
import type { AgentRuntime } from "../src/runtime.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { ensureSessionPersisted } from "../src/runtime/methods/events.js";
import { SESSION_ENTRY_EXECUTION_ENGINE } from "../src/runtime/methods/turn-model.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";

// 规格：documents/方案设计/Codex会话内双向切换方案.md「草稿态引擎切换与持久化时序」。
const selection = { providerId: "test", modelId: "model" };
const codex = { kind: "codex", modelId: "gpt-fixture" } as const;
const trace = { traceId: "trace", spanId: "span" } as never;

function internal(runtime: AgentRuntime): AgentRuntimeInternal {
  return runtime as unknown as AgentRuntimeInternal;
}

function createRuntime() {
  const saveSessionEntry = vi.fn(async (_entry: SessionEntryInfo) => {});
  const entries: SessionEntryInfo[] = [];
  const sessionStore = {
    createSession: vi.fn(async () => {}),
    saveSessionEntry: async (entry: SessionEntryInfo) => {
      entries.push(entry);
      await saveSessionEntry(entry);
    },
    // 冷恢复读取同一份 entry 存储。
    sessionEntries: vi.fn(async () => entries.filter((e) => e.type === SESSION_ENTRY_EXECUTION_ENGINE)),
  } as unknown as SessionStorePort;
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  } as unknown as Logger;
  const runtime = createTestAgentRuntime(
    createSessionId(`execution-engine-${Math.random().toString(36).slice(2)}`),
    { modelSelection: selection },
    {
      eventStore: createTestSessionEventStore(),
      logger,
      sessionStore,
      executionEngineModelFactory: () => ({} as never),
    },
  );
  return { runtime, saveSessionEntry, sessionStore, entries };
}

const engineEntries = (entries: SessionEntryInfo[]) =>
  entries.filter((entry) => entry.type === SESSION_ENTRY_EXECUTION_ENGINE);

describe("执行引擎选择的持久化时序", () => {
  it("未持久化的草稿会话切换只改内存，首发持久化时补写", async () => {
    const { runtime, entries } = createRuntime();
    await runtime.setExecutionEngine(codex);
    expect(runtime.getExecutionEngine()).toEqual(codex);
    expect(engineEntries(entries)).toEqual([]);

    await ensureSessionPersisted.call(internal(runtime), "first input", trace);
    expect(engineEntries(entries)).toMatchObject([{ data: codex }]);
  });

  it("首发持久化后冷恢复读回草稿期选择", async () => {
    const { runtime, sessionStore } = createRuntime();
    await runtime.setExecutionEngine(codex);
    await ensureSessionPersisted.call(internal(runtime), "first input", trace);

    const restored = createRuntime();
    Object.assign(internal(restored.runtime), { sessionStore, sessionId: runtime.getSessionId() });
    await restored.runtime.restoreExecutionEngine();
    expect(restored.runtime.getExecutionEngine()).toEqual(codex);
  });

  it("已持久化会话切换立即覆盖写 entry", async () => {
    const { runtime, saveSessionEntry, entries } = createRuntime();
    internal(runtime).sessionPersisted = true;
    await runtime.setExecutionEngine(codex);
    expect(engineEntries(saveSessionEntry.mock.calls.map(([entry]) => entry))).toMatchObject([
      { data: codex },
    ]);
    await runtime.setExecutionEngine({ kind: "zcode" });
    expect(engineEntries(entries).at(-1)).toMatchObject({ data: { kind: "zcode" } });
  });

  it("草稿切回焚诀后首发不产生 entry", async () => {
    const { runtime, entries } = createRuntime();
    await runtime.setExecutionEngine(codex);
    await runtime.setExecutionEngine({ kind: "zcode" });
    await ensureSessionPersisted.call(internal(runtime), "first input", trace);
    expect(engineEntries(entries)).toEqual([]);
  });

  it("Codex 运行时不可用时草稿切换仍拒绝", async () => {
    const saveSessionEntry = vi.fn(async (_entry: SessionEntryInfo) => {});
    const runtime = createTestAgentRuntime(createSessionId("execution-engine-unavailable"), { modelSelection: selection }, {
      eventStore: createTestSessionEventStore(),
      sessionStore: { saveSessionEntry } as unknown as SessionStorePort,
    });
    await expect(runtime.setExecutionEngine(codex)).rejects.toThrow(
      "Codex execution engine is unavailable",
    );
    expect(runtime.getExecutionEngine()).toEqual({ kind: "zcode" });
    expect(saveSessionEntry).not.toHaveBeenCalled();
  });

  it("引擎 entry 写失败只告警，不阻断首发持久化", async () => {
    const { runtime, sessionStore, saveSessionEntry } = createRuntime();
    await runtime.setExecutionEngine(codex);
    sessionStore.saveSessionEntry = async (entry: SessionEntryInfo) => {
      if (entry.type === SESSION_ENTRY_EXECUTION_ENGINE) throw new Error("fixture storage failed");
      await saveSessionEntry(entry);
    };
    await expect(
      ensureSessionPersisted.call(internal(runtime), "first input", trace),
    ).resolves.toBeUndefined();
    expect(internal(runtime).sessionPersisted).toBe(true);
  });
});
