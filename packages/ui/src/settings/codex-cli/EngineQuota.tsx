import { useRef, useState } from "react";
import type { CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { PlanUsageMetricCard } from "@/settings/model-provider-section/StatusCards.js";
import { formatBalanceAmount } from "@/settings/model-provider-section/selfBalanceFormat.js";

type CodexQuota = Extract<CodexManagementResult, { kind: "quota" }>;
type DshQuota = Extract<CodexManagementResult, { kind: "dshQuota" }>;
type ResetCreditOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";

/** Codex ChatGPT 账号的额度窗口、credits 与重置卡，复用模型设置的剩余额度卡视觉。 */
export function CodexQuotaSection({
  quota,
  error,
  loading,
  onRefresh,
  onConsumeResetCredit,
}: {
  quota?: CodexQuota;
  error?: string;
  loading: boolean;
  onRefresh: () => void;
  onConsumeResetCredit?: (
    creditId: string | null,
    idempotencyKey: string,
  ) => Promise<ResetCreditOutcome | "error">;
}) {
  const { intl, locale } = useZCodeIntl();
  const [confirm, setConfirm] = useState<{ key: string; creditId: string | null } | null>(null);
  const [consumeBusy, setConsumeBusy] = useState(false);
  const [consumeResult, setConsumeResult] = useState<string | null>(null);
  // 同一张卡的网络失败重试复用同一个 key，避免上游已消费但响应丢失时重复消耗。
  const attempts = useRef(new Map<string, string>());
  const t = (key: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id: `settings.codex.${key}` }, values);
  const windowLabel = (minutes: number | null) => {
    if (minutes === 300) return t("quotaFiveHour");
    if (minutes === 10080) return t("quotaWeekly");
    if (minutes === null) return t("quota");
    if (minutes % 1440 === 0) return t("quotaDays", { days: minutes / 1440 });
    if (minutes % 60 === 0) return t("quotaHours", { hours: minutes / 60 });
    return t("quotaMinutes", { minutes });
  };
  const credits = quota?.credits;
  const creditValue = credits?.unlimited
    ? t("quotaUnlimited")
    : credits?.hasCredits && credits.balance !== null && credits.balance !== undefined
      ? Number.isFinite(Number(credits.balance))
        ? new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(
            Number(credits.balance),
          )
        : credits.balance
      : undefined;
  const resetCredits = quota?.resetCredits;
  const creditStatusLabel = (status: string) => {
    if (status === "available") return t("resetCreditStatusAvailable");
    if (status === "redeeming") return t("resetCreditStatusRedeeming");
    if (status === "redeemed") return t("resetCreditStatusRedeemed");
    return t("resetCreditStatusUnknown");
  };
  const outcomeMessage = (outcome: ResetCreditOutcome | "error") => {
    if (outcome === "reset") return t("resetCreditOutcomeReset");
    if (outcome === "nothingToReset") return t("resetCreditOutcomeNothing");
    if (outcome === "noCredit") return t("resetCreditOutcomeNoCredit");
    if (outcome === "alreadyRedeemed") return t("resetCreditOutcomeAlready");
    return t("resetCreditFailed");
  };
  const requestConsume = (creditId: string | null) => {
    const key = creditId ?? "__next__";
    let idempotencyKey = attempts.current.get(key);
    if (!idempotencyKey) {
      idempotencyKey = crypto.randomUUID();
      attempts.current.set(key, idempotencyKey);
    }
    setConsumeResult(null);
    setConfirm({ key, creditId });
  };
  const runConsume = async () => {
    if (!confirm || !onConsumeResetCredit) return;
    const current = confirm;
    const idempotencyKey = attempts.current.get(current.key);
    if (!idempotencyKey) return;
    setConsumeBusy(true);
    try {
      const outcome = await onConsumeResetCredit(current.creditId, idempotencyKey);
      if (outcome !== "error") attempts.current.delete(current.key);
      setConsumeResult(outcome);
      setConfirm(null);
    } finally {
      setConsumeBusy(false);
    }
  };
  const hasListedCredit = Boolean(resetCredits?.credits?.length);
  const showNextCreditButton =
    Boolean(onConsumeResetCredit) &&
    Boolean(resetCredits) &&
    resetCredits!.availableCount > 0 &&
    !hasListedCredit;
  const showConfirm = Boolean(confirm && onConsumeResetCredit);

  return (
    <div
      className="space-y-2"
      data-testid="codex-quota"
      data-state={error ? "error" : quota ? "ready" : loading ? "loading" : "idle"}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-ui-base font-medium">{t("quota")}</h3>
        <Button
          size="sm"
          variant="outline"
          disabled={loading || consumeBusy}
          onClick={onRefresh}
          data-testid="codex-quota-refresh"
        >
          {t(loading && !quota ? "loading" : "refreshQuota")}
        </Button>
      </div>
      {error ? (
        <p
          role="status"
          data-testid="codex-quota-error"
          className="text-ui-sm text-foreground-subtle"
        >
          {t(error === "quotaUnavailable" ? "quotaUnavailable" : "quotaFailed")}
        </p>
      ) : !quota ? (
        loading ? (
          <p role="status" className="text-ui-sm text-foreground-subtle">
            {t("loading")}
          </p>
        ) : null
      ) : (
        <>
          {quota.windows.length > 0 ? (
            <div className="flex w-full gap-2 max-sm:flex-col">
              {quota.windows.map((window) => (
                <PlanUsageMetricCard
                  key={window.key}
                  label={windowLabel(window.windowMinutes)}
                  limit={{
                    type: "CODEX_RATE_LIMIT",
                    percentage: window.usedPercent,
                    ...(window.resetsAt ? { nextResetTime: window.resetsAt } : {}),
                    usageDetails: [],
                  }}
                  progressColor={
                    window.key === "primary"
                      ? "var(--color-usage-chart-1)"
                      : "var(--color-usage-chart-2)"
                  }
                  resetTimeFormat={window.windowMinutes === 10080 ? "date" : "dateTime"}
                />
              ))}
            </div>
          ) : null}
          {creditValue !== undefined ? (
            <div className="flex min-w-0 items-baseline justify-between gap-2 rounded-lg bg-surface p-3">
              <span className="min-w-0 truncate text-ui-base font-medium text-foreground">
                {t("quotaCredits")}
              </span>
              <span className="shrink-0 text-ui-lg font-semibold text-foreground">
                {creditValue}
              </span>
            </div>
          ) : null}
          {resetCredits ? (
            <div
              className="space-y-2 rounded-lg bg-surface p-3"
              data-testid="codex-reset-credits"
              data-available={resetCredits.availableCount}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-ui-base font-medium">{t("resetCredits")}</h4>
                <span className="text-ui-sm text-foreground-subtle">
                  {t("resetCreditsAvailable", { count: resetCredits.availableCount })}
                </span>
              </div>
              {resetCredits.availableCount === 0 ? (
                <p className="text-ui-sm text-foreground-subtle">{t("resetCreditsNone")}</p>
              ) : null}
              {hasListedCredit ? (
                <ul className="space-y-1">
                  {resetCredits.credits!.map((credit) => {
                    const available = credit.status === "available";
                    const title =
                      credit.title?.trim() ||
                      (credit.resetType === "codexRateLimits"
                        ? t("resetCreditCodexRateLimits")
                        : t("resetCreditGeneric"));
                    const expiry =
                      credit.expiresAt === null
                        ? t("resetCreditNeverExpires")
                        : t("resetCreditExpires", {
                            date: new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(
                              new Date(credit.expiresAt),
                            ),
                          });
                    return (
                      <li
                        key={credit.id}
                        data-credit-id={credit.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-2 py-1.5"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <p className="truncate text-ui-base">{title}</p>
                          <p className="text-ui-xs text-foreground-subtle">
                            {credit.description?.trim() ? `${credit.description.trim()} · ` : ""}
                            {expiry} · {creditStatusLabel(credit.status)}
                          </p>
                        </div>
                        {available && onConsumeResetCredit ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={consumeBusy}
                            data-testid={`reset-credit-use-${credit.id}`}
                            onClick={() => requestConsume(credit.id)}
                          >
                            {t("resetCreditUse")}
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              {showNextCreditButton ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={consumeBusy}
                  data-testid="reset-credit-use-next"
                  onClick={() => requestConsume(null)}
                >
                  {t("resetCreditUse")}
                </Button>
              ) : null}
              {showConfirm && confirm ? (
                <div
                  className="space-y-2 rounded-md border border-border p-2"
                  role="group"
                  data-testid="reset-credit-confirm"
                >
                  <p className="text-ui-sm text-foreground">{t("resetCreditConfirm")}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      disabled={consumeBusy}
                      data-testid="reset-credit-confirm-button"
                      onClick={() => void runConsume()}
                    >
                      {t(consumeBusy ? "resetCreditBusy" : "resetCreditConfirmButton")}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={consumeBusy}
                      data-testid="reset-credit-cancel"
                      onClick={() => setConfirm(null)}
                    >
                      {t("resetCreditCancel")}
                    </Button>
                  </div>
                </div>
              ) : null}
              {consumeResult ? (
                <p
                  role="status"
                  data-testid="reset-credit-result"
                  className="text-ui-sm text-foreground-subtle"
                >
                  {outcomeMessage(consumeResult as ResetCreditOutcome | "error")}
                </p>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

/** DSH 使用的 DeepSeek API Key 对应账户余额；金额按币种分卡展示。 */
export function DshQuotaSection({
  quota,
  error,
  loading,
}: {
  quota?: DshQuota;
  error?: string;
  loading: boolean;
}) {
  const { intl, locale } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  return (
    <div
      className="space-y-2"
      data-testid="dsh-quota"
      data-state={error ? "error" : quota ? "ready" : loading ? "loading" : "idle"}
    >
      <h3 className="text-ui-base font-medium">{t("dshBalance")}</h3>
      {error ? (
        <p
          role="status"
          data-testid="dsh-quota-error"
          className="text-ui-sm text-foreground-subtle"
        >
          {t(error === "quotaUnavailable" ? "dshBalanceMissingKey" : "dshBalanceUnavailable")}
        </p>
      ) : !quota ? (
        loading ? (
          <p role="status" className="text-ui-sm text-foreground-subtle">
            {t("loading")}
          </p>
        ) : null
      ) : (
        <>
          {!quota.available ? (
            <p className="text-ui-sm text-foreground-subtle">{t("dshBalanceUnavailable")}</p>
          ) : null}
          <div className="flex w-full gap-2 max-sm:flex-col">
            {quota.balances.map((balance) => (
              <div key={balance.currency} className="min-w-0 flex-1 rounded-lg bg-surface p-3">
                <div className="truncate text-ui-base font-medium text-foreground">
                  {t("dshBalanceTotal")}
                </div>
                <div className="mt-2 flex min-w-0 items-baseline gap-1.5">
                  <span className="text-ui-lg font-semibold leading-none text-foreground">
                    {formatBalanceAmount(locale, balance.totalBalance, balance.currency)}
                  </span>
                </div>
                <div className="mt-2 space-y-0.5">
                  <div className="flex min-w-0 items-baseline justify-between gap-2">
                    <span className="min-w-0 truncate text-ui-xs text-foreground-subtle">
                      {t("dshBalanceGranted")}
                    </span>
                    <span className="shrink-0 text-ui-xs text-foreground-subtle">
                      {formatBalanceAmount(locale, balance.grantedBalance, balance.currency)}
                    </span>
                  </div>
                  <div className="flex min-w-0 items-baseline justify-between gap-2">
                    <span className="min-w-0 truncate text-ui-xs text-foreground-subtle">
                      {t("dshBalanceToppedUp")}
                    </span>
                    <span className="shrink-0 text-ui-xs text-foreground-subtle">
                      {formatBalanceAmount(locale, balance.toppedUpBalance, balance.currency)}
                    </span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
