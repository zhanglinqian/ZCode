import type { CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

type UpdateState = Extract<CodexManagementResult, { kind: "engineUpdate" }>;

/** 执行引擎官方版本检查与用户确认更新入口；只展示检查结果，更新必须由用户点击。 */
export function EngineUpdateNotice({
  testId,
  update,
  candidate,
  updating,
  updateError,
  onUpdate,
}: {
  testId: string;
  update: {
    result?: UpdateState;
    busy: boolean;
    error?: string;
    check: (showError?: boolean) => void | Promise<void>;
  };
  candidate?: string;
  updating?: boolean;
  updateError?: string;
  onUpdate?: (version: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const t = (key: string, values?: Record<string, string>) =>
    intl.formatMessage({ id: `settings.codex.${key}` }, values);
  const result = update.result;
  return (
    <div data-testid={testId} className="mt-2 space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          data-testid={`${testId}-check`}
          disabled={update.busy || updating}
          onClick={() => void update.check()}
        >
          {t(update.busy ? "loading" : "check")}
        </Button>
      </div>
      {update.error && (
        <p role="alert" className="text-ui-sm text-foreground-subtle">
          {t("updateCheckFailed")}
        </p>
      )}
      {result && (
        <div
          data-testid={`${testId}-result`}
          data-status={result.status}
          className="space-y-1 text-ui-sm"
        >
          <p>
            {t("engineLatest")} {result.latest} ·{" "}
            {result.status === "update"
              ? t("update")
              : result.status === "current"
                ? t("engineUpToDate")
                : t("engineAhead")}
          </p>
          {result.mirrorOnly && (
            <p className="text-foreground-subtle">{t("mirrorOnly")}</p>
          )}
          {result.status === "update" && result.updatable && onUpdate && (
            <Button
              size="sm"
              data-testid={`${testId}-update`}
              disabled={updating || update.busy}
              onClick={() => onUpdate(result.latest)}
            >
              {t("updateTo", { version: result.latest })}
            </Button>
          )}
          {result.status === "update" && !result.updatable && result.note === "snapshot" && (
            <p className="text-foreground-subtle">
              {t("updateSnapshotRequired", {
                latest: result.latest,
                candidate: candidate ?? "—",
              })}
            </p>
          )}
          {result.status === "update" && !result.updatable && result.note === "unmanaged" && (
            <p className="text-foreground-subtle">{t("updateUnmanaged")}</p>
          )}
          {result.status === "update" && !result.updatable && result.note === "node" && (
            <p className="text-foreground-subtle">{t("updateNodeRequired")}</p>
          )}
        </div>
      )}
      {updateError && (
        <p role="alert" className="text-ui-sm text-foreground-subtle">
          {t("installFailed")}
        </p>
      )}
    </div>
  );
}
