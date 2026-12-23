import { describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  SESSION_ENTRY_MODEL_SELECTION,
  SessionEventType,
  type Logger,
  type SessionEntryInfo,
  type SessionStorePort,
} from "@zcode/contracts";
import { InMemoryRuntimeTaskRegistry } from "../src/runtime-task/registry.js";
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
  const runtimeTaskRegistry = new InMemoryRuntimeTaskRegistry();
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
  const eventStore = createTestSessionEventStore();
  const runtime = createTestAgentRuntime(
    createSessionId(`execution-engine-${Math.random().toString(36).slice(2)}`),
    { modelSelection: selection },
    {
      eventStore,
      logger,
      sessionStore,
      runtimeTaskRegistry,
      executionEngineModelFactory: () => ({} as never),
    },
  );
  return { runtime, runtimeTaskRegistry, saveSessionEntry, sessionStore, entries, eventStore };
}

const engineEntries = (entries: SessionEntryInfo[]) =>
  entries.filter((entry) => entry.type === SESSION_ENTRY_EXECUTION_ENGINE);

describe("执行引擎选择的持久化时序", () => {
  it("切回时原生模型与引擎一起提交，事务失败保留 Codex", async () => {
    const { runtime, sessionStore } = createRuntime();
    await runtime.setExecutionEngine(codex);
    internal(runtime).sessionPersisted = true;
    const replacement = { providerId: "test", modelId: "replacement" };
    const prepareNativeSelection = async () => replacement;
    const saveSessionEntriesAtomically = vi.fn<NonNullable<SessionStorePort["saveSessionEntriesAtomically"]>>()
      .mockRejectedValueOnce(new Error("injected storage failure"))
      .mockResolvedValueOnce(undefined);
    sessionStore.saveSessionEntriesAtomically = saveSessionEntriesAtomically;
    const command = {
      traceContext: trace,
      prepareNativeSelection,
      receipt: () => ({
        id: "restore-native",
        sessionID: runtime.getSessionId(),
        type: "v4/command_fact",
        time: { created: 0, updated: 0 },
        data: {},
      }),
    };

    await expect(runtime.setExecutionEngine({ kind: "zcode" }, command)).rejects.toThrow("injected storage failure");
    expect(runtime.getExecutionEngine()).toEqual(codex);
    expect(runtime.getSessionModelSelection()).toEqual(selection);

    const publish = vi.spyOn(runtime, "emitModelSelected").mockRejectedValueOnce(new Error("projection failure"));
    await runtime.setExecutionEngine({ kind: "zcode" }, command);
    expect(publish).toHaveBeenCalledOnce();
    expect(runtime.getExecutionEngine()).toEqual({ kind: "zcode" });
    expect(runtime.getSessionModelSelection()).toEqual(replacement);
    expect(saveSessionEntriesAtomically.mock.lastCall?.[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "runtime/model_selection", data: replacement }),
        expect.objectContaining({ type: SESSION_ENTRY_EXECUTION_ENGINE, data: { kind: "zcode" } }),
        expect.objectContaining({ type: "v4/command_fact" }),
      ]),
    );
  });

  it("原生绑定缺失时可更新 Codex 档位，配置事件无需原生选型", async () => {
    const { runtime, eventStore } = createRuntime();
    runtime.setSessionModelSelection(undefined);
    const next = { ...codex, reasoningEffort: "high" } as const;
    await runtime.setExecutionEngine(next, {
      traceContext: trace,
      receipt: () => { throw new Error("draft must not write a receipt"); },
    });
    expect(runtime.getExecutionEngine()).toEqual(next);
    expect(runtime.getSessionModelSelection()).toBeUndefined();
    await expect(eventStore.getEvents(runtime.getSessionId())).resolves.toMatchObject([
      { type: SessionEventType.ExecutionEngineChanged, payload: { executionEngine: next } },
    ]);
  });

  it("原生模型准备期间出现会话工作时保持 Codex", async () => {
    const { runtime, sessionStore } = createRuntime();
    await runtime.setExecutionEngine(codex);
    internal(runtime).sessionPersisted = true;
    sessionStore.saveSessionEntriesAtomically = vi.fn();
    const pending = vi.spyOn(internal(runtime).runtimeCommandQueue, "hasPending");
    await expect(runtime.setExecutionEngine({ kind: "zcode" }, {
      traceContext: trace,
      prepareNativeSelection: async () => {
        pending.mockReturnValueOnce(true);
        return selection;
      },
      receipt: () => { throw new Error("busy commit should not build a receipt"); },
    })).rejects.toMatchObject({ reasonCode: "engine.sessionBusy" });
    expect(runtime.getExecutionEngine()).toEqual(codex);
    expect(sessionStore.saveSessionEntriesAtomically).not.toHaveBeenCalled();
  });

  it.each(["提交前", "准备选型期间"] as const)("%s有后台任务占用时拒绝补选切回", async (phase) => {
    const { runtime, runtimeTaskRegistry, sessionStore, entries, eventStore } = createRuntime();
    await runtime.setExecutionEngine(codex);
    await ensureSessionPersisted.call(internal(runtime), "first input", trace);
    const sessionId = runtime.getSessionId();
    const persistedBefore = structuredClone(entries);
    expect(persistedBefore).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionID: sessionId,
          type: SESSION_ENTRY_EXECUTION_ENGINE,
          data: codex,
        }),
        expect.objectContaining({
          sessionID: sessionId,
          type: SESSION_ENTRY_MODEL_SELECTION,
          data: expect.objectContaining(selection),
        }),
      ]),
    );
    const eventsBefore = await eventStore.getEvents(sessionId);
    const saveSessionEntriesAtomically = vi.fn();
    sessionStore.saveSessionEntriesAtomically = saveSessionEntriesAtomically;
    const registerBackgroundTask = () =>
      runtimeTaskRegistry.register({
        sessionId,
        taskId: "background-workflow",
        type: "local_workflow",
        isBackgrounded: true,
        startedAt: new Date(1),
        status: "running",
      });
    const prepareNativeSelection = vi.fn(async () => {
      registerBackgroundTask();
      return { ...selection, modelId: "replacement" };
    });
    const receipt = vi.fn<() => SessionEntryInfo>();

    expect(runtime.hasActiveOrQueuedTurnWork()).toBe(false);
    if (phase === "提交前") registerBackgroundTask();
    expect(runtime.hasRunningBackgroundTasks()).toBe(phase === "提交前");
    await expect(
      runtime.setExecutionEngine({ kind: "zcode" }, {
        traceContext: trace,
        prepareNativeSelection,
        receipt,
      }),
    ).rejects.toMatchObject({ reasonCode: "engine.sessionBusy" });

    expect(prepareNativeSelection).toHaveBeenCalledTimes(phase === "提交前" ? 0 : 1);
    expect(runtime.hasRunningBackgroundTasks()).toBe(true);
    expect(runtime.hasActiveOrQueuedTurnWork()).toBe(false);
    expect(runtime.getExecutionEngine()).toEqual(codex);
    expect(runtime.getSessionModelSelection()).toEqual(selection);
    expect(receipt).not.toHaveBeenCalled();
    expect(saveSessionEntriesAtomically).not.toHaveBeenCalled();
    expect(entries).toEqual(persistedBefore);
    await expect(eventStore.getEvents(sessionId)).resolves.toEqual(eventsBefore);
  });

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

  // 规格：documents/方案设计/焚诀WorkBuddy与MiniMaxCode执行引擎接入方案.md §6.2–6.3。
  it("WorkBuddy / MiniMax Code 的选择可切换、持久化并冷恢复读回", async () => {
    for (const external of [
      { kind: "workbuddy", modelId: "custom-local:group/v2" },
      { kind: "minimax", modelId: "minimax/MiniMax-M3#thinking" },
    ] as const) {
      const { runtime, sessionStore, entries } = createRuntime();
      await runtime.setExecutionEngine(external);
      await ensureSessionPersisted.call(internal(runtime), "first input", trace);
      expect(engineEntries(entries)).toMatchObject([{ data: external }]);

      const restored = createRuntime();
      Object.assign(internal(restored.runtime), { sessionStore, sessionId: runtime.getSessionId() });
      await restored.runtime.restoreExecutionEngine();
      expect(restored.runtime.getExecutionEngine()).toEqual(external);
    }
  });

  it("WorkBuddy / MiniMax Code 运行时不可用时按引擎给出错误码", async () => {
    for (const [external, reasonCode, label] of [
      [{ kind: "workbuddy", modelId: "custom-local:group/v2" }, "engine.workbuddyUnavailable", "WorkBuddy CLI"],
      [{ kind: "minimax", modelId: "minimax/MiniMax-M3" }, "engine.minimaxUnavailable", "MiniMax Code"],
    ] as const) {
      const saveSessionEntry = vi.fn(async () => {});
      const runtime = createTestAgentRuntime(createSessionId(`execution-engine-${external.kind}`), { modelSelection: selection }, {
        eventStore: createTestSessionEventStore(),
        sessionStore: { saveSessionEntry } as unknown as SessionStorePort,
      });
      let caught: unknown;
      try {
        await runtime.setExecutionEngine(external);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ message: `${label} execution engine is unavailable`, reasonCode });
      expect(runtime.getExecutionEngine()).toEqual({ kind: "zcode" });
      expect(saveSessionEntry).not.toHaveBeenCalled();
    }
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
