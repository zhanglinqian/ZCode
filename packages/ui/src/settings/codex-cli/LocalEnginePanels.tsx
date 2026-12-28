import { LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { TID_MINIMAX_ENGINE, TID_WORKBUDDY_ENGINE } from "@zcode/shared/test-ids";
import type { CodexManagementParams, CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useProviderSettingsView } from "@/hooks/useProviderSettingsView.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  isProviderSelfQuotaBaseUrl,
  ProviderSelfQuotaSection,
} from "@/settings/model-provider-section/ProviderSelfQuotaSection.js";
import { SettingsDetailCard, SettingsDetailCardHeader } from "@/settings/SettingsDetailCard.js";
import { useEngineUpdate } from "@/hooks/useEngineUpdate.js";
import { EngineUpdateNotice } from "./EngineUpdateNotice.js";
import { LocalEngineStatusCard } from "./LocalEngineStatusCard.js";
import {
  ACCOUNT_TEXT,
  LocalEngineModelsCard,
  MiniMaxByokCard,
  WorkBuddyAccountCard,
  type LocalEngineStatusLike,
} from "./EngineCredentialPanels.js";

type Request = (params: CodexManagementParams) => Promise<CodexManagementResult | undefined>;

export function MiniMaxAccountCard({
  status,
  request,
  local,
  onRefresh,
}: {
  status: LocalEngineStatusLike;
  request: Request;
  local: boolean;
  onRefresh: () => void;
}) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const platform = usePlatform();
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [failed, setFailed] = useState(false);
  const flow = useRef<{ cancel: boolean } | null>(null);
  useEffect(
    () => () => {
      if (flow.current) flow.current.cancel = true;
    },
    [],
  );
  const account = status.account ?? { state: "unknown" as const };
  async function login() {
    if (flow.current) return;
    const operation = { cancel: false };
    flow.current = operation;
    setFailed(false);
    setBusy(true);
    let loginId: string | undefined;
    try {
      let result = await request({ action: "minimaxLogin" });
      if (result?.kind === "login") {
        loginId = result.loginId;
        if (!operation.cancel) {
          platform.openExternal(result.url);
          setWaiting(true);
        }
        do {
          if (!operation.cancel) await new Promise((resolve) => setTimeout(resolve, 1000));
          result = await request({
            action: operation.cancel ? "minimaxCancelLogin" : "minimaxLoginStatus",
            loginId,
          });
        } while (result?.kind === "waiting");
      }
      if (result?.kind !== "minimaxAccount" && result?.kind !== "canceled") setFailed(true);
    } catch {
      setFailed(true);
      if (loginId) await request({ action: "minimaxCancelLogin", loginId })?.catch(() => {});
    } finally {
      setWaiting(false);
      setBusy(false);
      flow.current = null;
      await onRefresh();
    }
  }
  async function logout() {
    if (busy) return;
    setFailed(false);
    setBusy(true);
    try {
      const result = await request({ action: "minimaxLogout" });
      if (result?.kind !== "minimaxAccount") setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      await onRefresh();
    }
  }
  const cancel = () => {
    if (flow.current) flow.current.cancel = true;
  };
  return (
    <SettingsDetailCard data-testid="minimax-account" data-auth={account.state}>
      <SettingsDetailCardHeader
        title={t("localEngineAccount")}
        action={
          <Button size="sm" variant="outline" disabled={busy} onClick={onRefresh}>
            {t("localEngineReloadAccount")}
          </Button>
        }
      />
      <p>
        {t(ACCOUNT_TEXT[account.state] ?? "minimaxAccountUnknown")}
        {account.region ? ` · ${account.region}` : ""}
      </p>
      {waiting ? (
        <div className="flex items-center gap-2" role="status">
          {t("minimaxLoginWaiting")}
          <Button size="sm" variant="outline" onClick={cancel}>
            {t("minimaxCancel")}
          </Button>
        </div>
      ) : account.state === "authenticated" ? (
        local && (
          <div className="flex flex-wrap items-center gap-2">
            {confirmLogout && <p className="w-full">{t("minimaxLogoutWarning")}</p>}
            <Button
              size="sm"
              variant="outline"
              data-testid="minimax-logout"
              disabled={busy}
              onClick={() => {
                if (!confirmLogout) return setConfirmLogout(true);
                setConfirmLogout(false);
                void logout();
              }}
            >
              {t(confirmLogout ? "confirmLogout" : "minimaxLogout")}
            </Button>
            {confirmLogout && (
              <Button size="sm" variant="outline" onClick={() => setConfirmLogout(false)}>
                {t("minimaxCancel")}
              </Button>
            )}
          </div>
        )
      ) : (
        local && (
          <Button
            size="sm"
            data-testid="minimax-login"
            disabled={busy}
            onClick={() => void login()}
          >
            {busy && waiting ? (
              <span role="status" className="flex items-center gap-2">
                <LoaderCircle className="size-4 animate-spin" />
                {t("minimaxLoginWaiting")}
              </span>
            ) : (
              t("minimaxLogin")
            )}
          </Button>
        )
      )}
      {failed && (
        <p role="alert" className="text-ui-sm text-foreground-subtle">
          {t("minimaxLoginFailed")}
        </p>
      )}
    </SettingsDetailCard>
  );
}

