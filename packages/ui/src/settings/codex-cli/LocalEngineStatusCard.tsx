import type { ReactNode } from "react";
import { LoaderCircle } from "lucide-react";
import type { CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { SettingsDetailCard, SettingsDetailCardHeader } from "@/settings/SettingsDetailCard.js";

type LocalEngineStatusView = NonNullable<
  Extract<CodexManagementResult, { kind: "settings" }>["workbuddy"]
>;
type EngineRuntimeStatusView = {
  state: "missing" | "installed" | "broken";
  version?: string;
  source?: string;
  installDirectory?: string;
};
type SettingsView = Extract<CodexManagementResult, { kind: "settings" }>;
type CodexVersion = Extract<CodexManagementResult, { kind: "version" }>;

export interface EngineManagementAdapter<TInput> {
  adaptRuntimeStatus(input: TInput): EngineRuntimeStatusView | undefined;
}

/** 四种引擎把各自的发现结果映射到共用运行时状态合同。 */
export const engineManagementAdapters = {
  codex: {
    adaptRuntimeStatus({
      runtime,
      settings,
    }: {
      runtime?: CodexVersion;
      settings?: SettingsView;
    }): EngineRuntimeStatusView | undefined {
      if (!runtime && !settings) return undefined;
      return {
        state: runtime ? "installed" : settings?.missing ? "missing" : "broken",
        version: runtime?.version,
        source: runtime?.source,
        installDirectory: runtime?.installDirectory ?? settings?.installDirectory,
      };
    },
  } satisfies EngineManagementAdapter<{ runtime?: CodexVersion; settings?: SettingsView }>,
  dsh: {
    adaptRuntimeStatus(status: SettingsView["dsh"]): EngineRuntimeStatusView | undefined {
      return status;
    },
  } satisfies EngineManagementAdapter<SettingsView["dsh"]>,
  workbuddy: {
    adaptRuntimeStatus(status: SettingsView["workbuddy"]): EngineRuntimeStatusView | undefined {
      if (!status) return undefined;
      return {
        state: status.state,
        version:
          status.version ?? [status.appVersion, status.cliVersion].filter(Boolean).join(" · "),
        source: status.source,
        installDirectory: status.installDirectory ?? status.path,
      };
    },
  } satisfies EngineManagementAdapter<SettingsView["workbuddy"]>,
  minimax: {
    adaptRuntimeStatus(status: SettingsView["minimax"]): EngineRuntimeStatusView | undefined {
      if (!status) return undefined;
      return {
        state: status.state,
        version:
          status.version ?? [status.appVersion, status.cliVersion].filter(Boolean).join(" · "),
        source: status.source,
        installDirectory: status.installDirectory ?? status.path,
      };
    },
  } satisfies EngineManagementAdapter<SettingsView["minimax"]>,
};

/** 四种执行引擎共用版本、来源与安装目录卡；引擎动作由调用方按 capability 传入。 */
export function EngineRuntimeStatusCard({
  testId,
  status,
  statusText,
  sourceLabel,
  installDirectoryTestId,
  headerAction,
  onRefresh,
  children,
}: {
  testId: string;
  status?: EngineRuntimeStatusView;
  statusText: ReactNode;
  sourceLabel?: string;
  installDirectoryTestId?: string;
  headerAction?: ReactNode;
  onRefresh?: () => void;
  children?: ReactNode;
}) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  return (
    <SettingsDetailCard data-testid={testId} data-state={status?.state ?? "unsupported"}>
      <SettingsDetailCardHeader
        title={t("version")}
        action={
          headerAction ??
          (onRefresh ? (
            <Button variant="ghost" size="sm" onClick={onRefresh}>
              {t("localEngineRefresh")}
            </Button>
          ) : undefined)
        }
      />
      <p>{statusText}</p>
      {sourceLabel && <p className="text-ui-sm text-foreground-subtle">{sourceLabel}</p>}
      {status?.installDirectory && (
        <p
          data-testid={installDirectoryTestId ?? `${testId}-install-directory`}
          className="break-all text-ui-sm text-foreground-subtle"
        >
          {t("localEngineInstallDirectory")} {status.installDirectory}
        </p>
      )}
      {children}
    </SettingsDetailCard>
  );
}

/** WorkBuddy / MiniMax 的发现结果适配为共用运行时卡；缺失时显示本机受管安装入口。 */
export function LocalEngineStatusCard({
  testId,
  engine,
  status,
  missingHint,
  onRefresh,
  install,
}: {
  testId: string;
  engine: "workbuddy" | "minimax";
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
  const statusView = engineManagementAdapters[engine].adaptRuntimeStatus(status);
  const showInstall = install && status?.state === "missing" && install.nodeReady === true;
  const statusText = !status
    ? t("localEngineUnsupported")
    : status.state === "installed"
      ? version || t("localEngineBroken")
      : status.state === "missing"
        ? missingHint
        : t("localEngineBroken");
  return (
    <EngineRuntimeStatusCard
      testId={testId}
      status={statusView}
      statusText={statusText}
      sourceLabel={statusView?.source ? t(statusView.source) : undefined}
      onRefresh={onRefresh}
    >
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
      {status && status.models.length > 0 && (
        <p>
          {intl.formatMessage(
            { id: "settings.codex.localEngineModels" },
            { count: status.models.length, name: status.defaultModelId ?? status.models[0]!.name },
          )}
        </p>
      )}
    </EngineRuntimeStatusCard>
  );
}

export function DshCredentialCard({ credential }: { credential?: "configured" | "missing" }) {
  const { intl } = useZCodeIntl();
  if (!credential) return null;
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  return (
    <SettingsDetailCard data-testid="dsh-credential" data-state={credential}>
      <SettingsDetailCardHeader title={t("dshCredential")} />
      <p>{t(credential === "configured" ? "dshCredentialConfigured" : "dshCredentialMissing")}</p>
    </SettingsDetailCard>
  );
}

export function DshModelCard({ visible }: { visible: boolean }) {
  const { intl } = useZCodeIntl();
  if (!visible) return null;
  return (
    <SettingsDetailCard data-testid="dsh-model">
      <SettingsDetailCardHeader title={intl.formatMessage({ id: "settings.codex.models" })} />
      <p>{intl.formatMessage({ id: "settings.codex.dshModel" })}</p>
    </SettingsDetailCard>
  );
}
