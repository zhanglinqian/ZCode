import { TID_CHAT_SESSION_ACTUAL_USAGE } from "@zcode/shared/test-ids";
import type { SessionUsageState } from "@zcode/shared/zcode-protocol-v4";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";

/**
 * 会话累计实际 Token 消耗：CLI 账本权威的只读标签，独立于 context window 圈、
 * 套餐额度与应用全局统计。值来自 V4 snapshot `usage.sessionActualUsage`（绝对值），
 * 本组件不做任何累加或缓存。unknown = 账本不可用，明确显示未知，不用 0 伪装；
 * partial 表示历史事实不全，金额旁带标记；快照缺字段（旧 CLI）时不渲染。
 */
export function SessionActualUsageLabel({
  usage,
  locale,
}: {
  usage: SessionUsageState | null;
  locale: string;
}) {
  const { intl } = useZCodeIntl();
  const actual = usage?.sessionActualUsage;
  if (!actual) return null;
  const known = actual.completeness !== "unknown";
  const label = known
    ? intl.formatMessage(
        { id: "chat.sessionActualUsage.label" },
        { tokens: formatCompactTokenNumber(locale, actual.totalTokens) },
      )
    : intl.formatMessage({ id: "chat.sessionActualUsage.unknown" });
  const detail = known
    ? intl.formatMessage(
        { id: "chat.sessionActualUsage.detail" },
        {
          input: actual.inputTokens.toLocaleString(locale),
          output: actual.outputTokens.toLocaleString(locale),
          reasoning: actual.reasoningTokens.toLocaleString(locale),
          cacheRead: actual.cacheReadTokens.toLocaleString(locale),
          cacheWrite: actual.cacheWriteTokens.toLocaleString(locale),
          requests: actual.modelRequestCount.toLocaleString(locale),
        },
      )
    : null;
  return (
    <ControlHintTooltip
      standalone
      side="top"
      title={
        <div className="space-y-1 text-ui-sm">
          {detail ? <div className="whitespace-pre-line">{detail}</div> : null}
          <div className="text-foreground-subtle">
            {intl.formatMessage({
              id:
                actual.completeness === "complete"
                  ? "chat.sessionActualUsage.complete"
                  : actual.completeness === "partial"
                    ? "chat.sessionActualUsage.partial"
                    : "chat.sessionActualUsage.unknownHint",
            })}
          </div>
        </div>
      }
    >
      <span
        className="inline-flex shrink-0 cursor-default items-center text-ui-sm text-foreground-subtle tabular-nums"
        data-testid={TID_CHAT_SESSION_ACTUAL_USAGE}
        data-completeness={actual.completeness}
        data-total={actual.totalTokens}
      >
        {label}
      </span>
    </ControlHintTooltip>
  );
}
