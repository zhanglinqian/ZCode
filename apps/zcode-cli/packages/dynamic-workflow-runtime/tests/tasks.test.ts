/**
 * 端到端：脚本 `task(name, status, detail?)` 经 lowering（`__host.task`）→ 沙盒子进程
 * （child-source / protocol）→ harness 的显式分派 → 引擎落 `dwf_node {kind:"task"}` +
 * `task-updated` 事件。五层显式枚举点缺一处就会静默落回 log 或抛协议错。
 */

import { describe, expect, it } from "vitest";
import { inputHash } from "@zcode/dynamic-workflow";
import { runScript } from "./helpers.js";

const RUN = "run";

describe("e2e — task (named task rows)", () => {
  it("journals every task update and emits it with name / status / detail / phase", async () => {
    const script = [
      'phase("构建");',
      'task("macOS 构建", "queued", "构建机：Mac");',
      'task("macOS 构建", "running", "构建机：Mac · 构建中");',
      'task("macOS 构建", "done", "构建机：Mac · 已通过验包");',
      'phase("上传");',
      'task("macOS 上传", "queued", "等待构建完成");',
      "return 1;",
    ].join("\n");

    const { settlement, journal, driver } = await runScript(script);

    expect(settlement).toEqual({ status: "completed", artifact: 1 });

    // 每个静态调用点是一个站点（task#1..4），各自 ordinal 1。
    const nodes = journal
      .listNodes(RUN, { kinds: ["task"], withResult: true })
      .map((node) => `${node.siteId}@${node.ordinal}`);
    expect(nodes).toEqual(["task#1@1", "task#2@1", "task#3@1", "task#4@1"]);

    const rows = journal.listNodes(RUN, { kinds: ["task"], withResult: true });
    expect(rows.every((node) => node.status === "completed")).toBe(true);
    // inputHash 只覆盖名字：三处更新的易变 status/detail 不进哈希。
    expect(rows[0]?.inputHash).toBe(inputHash({ name: "macOS 构建" }));
    expect(rows[0]?.inputHash).toBe(rows[2]?.inputHash);
    expect(rows[0]?.result).toEqual({
      name: "macOS 构建",
      status: "queued",
      detail: "构建机：Mac",
    });

    const events = driver.eventsOfType("task-updated");
    expect(events.map((event) => [event.name, event.status, event.phaseName])).toEqual([
      ["macOS 构建", "queued", "构建"],
      ["macOS 构建", "running", "构建"],
      ["macOS 构建", "done", "构建"],
      ["macOS 上传", "queued", "上传"],
    ]);
    expect(events[2]?.detail).toBe("构建机：Mac · 已通过验包");
  });
});
