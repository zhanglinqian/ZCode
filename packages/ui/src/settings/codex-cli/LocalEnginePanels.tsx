import { LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { TID_MINIMAX_ENGINE, TID_WORKBUDDY_ENGINE } from "@zcode/shared/test-ids";
import type { CodexManagementParams, CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useLocalEngineModelPreferences } from "@/hooks/useCodexModelPreferences.js";
import { useProviderSettingsView } from "@/hooks/useProviderSettingsView.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  isProviderSelfQuotaBaseUrl,
  ProviderSelfQuotaSection,
} from "@/settings/model-provider-section/ProviderSelfQuotaSection.js";
import { SettingsDetailCard, SettingsDetailCardHeader } from "@/settings/SettingsDetailCard.js";
import { LocalEngineStatusCard } from "./LocalEngineStatusCard.js";

type Request = (params: CodexManagementParams) => Promise<CodexManagementResult | undefined>;

interface LocalEngineStatusLike {
  state: "missing" | "installed" | "broken";
  models: readonly { id: string; name: string }[];
  defaultModelId?: string;
  account?: { state: "authenticated" | "authorizing" | "signed-out" | "unknown"; region?: string };
}

/**
 * WorkBuddy / MiniMax 的模型区（对齐 Codex 的可见模型/默认/隐藏）：显示模型目录与名称，
 * 设默认、隐藏/恢复只存在本机 localStorage（`useLocalEngineModelPreferences`），不改 CLI/App 的配置文件。
 */
export function LocalEngineModelsCard({
  testId,
  engine,
  status,
  local = true,
  onRefresh,
}: {
  testId: string;
  engine: "workbuddy" | "minimax";
  status: LocalEngineStatusLike | undefined;
  local?: boolean;
  onRefresh: () => void;
}) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const models = status?.models ?? [];
  const prefs = useLocalEngineModelPreferences(engine, models, status?.defaultModelId, local);
  if (!status || status.state !== "installed" || models.length === 0) return null;
  return (
    <section className="space-y-3" data-testid={`${testId}-models`}>
      <SettingsDetailCardHeader
        title={
          <>
            {t("models")} ({prefs.visible.length}/{prefs.models.length})
          </>
        }
        action={
          <Button
            data-testid={`${testId}-models-refresh`}
            variant="outline"
            size="sm"
            onClick={onRefresh}
          >
            {t("localEngineRefresh")}
          </Button>
        }
      />
      <p className="text-remote-foreground-muted">{t("localEnginePreferences")}</p>
      <ul
        data-testid={`${testId}-models-list`}
        className="divide-y divide-border rounded-xl border border-border"
      >
        {prefs.models.map((model) => (
          <li
            data-engine-model={model.id}
            data-hidden={prefs.hidden.has(model.id)}
            data-default={prefs.preferred === model.id}
            key={model.id}
            className="space-y-1 break-words px-4 py-3"
          >
            <p className="font-medium">{model.name || model.id}</p>
            {model.name && model.name !== model.id && <code>{model.id}</code>}
            <div className="flex flex-wrap items-center gap-2">
              {prefs.preferred === model.id
                ? t("preferred")
                : !prefs.hidden.has(model.id) && (
                    <Button
                      size="sm"
                      variant="outline"
                      data-testid={`${testId}-default-${model.id}`}
                      onClick={() => prefs.select(model.id)}
                    >
                      {t("setDefault")}
                    </Button>
                  )}
              <Button
                size="sm"
                variant="outline"
                data-testid={`${testId}-hide-${model.id}`}
                disabled={!prefs.hidden.has(model.id) && prefs.visible.length <= 1}
                onClick={() => prefs.toggle(model.id)}
              >
                {t(prefs.hidden.has(model.id) ? "show" : "hide")}
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

const ACCOUNT_TEXT: Record<string, string> = {
  authenticated: "minimaxAccountAuthenticated",
  authorizing: "minimaxAccountAuthorizing",
  "signed-out": "minimaxAccountSignedOut",
  unknown: "minimaxAccountUnknown",
};

/**
 * MiniMax 账号卡：显示 mcode auth-state 的登录态，走官方 `mcode login --no-browser` 流程（打开返回的
 * 授权 URL 并轮询）与 `mcode logout`。只在本机设置显示（配对设备不开放账号写操作）。
 */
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

/**
 * WorkBuddy 账号说明：CLI 没有 login/logout 命令，账号与网关凭据由 WorkBuddy App 管理；
 * 焚诀不读取或修改。
 */
export function WorkBuddyAccountCard({ visible }: { visible: boolean }) {
  const { intl } = useZCodeIntl();
  if (!visible) return null;
  return (
    <SettingsDetailCard data-testid="workbuddy-account">
      <SettingsDetailCardHeader
        title={intl.formatMessage({ id: "settings.codex.localEngineAccount" })}
      />
      <p className="text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "settings.codex.workbuddyAccount" })}
      </p>
    </SettingsDetailCard>
  );
}

/**
 * MiniMax 套餐额度：复用既有 ProviderSelfQuotaSection（经 usageStatsService 直查
 * `/v1/token_plan/remains`），Key 来自 ZCode 模型设置中命中 MiniMax 官方 host 的 Provider。
 * 该额度和 mcode 登录账号不是同一事实，界面标为「套餐额度」。
 */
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

/** WorkBuddy 引擎面板：状态/安装卡 + 账号说明 + 模型偏好。 */
export function WorkBuddyEnginePanel({
  status,
  local,
  missingHint,
  install,
  onRefresh,
}: {
  status: SettingsView["workbuddy"];
  local: boolean;
  missingHint: string;
  install: LocalInstall | undefined;
  onRefresh: () => void;
}) {
  return (
    <>
      <LocalEngineStatusCard
        testId={TID_WORKBUDDY_ENGINE}
        engine="workbuddy"
        status={status}
        missingHint={missingHint}
        onRefresh={onRefresh}
        install={install}
      />
      {status?.state === "installed" && (
        <>
          <WorkBuddyAccountCard visible={local} />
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
  local,
  missingHint,
  install,
  request,
  onRefresh,
}: {
  status: SettingsView["minimax"];
  local: boolean;
  missingHint: string;
  install: LocalInstall | undefined;
  request: Request;
  onRefresh: () => void;
}) {
  return (
    <>
      <LocalEngineStatusCard
        testId={TID_MINIMAX_ENGINE}
        engine="minimax"
        status={status}
        missingHint={missingHint}
        onRefresh={onRefresh}
        install={install}
      />
      {status?.state === "installed" && (
        <>
          <MiniMaxAccountCard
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