export function MiniMaxQuotaSection() {
  const read = useProviderSettingsView();
  const view = read.state.status === "ready" ? read.state.view : null;
  const provider = view?.providers.find((candidate) => {
    const access = candidate.effectiveConfig.access;
    if (!access || access.type === "zhipu-account" || !access.apiKey?.trim()) return false;
    return isProviderSelfQuotaBaseUrl(candidate.effectiveConfig.api?.baseUrl ?? null);
  });
  if (!provider) return null;
  return (
    <div data-testid="minimax-quota">
      <ProviderSelfQuotaSection
        providerId={provider.providerId}
        baseUrl={provider.effectiveConfig.api?.baseUrl ?? null}
      />
    </div>
  );
}

type SettingsView = Extract<CodexManagementResult, { kind: "settings" }>;
type LocalInstall = NonNullable<React.ComponentProps<typeof LocalEngineStatusCard>["install"]>;

/** 受管 npm 引擎（WorkBuddy / MiniMax）的官方版本检查与用户确认更新。 */
function useManagedEngineUpdate(input: {
  request: Request;
  engine: "workbuddy" | "minimax";
  local: boolean;
  installed: boolean;
  onRefresh: () => void;
}) {
  const { request, engine, local, installed, onRefresh } = input;
  const update = useEngineUpdate(request, engine, local && installed);
  const [updating, setUpdating] = useState(false);
  const [updateError, setUpdateError] = useState<string>();
  async function updateTo(version: string) {
    if (updating) return;
    setUpdating(true);
    setUpdateError(undefined);
    try {
      const result =
        engine === "workbuddy"
          ? await request({ action: "workbuddyInstall", version })
          : await request({ action: "minimaxInstall", version });
      if (result?.kind === "settings") {
        onRefresh();
        void update.check();
      } else {
        setUpdateError(result?.kind === "error" ? result.reason : "unsupported");
      }
    } catch {
      setUpdateError("unavailable");
    } finally {
      setUpdating(false);
    }
  }
  return { update, updating, updateError, updateTo };
}

/** WorkBuddy 引擎面板：状态/安装卡 + 账号说明 + 模型偏好。 */
export function WorkBuddyEnginePanel({
  status,
  loading,
  local,
  missingHint,
  install,
  request,
  onRefresh,
}: {
  status: SettingsView["workbuddy"];
  loading?: boolean;
  local: boolean;
  missingHint: string;
  install: LocalInstall | undefined;
  request: Request;
  onRefresh: () => void;
}) {
  const installed = status?.state === "installed";
  const managed = useManagedEngineUpdate({
    request,
    engine: "workbuddy",
    local,
    installed,
    onRefresh,
  });
  return (
    <>
      <LocalEngineStatusCard
        testId={TID_WORKBUDDY_ENGINE}
        engine="workbuddy"
        status={status}
        loading={loading}
        missingHint={missingHint}
        onRefresh={onRefresh}
        install={install}
        extra={
          installed ? (
            <EngineUpdateNotice
              testId="workbuddy-update"
              update={managed.update}
              updating={managed.updating}
              updateError={managed.updateError}
              onUpdate={(version) => void managed.updateTo(version)}
            />
          ) : undefined
        }
      />
      {status?.state === "installed" && (
        <>
          <WorkBuddyAccountCard
            status={status}
            request={request}
            local={local}
            onRefresh={onRefresh}
          />
          <LocalEngineModelsCard
            testId={TID_WORKBUDDY_ENGINE}
            engine="workbuddy"
            status={status}
            local={local}
            onRefresh={onRefresh}
          />
        </>
      )}
    </>
  );
}

/** MiniMax 引擎面板：状态/安装卡 + 账号卡 + 模型偏好 + 套餐额度。 */
export function MiniMaxEnginePanel({
  status,
  loading,
  local,
  missingHint,
  install,
  request,
  onRefresh,
}: {
  status: SettingsView["minimax"];
  loading?: boolean;
  local: boolean;
  missingHint: string;
  install: LocalInstall | undefined;
  request: Request;
  onRefresh: () => void;
}) {
  const installed = status?.state === "installed";
  const managed = useManagedEngineUpdate({
    request,
    engine: "minimax",
    local,
    installed,
    onRefresh,
  });
  return (
    <>
      <LocalEngineStatusCard
        testId={TID_MINIMAX_ENGINE}
        engine="minimax"
        status={status}
        loading={loading}
        missingHint={missingHint}
        onRefresh={onRefresh}
        install={install}
        extra={
          installed ? (
            <EngineUpdateNotice
              testId="minimax-update"
              update={managed.update}
              updating={managed.updating}
              updateError={managed.updateError}
              onUpdate={(version) => void managed.updateTo(version)}
            />
          ) : undefined
        }
      />
      {status?.state === "installed" && (
        <>
          <MiniMaxAccountCard
            status={status}
            request={request}
            local={local}
            onRefresh={onRefresh}
          />
          <MiniMaxByokCard
            status={status}
            request={request}
            local={local}
            onRefresh={onRefresh}
          />
          {local && <MiniMaxQuotaSection />}
          <LocalEngineModelsCard
            testId={TID_MINIMAX_ENGINE}
            engine="minimax"
            status={status}
            local={local}
            onRefresh={onRefresh}
          />
        </>
      )}
    </>
  );
}
