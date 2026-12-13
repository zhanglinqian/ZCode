// 导出器各层的文案：把 i18n 的扁平 key 组装成渲染器 / 编排层 / 落层需要的标签对象。
// 渲染器与编排层是纯函数、不读 React context，所以由这里在渲染期取好文案再传下去。
import type { Locale } from "@zcode/shared";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { ConversationExportCollectLabels } from "./collectConversationExport.js";
import type { ConversationExportUiMessages } from "./saveConversationExport.js";

/** 所有导出相关文案 key 的统一前缀。 */
const KEY_PREFIX = "conversationExport.";

/** 取一条文案。 */
function message(intl: IntlInstance, key: string, values?: Record<string, string | number>): string {
  return intl.formatMessage({ id: `${KEY_PREFIX}${key}` }, values);
}

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB"] as const;

/** 字节数的人类可读形式；数字写法跟随界面 locale。 */
export function makeFormatBytes(locale: Locale): (bytes: number) => string {
  const narrow = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  return (bytes: number) => {
    if (!Number.isFinite(bytes) || bytes < 0) return String(bytes);
    let value = bytes;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
      value /= 1024;
      unitIndex += 1;
    }
    const shown = unitIndex === 0 ? String(value) : narrow.format(value < 10 ? value : Math.round(value));
    return `${shown} ${BYTE_UNITS[unitIndex]}`;
  };
}

export interface ConversationExportLabelSet {
  /** 渲染器 + 编排层的文档正文标签（纯函数用）。 */
  labels: ConversationExportCollectLabels;
  /** toast 文案。 */
  uiMessages: ConversationExportUiMessages;
  formatBytes: (bytes: number) => string;
  /** 文档头那一行（导出时间 / 工作区 / 会话 ID）。 */
  headerMetaLine: (workspace: string, sessionId: string) => string;
}

/** 取齐一次导出需要的全部文案。调用方在渲染期调用；返回对象随 intl 与 locale 变化。 */
export function collectExportLabels(intl: IntlInstance, locale: Locale): ConversationExportLabelSet {
  const t = (key: string) => message(intl, key);
  const labels: ConversationExportCollectLabels = {
    user: t("label.user"),
    assistant: t("label.assistant"),
    reasoning: t("label.reasoning"),
    reasoningWithDuration: t("label.reasoningWithDuration"),
    toolCall: t("label.toolCall"),
    toolInput: t("label.toolInput"),
    toolOutput: t("label.toolOutput"),
    subagent: t("label.subagent"),
    turn: t("label.turn"),
    attachments: t("label.attachments"),
    attachmentEntry: t("label.attachmentEntry"),
    outputTruncatedUnavailable: t("label.outputTruncatedUnavailable"),
    outputBashTruncated: t("label.outputBashTruncated"),
    bashOutputFileGone: t("label.bashOutputFileGone"),
    imageNotEmbedded: t("label.imageNotEmbedded"),
    imageFailureUnavailable: t("label.imageFailureUnavailable"),
    imageFailureInconsistent: t("label.imageFailureInconsistent"),
    toolInProgress: t("label.toolInProgress"),
    toolError: t("label.toolError"),
    toolCancelled: t("label.toolCancelled"),
    assistantInterrupted: t("label.assistantInterrupted"),
    assistantFailed: t("label.assistantFailed"),
    inputOrigin: t("label.inputOrigin"),
    unreadableRow: t("label.unreadableRow"),
    turnStats: t("label.turnStats"),
    markerCompact: t("marker.compact"),
    markerForkNotice: t("marker.forkNotice"),
    markerForkCreated: t("marker.forkCreated"),
    markerModelChange: t("marker.modelChange"),
    markerWorktreeCreated: t("marker.worktreeCreated"),
    markerGoalSet: t("marker.goalSet"),
    markerGoalVerify: t("marker.goalVerify"),
    markerRetry: t("marker.retry"),
    markerCheckpointRestored: t("marker.checkpointRestored"),
    hookSummary: t("hook.summary"),
    hookExecution: t("hook.execution"),
    artifactEntry: t("artifact.entry"),
    subagentUnavailable: t("subagent.unavailable"),
    subagentOmitted: t("subagent.omitted"),
    outputPartiallyLost: t("label.outputPartiallyLost"),
    bashOutputStillRunning: t("label.bashOutputStillRunning"),
  };
  const uiMessages: ConversationExportUiMessages = {
    started: t("toast.started"),
    progress: t("toast.progress"),
    succeeded: t("toast.succeeded"),
    showInFileManager: t("toast.showInFileManager"),
    failed: t("toast.failed"),
    unavailable: t("toast.unavailable"),
    alreadyRunning: t("toast.alreadyRunning"),
    remoteNotReady: t("toast.remoteNotReady"),
  };
  const formatBytes = makeFormatBytes(locale);
  const timestampFormat = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "medium",
  });
  return {
    labels,
    uiMessages,
    formatBytes,
    headerMetaLine: (workspace: string, sessionId: string) =>
      message(intl, "header.meta", {
        exportedAt: timestampFormat.format(new Date()),
        workspace,
        sessionId,
      }),
  };
}
