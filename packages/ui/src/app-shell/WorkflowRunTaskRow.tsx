import type { WorkflowRunTask } from "@zcode/shared/zcode-protocol-v4";
import { cn } from "@/components/lib/utils.js";
import { STATUS_DOT } from "@/components/workflow-graph/run-status-presentation.js";
import type { StepRunStatus } from "@/components/workflow-graph/types.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * 一行**具名任务**（脚本 `task(name, status, detail?)`）：阶段卡上按端/按件列出的进度，
 * 与子代理药丸同住一站的体下、但它们是两族——药丸说的是「谁在做」，任务行说的是「这件事
 * 到哪一步了」（构建端的构建、上传队列的每端上传）。
 *
 * 状态闭集映射到既有的四值灯词汇（`STATUS_DOT`）：queued 是未到的空环、skipped 借同一个
 * 空环但**带词**（「跳过」），否则空环会把一个终态读成「还没开始」。
 */

/** task 状态 → 四值状态灯。 */
const TASK_LAMP: Record<WorkflowRunTask["status"], StepRunStatus> = {
  queued: "pending",
  running: "running",
  done: "done",
  failed: "failed",
  skipped: "pending",
};

export function WorkflowRunTaskRow({
  task,
  onOpenScript,
}: {
  task: WorkflowRunTask;
  /** 开脚本 transcript tab、落到这一站；缺席即行（失败行）没有打开入口。 */
  onOpenScript?: () => void;
}) {
  const { intl } = useZCodeIntl();
  const statusLabel = intl.formatMessage({
    id: `chat.toolCall.workflow.run.task.status.${task.status}`,
  });
  const lamp = TASK_LAMP[task.status];
  const failed = task.status === "failed";
  // 失败原因与说明都只取首行：任务行是一行一条，完整文本留在 title 上。
  const detail = task.detail === undefined ? undefined : task.detail.split(/\r?\n/, 1)[0];
  return (
    <div
      className="flex min-w-0 items-start gap-2 rounded-lg bg-surface px-2 py-1.5"
      data-task-name={task.name}
      data-task-status={task.status}
      data-testid="workflow-run-task"
      title={task.detail ?? task.name}
    >
      <span
        aria-label={statusLabel}
        className={cn(
          "mt-1.5 size-2 shrink-0 rounded-full",
          STATUS_DOT[lamp],
          lamp === "pending" && "bg-transparent",
        )}
        data-testid="workflow-run-task-lamp"
        role="img"
        title={statusLabel}
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span
            className={cn(
              "min-w-0 truncate text-ui-sm",
              failed ? "text-destructive" : "text-foreground",
            )}
            data-testid="workflow-run-task-name"
          >
            {task.name}
          </span>
          {/* 只有 skipped 把状态词写出来：空环灯与 queued 同形，词是唯一的区分。 */}
          {task.status === "skipped" ? (
            <span className="shrink-0 text-ui-xs text-foreground-subtlest">{statusLabel}</span>
          ) : null}
        </div>
        {detail === undefined ? null : (
          <p
            className="truncate text-ui-xs text-foreground-subtle"
            data-testid="workflow-run-task-detail"
          >
            {detail}
          </p>
        )}
        {failed && onOpenScript !== undefined ? (
          <button
            className="mt-0.5 text-ui-xs text-foreground-subtle underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
            data-testid="workflow-run-task-open-script"
            onClick={onOpenScript}
            type="button"
          >
            {intl.formatMessage({ id: "chat.toolCall.workflow.run.task.openScript" })}
          </button>
        ) : null}
      </div>
    </div>
  );
}
