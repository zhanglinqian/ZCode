import { LoaderCircle } from "lucide-react";
import type { CodexManagementParams, CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { useEngineUpdate } from "@/hooks/useEngineUpdate.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { DshCredentialCard } from "./EngineCredentialPanels.js";
import { DshQuotaSection } from "./EngineQuota.js";
import { EngineUpdateNotice } from "./EngineUpdateNotice.js";
import { DshModelCard, EngineRuntimeStatusCard, engineManagementAdapters } from "./LocalEngineStatusCard.js";

type Request = (params: CodexManagementParams) => Promise<CodexManagementResult | undefined>;
type SettingsView = Extract<CodexManagementResult, { kind: "settings" }>;
type DshQuota = Extract<CodexManagementResult, { kind: "dshQuota" }>;

/** DeepSeek Harness 面板：版本/更新检查、安装、凭据、余额与模型信息。 */
export function DshEnginePanel({
  dsh,
  loading,
  local,
  installing,
  installDisabled,
  request,
  quota,
  quotaError,
  quotaLoading,
  onRefresh,
  onInstall,
}: {
  dsh: SettingsView["dsh"];
  loading?: boolean;
  local: boolean;
  installing: boolean;
  installDisabled: boolean;
  request: Request;
  quota?: DshQuota;
  quotaError?: string;
  quotaLoading: boolean;
  onRefresh: () => void | Promise<void>;
  onInstall: () => void;
}) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const update = useEngineUpdate(request, "dsh", local && dsh?.state === "installed");
  const status = dsh ? engineManagementAdapters.dsh.adaptRuntimeStatus(dsh) : undefined;
  return (
    <>
      <EngineRuntimeStatusCard
        testId="dsh-engine"
        installDirectoryTestId="dsh-install-directory"
        status={status}
        statusText={
          installing ? (
            <span role="status" className="flex items-center gap-2">
              <LoaderCircle className="size-4 animate-spin" />
              {t("installing")}
            </span>
          ) : !dsh ? (
            loading ? t("loading") : t("dshUnsupported")
          ) : dsh.state === "installed" ? (
            dsh.version
          ) : (
            t(dsh.state === "missing" ? "missing" : "dshBroken")
          )
        }
        sourceLabel={status?.source ? t(status.source) : undefined}
      >
        {dsh && !dsh.nodeReady && <p>{t("dshNode")}</p>}
        {dsh?.state === "missing" && (
          <Button disabled={installDisabled || !dsh.nodeReady} onClick={onInstall}>
            {t("dshInstall")} {dsh.candidate}
          </Button>
        )}
        {dsh?.state === "installed" && (
          <EngineUpdateNotice testId="dsh-update" update={update} candidate={dsh.candidate} />
        )}
      </EngineRuntimeStatusCard>
      {dsh?.state === "installed" && (
        <DshCredentialCard
          credential={dsh.credential}
          credentialClearable={dsh.credentialClearable}
          local={local}
          request={request}
          onRefresh={onRefresh}
        />
      )}
      {dsh?.state === "installed" && (
        <DshQuotaSection quota={quota} error={quotaError} loading={quotaLoading} />
      )}
      <DshModelCard visible={dsh?.state === "installed"} />
    </>
  );
}
