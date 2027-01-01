/**
 * engine.ts 顶到 oxlint max-lines 上限（400 行），把 `task()` 的发布路径拆到本文件；
 * 公开面仍从 engine.ts 导出。与 engine-report.ts 同构：自由函数经 {@link EngineState} 接缝
 * 读写引擎状态，WorkflowEngine.task 只是薄委托。
 */

import { inputHash } from "./hash.js";
import { hashMismatch } from "./hash-mismatch.js";
import { TASK_STATUSES, type TaskStatus } from "./types.js";
import { WorkflowError } from "./types.js";
import type { EngineState } from "./engine-state.js";

/** task 的 run 级条数上限。与 report 的 65,536 同值：10 秒一轮 × 5 行 × 一整天也远够不着。 */
const TASK_CAPS = { maxPerRun: 65_536 } as const;

/** detail 的展示上界（字符）。进度文本该是一行；更长的内容归 log() 或 report()。 */
const TASK_DETAIL_MAX_CHARS = 200;

/**
 * 更新一行具名任务（Boundary A 的 `task`）。同步、无返回值、无 driver 往返：
 * 落一行 journal + 发一个事件就结束。与 publishReport 同一个骨架：
 *
 * 1. **replay 命中即跳过**。`inputHash` 刻意**只覆盖 name**（status/detail 是同一调用点上
 *    随进度变化的易变文本）：逐字节相同脚本的 resume 里名字逐字相同，命中永不失配；把它
 *    们加进哈希输入的唯一效果，是让一个经 journal 重放出不同百分比的长上传在 resume 时
 *    InputHashMismatch。跳过即保留首世记录的那次更新——UI 的历史在会话事件流里。
 * 2. **上限先于落库**：条数超限 failRun（void 返回没有拒绝通道，与 report 同一条论证）。
 *    计数用 `countNodes(kind:"task")` 现查而不是内存 tally：跨 resume 连续，且每 10 秒一次
 *    的查询代价可以忽略。
 * 3. **一次写**：`completed`，`result` 存 `{name, status, detail}` 全量（transcript/事件日志
 *    的读者要看到这条更新说了什么，不只是「有这一次」）。
 */
export function publishTask(
  state: EngineState,
  siteId: string,
  name: string,
  status: string,
  detail?: string,
): void {
  if (state.isRunSettled()) return; // 与 log 同：结算之后不再受理
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    state.failRun(
      new WorkflowError(
        "TaskInvalid",
        `task() at site ${siteId} was given an empty name. A task row is keyed by its name; ` +
          `give it a non-empty name (e.g. "windows 构建").`,
      ),
    );
    return;
  }
  if (!TASK_STATUSES.includes(status as TaskStatus)) {
    state.failRun(
      new WorkflowError(
        "TaskInvalid",
        `task() at site ${siteId} was given status ${JSON.stringify(status)}, which is not one ` +
          `of the closed set: ${TASK_STATUSES.join(", ")}.`,
      ),
    );
    return;
  }

  const ordinal = state.nextOrdinal(siteId);
  const instance = { siteId, ordinal };
  // 只比对哈希、不读 result（engine-report.ts「Reading the journal」的同一条省法）。
  const hash = inputHash({ name: trimmed });
  const recorded = state.journal.getNode(state.runId, siteId, ordinal, { withResult: false });
  if (recorded !== undefined) {
    if (recorded.inputHash !== hash) {
      state.failRun(hashMismatch(instance, recorded.inputHash, hash));
      return;
    }
    return; // replay 去重：静默跳过（无事件、不重复 append）
  }

  const count = state.journal.countNodes(state.runId, "task");
  if (count >= TASK_CAPS.maxPerRun) {
    state.failRun(
      new WorkflowError(
        "TaskCapExceeded",
        `This run already recorded ${count} task updates, the maximum. Update tasks as ` +
          `states change, not on a fixed timer.`,
      ),
    );
    return;
  }

  const boundedDetail = detail === undefined ? undefined : detail.slice(0, TASK_DETAIL_MAX_CHARS);
  state.journal.putNode({
    runId: state.runId,
    siteId,
    ordinal,
    kind: "task",
    inputHash: hash,
    status: "completed",
    result: {
      name: trimmed,
      status,
      ...(boundedDetail === undefined ? {} : { detail: boundedDetail }),
    },
  });
  state.record({
    type: "task-updated",
    instance,
    name: trimmed,
    status: status as TaskStatus,
    ...(boundedDetail === undefined ? {} : { detail: boundedDetail }),
  });
}
