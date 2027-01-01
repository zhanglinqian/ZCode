/**
 * 引擎侧的具名任务行（`task(name, status, detail?)`，engine-task.ts）：
 * 站点 × ordinal 落 `dwf_node {kind:"task"}`、发 `task-updated`、replay 静默跳过、
 * 词法出生阶段戳（sitePhases 优先、动态当前阶段兜底）、参数校验。
 */

import { describe, expect, it } from "vitest";
import {
  InMemoryJournalStore,
  WorkflowEngine,
  type TaskStatus,
  type WorkflowError,
} from "../../src/engine/index.js";
import { FakeDriver } from "./fake-driver.js";

const RUN = "run";

function setup(
  opts: {
    journal?: InMemoryJournalStore;
    sitePhases?: ReadonlyMap<string, string>;
  } = {},
) {
  const journal = opts.journal ?? new InMemoryJournalStore();
  const driver = new FakeDriver(journal, {});
  const engine = new WorkflowEngine({
    runId: RUN,
    driver,
    caps: { maxConcurrency: 16 },
    askSpecs: new Map(),
    validate: () => [],
    ...(opts.sitePhases === undefined ? {} : { sitePhases: opts.sitePhases }),
  });
  return { journal, driver, engine };
}

/** 捕获一次 run 级失败（failRun 后 settled 兑现为 errored）。 */
async function failure(engine: WorkflowEngine): Promise<WorkflowError> {
  const settlement = await engine.settled;
  if (settlement.status !== "errored")
    throw new Error(`expected errored, got ${settlement.status}`);
  return settlement.error;
}

describe("publishTask — 具名任务行", () => {
  it("落 completed 的 task 行并发 task-updated 事件（实例、名字、状态、detail 都在）", () => {
    const { journal, driver, engine } = setup();
    engine.task("task#1", "macOS 构建", "queued", "构建机：Mac");

    const node = journal.getNode(RUN, "task#1", 1);
    expect(node?.kind).toBe("task");
    expect(node?.status).toBe("completed");
    expect(node?.result).toEqual({ name: "macOS 构建", status: "queued", detail: "构建机：Mac" });

    const events = driver.eventsOfType("task-updated");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      instance: { ordinal: 1, siteId: "task#1" },
      name: "macOS 构建",
      status: "queued",
      detail: "构建机：Mac",
    });
  });

  it("同一站点重复调用 ordinal 递增（循环里的同一处更新按次落行）", () => {
    const { journal, engine } = setup();
    engine.task("task#1", "macOS 上传", "running", "队列 1/4 · 40%");
    engine.task("task#1", "macOS 上传", "running", "队列 1/4 · 90%");
    engine.task("task#1", "macOS 上传", "done", "已封存");

    expect(journal.listNodes(RUN, { kinds: ["task"], withResult: true })).toHaveLength(3);
    expect(journal.getNode(RUN, "task#1", 3)?.result).toEqual({
      name: "macOS 上传",
      status: "done",
      detail: "已封存",
    });
  });

  it("词法出生阶段优先（sitePhases），不在表里的退回动态当前阶段", () => {
    const { driver, engine } = setup({
      sitePhases: new Map([
        ["task#1", "build"],
        ["task#2", "upload"],
      ]),
    });
    engine.enterPhase("other");
    engine.task("task#1", "macOS 构建", "running");
    engine.task("task#2", "macOS 上传", "done");
    engine.task("task#3", "未登记的任务", "queued");

    const events = driver.eventsOfType("task-updated");
    expect(events.map((event) => event.phaseName)).toEqual(["build", "upload", "other"]);
  });

  it("replay 命中即静默跳过：不重发事件、不新增行；status/detail 变化不算失配", async () => {
    const journal = new InMemoryJournalStore();
    const first = setup({ journal });
    first.engine.task("task#1", "Windows 构建", "queued", "构建机：ROG-9 Windows");
    first.engine.complete(undefined);

    const resumed = setup({ journal });
    // 逐字节相同的脚本会在同一站点重发同一次调用（横竖 status/detail 是易变进度文本）。
    resumed.engine.task("task#1", "Windows 构建", "done", "另一段进度文本");
    expect(resumed.driver.eventsOfType("task-updated")).toEqual([]);
    expect(journal.listNodes(RUN, { kinds: ["task"], withResult: true })).toHaveLength(1);
    const node = journal.getNode(RUN, "task#1", 1);
    expect(node?.result).toEqual({
      name: "Windows 构建",
      status: "queued",
      detail: "构建机：ROG-9 Windows",
    });
  });

  it("同一站点/ordinal 换了名字是 InputHashMismatch（哈希只覆盖名字）", async () => {
    const journal = new InMemoryJournalStore();
    const first = setup({ journal });
    first.engine.task("task#1", "Windows 构建", "queued");
    first.engine.complete(undefined);

    const resumed = setup({ journal });
    resumed.engine.task("task#1", "Linux 构建", "queued");
    const error = await failure(resumed.engine);
    expect(error.code).toBe("InputHashMismatch");
  });

  it("空名字与闭集之外的状态整轮失败（TaskInvalid）", async () => {
    const empty = setup();
    empty.engine.task("task#1", "   ", "queued");
    expect((await failure(empty.engine)).code).toBe("TaskInvalid");

    const bad = setup();
    bad.engine.task("task#1", "构建", "in-progress" as TaskStatus);
    expect((await failure(bad.engine)).code).toBe("TaskInvalid");
    expect(bad.driver.eventsOfType("task-updated")).toEqual([]);
  });

  it("detail 在落库前截到 200 字符", () => {
    const { journal, driver, engine } = setup();
    const long = "嗯".repeat(500);
    engine.task("task#1", "Linux 构建", "failed", long);

    const node = journal.getNode(RUN, "task#1", 1);
    expect((node?.result as { detail?: string } | undefined)?.detail).toHaveLength(200);
    expect(driver.eventsOfType("task-updated")[0]?.detail).toHaveLength(200);
  });

  it("结算之后不再受理（与 log 同一条纪律）", () => {
    const { driver, engine } = setup();
    engine.complete(undefined);
    engine.task("task#1", "macOS 构建", "done");
    expect(driver.eventsOfType("task-updated")).toEqual([]);
  });
});
