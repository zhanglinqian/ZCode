import { LoaderCircle } from "lucide-react";
import type { CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { SettingsDetailCard, SettingsDetailCardHeader } from "@/settings/SettingsDetailCard.js";

type LocalEngineStatusView = NonNullable<
  Extract<CodexManagementResult, { kind: "settings" }>["workbuddy"]
>;

/**
 * 复用本机 CLI 的引擎（WorkBuddy / MiniMax Code）状态卡：展示检测到的版本、路径与模型数。
 * WorkBuddy / MiniMax 检测不到且运行时齐备时显示一键受管安装按钮；candidate 可缺省，点击后由 CLI management 查询 latest。
 * 从 CodexCliSettingsSection 抽出是因为该文件已被 max-lines 门禁顶满。
 */
export function LocalEngineStatusCard({
  testId,
  status,
  missingHint,
  onRefresh,
  install,
}: {
  testId: string;
  status: LocalEngineStatusView | undefined;
  missingHint: string;
  onRefresh: () => void;
  install?: {
    version?: string;
    nodeReady?: boolean;
    installing: boolean;
    disabled?: boolean;
    failed?: boolean;
    nodeMissingHint: string;
    downloadHint?: string;
    onInstall: () => void;
  };
}) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const version = [status?.appVersion, status?.cliVersion].filter(Boolean).join(" · ");
  const showInstall = install && status?.state === "missing" && install.nodeReady === true;
  return (
    <SettingsDetailCard data-testid={testId} data-state={status?.state ?? "unsupported"}>
      <SettingsDetailCardHeader
        title={t("version")}
        action={
          <Button variant="ghost" size="sm" onClick={onRefresh}>
            {t("localEngineRefresh")}
          </Button>
        }
      />
      <p>
        {!status
          ? t("localEngineUnsupported")
          : status.state === "installed"
            ? version || t("localEngineBroken")
            : status.state === "missing"
              ? missingHint
              : t("localEngineBroken")}
      </p>
      {install && status?.state === "missing" && install.nodeReady === false && (
        <p>{install.nodeMissingHint}</p>
      )}
      {showInstall && (
        <div>
          <Button
            size="sm"
            data-testid={`${testId}-install`}
            disabled={install.installing || install.disabled}
            onClick={install.onInstall}
          >
            {install.installing ? (
              <span role="status" className="flex items-center gap-2">
                <LoaderCircle className="size-4 animate-spin" />
                {t("localEngineInstalling")}
              </span>
            ) : (
              `${t("localEngineInstall")}${install.version ? ` ${install.version}` : ""}`
            )}
          </Button>
          {install.downloadHint && (
            <p className="mt-2 text-ui-sm text-foreground-subtle">{install.downloadHint}</p>
          )}
          {install.failed && (
            <p role="alert" className="mt-2 text-ui-sm text-foreground-subtle">
              {t("externalEngineInstallFailed")}
            </p>
          )}
        </div>
      )}
      {status?.path && <p className="break-all text-ui-sm text-foreground-subtle">{status.path}</p>}
      {status && status.models.length > 0 && (
        <p>
          {intl.formatMessage(
            { id: "settings.codex.localEngineModels" },
            { count: status.models.length, name: status.defaultModelId ?? status.models[0]!.name },
          )}
        </p>
      )}
    </SettingsDetailCard>
  );
}
