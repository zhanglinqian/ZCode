/**
 * workflowRuns 归约的 `task-updated` 分支（packages/shared/.../workflow-runs-tasks.ts）：
 * upsert 幂等、水位、maxTasks 截断、resume 剥非终态、run-settled 清算、以及旧 schema 兼容。
 */

import { describe, expect, it } from "vitest";
import {
  reduceWorkflowRunsState,
  WORKFLOW_RUNS_LIMITS,
  workflowRunSchema,
  workflowRunsStateSchema,
  type WorkflowRunProgressEnvelope,
  type WorkflowRunsState,
} from "@zcode/shared/zcode-protocol-v4";
import type { RunEvent } from "@zcode/dynamic-workflow";
import { toProgressPayload } from "../src/app/dynamic-workflow-run-progress-payload.js";

const RUN = "dwfrun-tasks";

const envelope = (
  eventType: string,
  sequence: number,
  payload: Record<string, unknown> = {},
): WorkflowRunProgressEnvelope => ({
  runId: RUN,
  sequence,
  eventType,
  payload,
});

const runStarted = (sequence = 1) =>
  envelope("run-started", sequence, { caps: { maxConcurrency: 1 } });

const taskUpdated = (
  sequence: number,
  name: string,
  status: string,
  extra: Record<string, unknown> = {},
) =>
  envelope("task-updated", sequence, {
    instance: { siteId: "task#1", ordinal: sequence },
    name,
    status,
    ...extra,
  });

function applyAll(
  events: readonly WorkflowRunProgressEnvelope[],
  start?: WorkflowRunsState,
): WorkflowRunsState | undefined {
  let state = start;
  for (const event of events) state = reduceWorkflowRunsState(state, event) ?? state;
  return state;
}

const tasksOf = (state: WorkflowRunsState | undefined) => state?.runs[0]?.tasks;

