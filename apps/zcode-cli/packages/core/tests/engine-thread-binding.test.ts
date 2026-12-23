import { describe, expect, it } from "vitest";
import { createSessionId } from "@zcode/contracts";
import {
  beginEngineThreadExecution,
  claimEngineThreadContinuation,
  commitEngineThreadBinding,
} from "../src/runtime/methods/engine-thread-binding.js";

type MutableEntry = Record<string, unknown>;

function entry(role: "user" | "assistant", content: string): MutableEntry {
  return {
    message: { role, content },
    ...(role === "user" ? { metadata: { source: "real_user" } } : {}),
  };
}

function attachment(source: string, content: string): MutableEntry {
  return { kind: "attachment", content, metadata: { source } };
}

function runtimeOf(entries: MutableEntry[]) {
  const stored: unknown[] = [];
  const runtime = {
    sessionId: createSessionId("s"),
    sessionStore: {
      sessionEntries: async () => stored.map((data, index) => ({ data, id: `e${index}` })),
      saveSessionEntry: async (value: { data: unknown }) => {
        stored.length = 0;
        stored.push(value.data);
      },
    },
    messageHistory: { borrowReadOnlyRuntimeEntries: () => entries },
    getExecutionEngine: () => ({ kind: "codex", modelId: "m" }),
    config: { mode: "build" },
    getPlanEnabled: () => false,
    workingDirectory: "/w",
    workspaceRoot: "/w",
    getActiveTurnInfo: () => ({
      kind: "regular",
      queueLength: 0,
      steerable: true,
      turnId: "t1",
    }),
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
  };
  return runtime;
}

const IDENTITY = "runtime-1";

describe("engine thread binding", () => {
  it("成功回合提交 clean 绑定，下一轮只追加用户输入时可续接", async () => {
    const entries = [entry("user", "a"), entry("assistant", "b")];
    const runtime = runtimeOf(entries);
    await beginEngineThreadExecution.call(runtime, "th1", IDENTITY);
    await commitEngineThreadBinding.call(runtime);
    entries.push(entry("user", "c"));
    await expect(claimEngineThreadContinuation.call(runtime, IDENTITY)).resolves.toBe("th1");
  });

  it("历史前缀被改写时不续接", async () => {
    const entries = [entry("user", "a"), entry("assistant", "b")];
    const runtime = runtimeOf(entries);
    await beginEngineThreadExecution.call(runtime, "th1", IDENTITY);
    await commitEngineThreadBinding.call(runtime);
    entries[1] = entry("assistant", "rewritten");
    entries.push(entry("user", "c"));
    await expect(claimEngineThreadContinuation.call(runtime, IDENTITY)).resolves.toBeUndefined();
  });

  it("compact 边界后的摘要可增量补入并续接", async () => {
    const entries = [entry("user", "a"), entry("assistant", "b")];
    const runtime = runtimeOf(entries);
    await beginEngineThreadExecution.call(runtime, "th1", IDENTITY);
    await commitEngineThreadBinding.call(runtime);
    entries.splice(0, entries.length,
      { message: { role: "user", content: "summary" }, metadata: { compactBoundary: { boundaryId: "compact-1" } } },
      entry("user", "next"),
    );
    const gap: unknown[] = [];
    await expect(claimEngineThreadContinuation.call(runtime, IDENTITY, (items) => gap.push(...items))).resolves.toBe("th1");
    expect(gap).toEqual([{ role: "user", content: "summary" }]);
    await beginEngineThreadExecution.call(runtime, "th1", IDENTITY);
    entries.push(entry("assistant", "answer"));
    await commitEngineThreadBinding.call(runtime);
    entries.push(entry("user", "again"));
    const nextGap: unknown[] = [];
    await expect(claimEngineThreadContinuation.call(runtime, IDENTITY, (items) => nextGap.push(...items))).resolves.toBe("th1");
    expect(nextGap).toEqual([]);
    entries[2] = entry("assistant", "rewritten after compact");
    await expect(claimEngineThreadContinuation.call(runtime, IDENTITY, () => {})).resolves.toBeUndefined();
  });

  it("未提交 clean 的 dirty 绑定不续接", async () => {
    const entries = [entry("user", "a"), entry("assistant", "b")];
    const runtime = runtimeOf(entries);
    await beginEngineThreadExecution.call(runtime, "th1", IDENTITY);
    entries.push(entry("user", "c"));
    await expect(claimEngineThreadContinuation.call(runtime, IDENTITY)).resolves.toBeUndefined();
  });

  it("运行入口指纹变化时不续接", async () => {
    const entries = [entry("user", "a"), entry("assistant", "b")];
    const runtime = runtimeOf(entries);
    await beginEngineThreadExecution.call(runtime, "th1", IDENTITY);
    await commitEngineThreadBinding.call(runtime);
    entries.push(entry("user", "c"));
    await expect(claimEngineThreadContinuation.call(runtime, "other-runtime")).resolves.toBeUndefined();
  });

  it("重复注入的既有上下文不算新内容，新增运行时上下文则回退", async () => {
    const entries = [attachment("environment", "# Environment\nshell: zsh"), entry("user", "a"), entry("assistant", "b")];
    const runtime = runtimeOf(entries);
    await beginEngineThreadExecution.call(runtime, "th1", IDENTITY);
    await commitEngineThreadBinding.call(runtime);
    entries.push(attachment("environment", "# Environment update\n - Shell: zsh (was unknown)"), entry("user", "c"));
    await expect(claimEngineThreadContinuation.call(runtime, IDENTITY)).resolves.toBe("th1");

    const runtime2 = runtimeOf(entries);
    entries.push(entry("assistant", "d"));
    await beginEngineThreadExecution.call(runtime2, "th2", IDENTITY);
    await commitEngineThreadBinding.call(runtime2);
    entries.push(attachment("todo_reminder", "# New todo state"), entry("user", "e"));
    await expect(claimEngineThreadContinuation.call(runtime2, IDENTITY)).resolves.toBeUndefined();
  });
});

it("切回 Codex 只补入其他引擎追加的历史", async () => {
  const entries = [entry("user", "a"), entry("assistant", "b")];
  const runtime = runtimeOf(entries);
  await beginEngineThreadExecution.call(runtime, "th1", IDENTITY);
  await commitEngineThreadBinding.call(runtime);
  entries.push(entry("user", "other"), entry("assistant", "result"), entry("user", "back"));
  const gap: unknown[] = [];
  expect(await claimEngineThreadContinuation.call(runtime, IDENTITY, (items) => gap.push(...items))).toBe("th1");
  expect(gap).toEqual([{ role: "user", content: "other" }, { role: "assistant", content: "result" }]);
});
