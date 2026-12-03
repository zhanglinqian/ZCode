import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { ProjectTree } from "@/project-sidebar/contract.js";
import {
  getTaskListAttention,
  getTaskListRowActivity,
  isTaskListRowActive,
} from "@/v4/taskListRowActivity.js";

export interface DeviceTaskCounts {
  running: number;
  attention: number;
  completed: number;
}
const EMPTY_COUNTS: ReadonlyMap<string, DeviceTaskCounts> = new Map();
const Context = createContext(EMPTY_COUNTS);

function countDeviceTasks(tree: ProjectTree, onlineHostIds: ReadonlySet<string>) {
  const counts = new Map<string, DeviceTaskCounts>();
  const deleted = new Set(
    (tree.deletedTasks ?? []).map((task) =>
      JSON.stringify([
        task.hostId,
        task.workspaceIdentity?.trim() || task.workspacePath,
        task.taskId,
      ]),
    ),
  );
  const seen = new Set<string>();
  for (const task of tree.tasks) {
    if (task.archived || !onlineHostIds.has(task.hostId)) continue;
    const key = JSON.stringify([
      task.hostId,
      task.workspaceIdentity?.trim() || task.workspacePath,
      task.taskId,
    ]);
    if (seen.has(key) || deleted.has(key)) continue;
    seen.add(key);
    const activity = getTaskListRowActivity(task);
    // 任务状态以已有实时 activity 为准；历史落盘 running 不能冒充正在执行。
    const kind =
      task.pendingInteraction || getTaskListAttention(task)
        ? "attention"
        : isTaskListRowActive(task)
          ? "running"
          : typeof task.unreadAt === "number" &&
              (activity ? activity.phase === "completedSuccess" : task.status !== "error")
            ? "completed"
            : null;
    if (!kind) continue;
    const current = counts.get(task.hostId) ?? { running: 0, attention: 0, completed: 0 };
    current[kind] += 1;
    counts.set(task.hostId, current);
  }
  return counts;
}

/** 同一目录 owner 的只读投影；切换设备不得把其他设备的活动从计数输入中滤掉。 */
export function ProjectDeviceTaskCountsProvider({
  tree,
  onlineHostIds,
  children,
}: {
  tree: ProjectTree;
  onlineHostIds: ReadonlySet<string>;
  children: ReactNode;
}) {
  const counts = useMemo(() => countDeviceTasks(tree, onlineHostIds), [tree, onlineHostIds]);
  return <Context.Provider value={counts}>{children}</Context.Provider>;
}

/** 无目录 owner 的嵌入式界面不展示计数，也不另起任务订阅。 */
export function useProjectDeviceTaskCounts() {
  return useContext(Context);
}