describe("workflowRuns reducer — task-updated", () => {
  it("按名字 upsert：queued → running → done 是一行，phaseName 随事件到达", () => {
    const state = applyAll([
      runStarted(1),
      taskUpdated(2, "macOS 构建", "queued", { detail: "构建机：Mac", phaseName: "构建" }),
      taskUpdated(3, "macOS 构建", "running", { detail: "构建机：Mac · 构建中", phaseName: "构建" }),
      taskUpdated(4, "macOS 构建", "done", { detail: "构建机：Mac · 已通过验包", phaseName: "构建" }),
      taskUpdated(5, "Windows 构建", "queued", { phaseName: "构建" }),
    ]);

    expect(tasksOf(state)).toEqual([
      {
        name: "macOS 构建",
        status: "done",
        detail: "构建机：Mac · 已通过验包",
        phaseName: "构建",
      },
      { name: "Windows 构建", status: "queued", phaseName: "构建" },
    ]);
    // 归约出的状态必须过 strict schema。
    expect(workflowRunsStateSchema.parse(state)).toEqual(state);
  });

  it("逐字节相同的事件重放返回 null（不抬 revision）", () => {
    const first = applyAll([runStarted(1), taskUpdated(2, "macOS 构建", "running")]);
    const duplicate = reduceWorkflowRunsState(
      first,
      taskUpdated(2, "macOS 构建", "running"),
    );
    expect(duplicate).toBeNull();
  });

  it("水位之后的事件可以把已有行更新成新状态，重复内容仍是 null", () => {
    let state = applyAll([runStarted(1), taskUpdated(2, "macOS 上传", "queued")]);
    state = reduceWorkflowRunsState(state, taskUpdated(3, "macOS 上传", "running"))!;
    state = reduceWorkflowRunsState(state, taskUpdated(4, "macOS 上传", "running"))!;
    expect(tasksOf(state)).toEqual([{ name: "macOS 上传", status: "running" }]);
    expect(reduceWorkflowRunsState(state, taskUpdated(4, "macOS 上传", "running"))).toBeNull();
  });

  it("重放（未抬水位）的事件不得把被触界拒掉的新行放回表里", () => {
    const events: WorkflowRunProgressEnvelope[] = [runStarted(1)];
    for (let index = 0; index < WORKFLOW_RUNS_LIMITS.maxTasks; index += 1) {
      events.push(taskUpdated(index + 2, `任务 ${index}`, "queued"));
    }
    let state = applyAll(events)!;
    // 第 maxTasks + 1 个名字：整轮水位已抬，但表满 → 拒新并置 truncated。
    state = reduceWorkflowRunsState(state, taskUpdated(999, "溢出任务", "queued"))!;
    expect(tasksOf(state)).toHaveLength(WORKFLOW_RUNS_LIMITS.maxTasks);
    expect(state.runs[0]?.truncated).toBe(true);
    // 重放那条被拒事件（水位更低）也不应入座。
    state = reduceWorkflowRunsState(state, taskUpdated(998, "溢出任务", "queued")) ?? state;
    expect(tasksOf(state)?.some((task) => task.name === "溢出任务")).toBe(false);
    // 但已有行仍可更新，哪怕来自重放事件。
    state = reduceWorkflowRunsState(state, taskUpdated(500, "任务 0", "done"))!;
    expect(tasksOf(state)?.[0]).toEqual({ name: "任务 0", status: "done" });
  });

  it("run-started 重臂剥掉非终态行、保留终态行；全剥光时整个键缺席", () => {
    const withMixed = applyAll([
      runStarted(1),
      taskUpdated(2, "完成的任务", "done"),
      taskUpdated(3, "失败的任务", "failed"),
      taskUpdated(4, "跳过的任务", "skipped"),
      taskUpdated(5, "排队中", "queued"),
      taskUpdated(6, "跑着的", "running"),
    ]);
    const restarted = reduceWorkflowRunsState(withMixed, runStarted(7));
    expect(tasksOf(restarted)?.map((task) => [task.name, task.status])).toEqual([
      ["完成的任务", "done"],
      ["失败的任务", "failed"],
      ["跳过的任务", "skipped"],
    ]);

    const onlyRunning = applyAll([runStarted(1), taskUpdated(2, "跑着的", "running")]);
    const emptied = reduceWorkflowRunsState(onlyRunning, runStarted(3));
    expect(tasksOf(emptied)).toBeUndefined();
  });

  it("run-settled 把仍未终态的行归 skipped（queued / running）", () => {
    const state = applyAll([
      runStarted(1),
      taskUpdated(2, "已封存", "done"),
      taskUpdated(3, "排队中", "queued", { detail: "等待构建完成" }),
      taskUpdated(4, "上传中", "running"),
      envelope("run-settled", 5, { status: "errored" }),
    ]);
    expect(tasksOf(state)).toEqual([
      { name: "已封存", status: "done" },
      { name: "排队中", status: "skipped", detail: "等待构建完成" },
      { name: "上传中", status: "skipped" },
    ]);
  });

  it("残缺输入被忽略（未知状态 / 空名字），已有行保持", () => {
    const state = applyAll([
      runStarted(1),
      taskUpdated(2, "macOS 构建", "running"),
      taskUpdated(3, "macOS 构建", "bogus"),
      taskUpdated(4, "   ", "done"),
    ]);
    expect(tasksOf(state)).toEqual([{ name: "macOS 构建", status: "running" }]);
  });

  it("旧 schema 兼容：没有 tasks 键的 run 仍能解析，带 tasks 的也能解析", () => {
    const legacy = workflowRunSchema.parse({
      runId: "old",
      status: "running",
      usage: { spentTokens: 0, nodesUsed: 0 },
      actors: [],
      nodes: [],
      lastEventSequence: 1,
    });
    expect(legacy.tasks).toBeUndefined();

    const withTasks = workflowRunSchema.parse({
      ...legacy,
      tasks: [{ name: "macOS 构建", status: "running", phaseName: "构建" }],
    });
    expect(withTasks.tasks).toEqual([{ name: "macOS 构建", status: "running", phaseName: "构建" }]);
  });

  it("接缝：引擎的 task-updated 事件经 toProgressPayload 后带 phaseName / detail 进 reducer", () => {
    let state = reduceWorkflowRunsState(undefined, runStarted(1))!;
    const event: Extract<RunEvent, { type: "task-updated" }> = {
      type: "task-updated",
      instance: { siteId: "task#1", ordinal: 1 },
      name: "macOS 构建",
      status: "running",
      detail: "构建机：Mac · 构建中",
      phaseName: "构建",
    };
    const payload = toProgressPayload({ event, runId: RUN, sequence: 2 });
    state =
      reduceWorkflowRunsState(state, payload as WorkflowRunProgressEnvelope) ?? state;
    expect(tasksOf(state)).toEqual([
      {
        name: "macOS 构建",
        status: "running",
        detail: "构建机：Mac · 构建中",
        phaseName: "构建",
      },
    ]);
  });
});
