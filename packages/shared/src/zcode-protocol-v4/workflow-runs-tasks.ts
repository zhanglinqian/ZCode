// ============================================================
// workflowRuns 归约的 `task-updated` 分支与任务行的两条终态规则
// ============================================================
// 从 workflow-runs-reducer.ts 拆出（max-lines 门），与 -holes.ts / -phases.ts 同一条先例：
// 纯函数、无时钟、无 I/O。任务行是阶段卡上按名字 upsert 的进度状态（workflow-runs.ts 的
// workflowRunTaskSchema）；本文件是它全部归约规则的唯一住处，主 switch 只留一行 case。

import { WORKFLOW_RUNS_LIMITS, type WorkflowRunState, type WorkflowRunTask } from "./workflow-runs.js";

/** `task-updated` 载荷上的状态闭集。脚本写不出集合外的值（引擎已挡），残缺输入按读不出处理。 */
const TASK_STATUSES = ["queued", "running", "done", "failed", "skipped"] as const;
type TaskStatus = (typeof TASK_STATUSES)[number];

/** 残缺输入的宽容读取：闭集之外的词一律「读不出」，沿用已知值。 */
function readTaskStatus(value: unknown): TaskStatus | undefined {
  return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value)
    ? (value as TaskStatus)
    : undefined;
}

/** 展示上界的第二道闸（引擎已按同值截断；省略号让截断可见，与 report 预览同一个习语）。 */
function boundedTaskDetail(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const limit = WORKFLOW_RUNS_LIMITS.maxTaskDetailLength;
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

function boundedTaskName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text.length === 0) return undefined;
  const limit = WORKFLOW_RUNS_LIMITS.maxPhaseNameLength;
  return text.length <= limit ? text : text.slice(0, limit);
}

function boundedTaskPhaseName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const limit = WORKFLOW_RUNS_LIMITS.maxPhaseNameLength;
  return value.length <= limit ? value : value.slice(0, limit);
}

/**
 * `task-updated` → 按 `(phaseName, name)` upsert 一行任务（表内按 name 去重、`phaseName` 是
 * 行的属性：同名行只会在同一个阶段里——名字与出生阶段都是脚本调用点的稳定事实）。
 *
 * 身份是**名字**而不是站点实例：同一行的多次更新来自同一个调用点（或复用分支的同一处），
 * 按实例去重会得到一堆「同一件事的不同时刻」。这与 nodes/actors/reports 那三张按
 * (siteId, ordinal) 去重的表是不同的族，与 artifacts 按 id 去重同族。
 *
 * `admitNew` 与 actors/nodes 同一条纪律：重放的事件（没抬过水位）可以更新已有行，但**不得
 * 把被触界拒掉的行放回表里**——它早已被计进 truncation，再列一次就是既列又拒。
 */
export function reduceTaskUpdated(
  run: WorkflowRunState,
  payload: Record<string, unknown>,
  advancesWaterMark: boolean,
): WorkflowRunState {
  const name = boundedTaskName(payload.name);
  const status = readTaskStatus(payload.status);
  if (name === undefined || status === undefined) return run;
  const detail = boundedTaskDetail(payload.detail);
  const phaseName = boundedTaskPhaseName(payload.phaseName);
  const entry: WorkflowRunTask = {
    name,
    status,
    ...(detail === undefined ? {} : { detail }),
    ...(phaseName === undefined ? {} : { phaseName }),
  };
  const current = run.tasks ?? [];
  const index = current.findIndex((item) => item.name === name);
  let list: WorkflowRunTask[];
  let truncated = false;
  if (index >= 0) {
    list = [...current];
    list[index] = entry;
  } else if (!advancesWaterMark || current.length >= WORKFLOW_RUNS_LIMITS.maxTasks) {
    // 拒新仍更新已有（触界语义与 actors/nodes 同族）。
    return current.length >= WORKFLOW_RUNS_LIMITS.maxTasks
      ? { ...run, tasks: current, truncated: true }
      : run;
  } else {
    list = [...current, entry];
  }
  return {
    ...run,
    tasks: list,
    ...(truncated || run.truncated ? { truncated: true } : {}),
  };
}

/**
 * `run-started` 重臂：剥掉**非终态**的任务行（queued / running）。与 withoutWaitingHoles 同一条
 * 论证——上一世的「进行中」在 resume 的重跑前缀里很快会被重发或越过，留着它等于让阶段卡
 * 摆一行没人推进的状态；终态行（done / failed / skipped）是跨世事实，照留。
 *
 * 注意：resume 的前缀重放会**静默跳过**已记录的 task 更新（引擎按 site × ordinal 去重），
 * 所以被剥掉的非终态行不会自动回来——它们要么在脚本继续推进时被同名更新覆盖，要么本就
 * 属于上一世已越过的路径。这正是「重臂剥非终态」想要的行为。
 */
export function withoutRunningTasks(run: WorkflowRunState): WorkflowRunState {
  const current = run.tasks;
  if (current === undefined) return run;
  const remaining = current.filter((task) => task.status !== "queued" && task.status !== "running");
  if (remaining.length === current.length) return run;
  if (remaining.length > 0) return { ...run, tasks: remaining };
  const { tasks: _emptied, ...withoutKey } = run;
  return withoutKey;
}

/**
 * `run-settled` 终态清算：仍未终态的任务行归 `skipped`。队列中断（queueFailure）之后剩余端
 * 不会再被消费，挂着「queued」等于让阶段卡显示一个永远不会发生的开始。skipped 是归约写的
 * 终态词，脚本写不出它。
 */
export function withSettledTasks(run: WorkflowRunState): WorkflowRunState {
  const current = run.tasks;
  if (current === undefined) return run;
  let changed = false;
  const settled = current.map((task) => {
    if (task.status === "queued" || task.status === "running") {
      changed = true;
      return { ...task, status: "skipped" as const };
    }
    return task;
  });
  return changed ? { ...run, tasks: settled } : run;
}
