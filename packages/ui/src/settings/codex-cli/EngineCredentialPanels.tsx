import { useState, type ReactNode } from "react";
import type { CodexManagementParams, CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useLocalEngineModelPreferences } from "@/hooks/useCodexModelPreferences.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { SettingsDetailCard, SettingsDetailCardHeader } from "@/settings/SettingsDetailCard.js";

type Request = (params: CodexManagementParams) => Promise<CodexManagementResult | undefined>;

export interface LocalEngineStatusLike {
  state: "missing" | "installed" | "broken";
  models: readonly { id: string; name: string }[];
  defaultModelId?: string;
  credential?: "configured" | "missing";
  credentialClearable?: boolean;
  providers?: readonly string[];
  account?: { state: "authenticated" | "authorizing" | "signed-out" | "unknown"; region?: string };
}

function useCredentialAction(request: Request, onRefresh: () => void | Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function run(params: CodexManagementParams) {
    setBusy(true);
    setFailed(false);
    try {
      const result = await request(params);
      const ok = result?.kind === "credential";
      setFailed(!ok);
      await onRefresh();
      return ok;
    } catch {
      setFailed(true);
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { busy, failed, run };
}

function CredentialKeyForm({
  testId,
  placeholder,
  busy,
  failed,
  submitLabel,
  onSubmit,
  children,
}: {
  testId: string;
  placeholder: string;
  busy: boolean;
  failed: boolean;
  submitLabel: string;
  onSubmit: (value: string) => Promise<boolean>;
  children?: ReactNode;
}) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const [value, setValue] = useState("");
  return (
    <>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const trimmed = value.trim();
          if (!trimmed || busy) return;
          setValue("");
          void onSubmit(trimmed);
        }}
      >
        {children}
        <Input
          type="password"
          autoComplete="off"
          name={testId}
          data-testid={`${testId}-input`}
          aria-label={placeholder}
          placeholder={placeholder}
          value={value}
          disabled={busy}
          onChange={(event) => setValue(event.target.value)}
          className="max-w-md"
        />
        <Button
          type="submit"
          size="sm"
          data-testid={`${testId}-save`}
          disabled={busy || !value.trim()}
        >
          {busy ? t("credentialSaving") : submitLabel}
        </Button>
      </form>
      {failed && (
        <p role="alert" className="text-ui-sm text-foreground-subtle">
          {t("credentialFailed")}
        </p>
      )}
    </>
  );
}

/** DSH 凭据卡：通过 DSH 官方 credentials 文件保存 DeepSeek API Key，不读取/回传明文。 */
export function DshCredentialCard({
  credential,
  credentialClearable,
  local,
  request,
  onRefresh,
}: {
  credential?: "configured" | "missing";
  credentialClearable?: boolean;
  local: boolean;
  request: Request;
  onRefresh: () => void | Promise<void>;
}) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const action = useCredentialAction(request, onRefresh);
  const [confirmClear, setConfirmClear] = useState(false);
  if (!credential) return null;
  return (
    <SettingsDetailCard data-testid="dsh-credential" data-state={credential}>
      <SettingsDetailCardHeader title={t("dshCredential")} />
      <p>{t(credential === "configured" ? "dshCredentialConfigured" : "dshCredentialMissing")}</p>
      {local && (
        <>
          <p className="text-ui-sm text-foreground-subtle">{t("dshCredentialHint")}</p>
          <CredentialKeyForm
            testId="dsh-api-key"
            placeholder={t(credential === "configured" ? "apiKeyReplacePlaceholder" : "apiKeyPlaceholder")}
            busy={action.busy}
            failed={action.failed}
            submitLabel={t("credentialSave")}
            onSubmit={(apiKey) => action.run({ action: "dshApiKeySet", apiKey })}
          />
          {credential === "configured" && credentialClearable && (
            <div className="flex flex-wrap items-center gap-2">
              {confirmClear && <p className="w-full">{t("credentialClearWarning")}</p>}
              <Button
                size="sm"
                variant="outline"
                data-testid="dsh-api-key-clear"
                disabled={action.busy}
                onClick={() => {
                  if (!confirmClear) return setConfirmClear(true);
                  setConfirmClear(false);
                  void action.run({ action: "dshApiKeyClear" });
                }}
              >
                {confirmClear ? t("credentialClearConfirm") : t("credentialClear")}
              </Button>
              {confirmClear && (
                <Button size="sm" variant="outline" onClick={() => setConfirmClear(false)}>
                  {t("minimaxCancel")}
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </SettingsDetailCard>
  );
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

export const ACCOUNT_TEXT: Record<string, string> = {
  authenticated: "minimaxAccountAuthenticated",
  authorizing: "minimaxAccountAuthorizing",
  "signed-out": "minimaxAccountSignedOut",
  unknown: "minimaxAccountUnknown",
};

/**
 * Codex 账号卡：保留官方 ChatGPT OAuth，并提供官方 `codex login --with-api-key` 的 API Key 保存入口。
 * API Key 只走官方 CLI stdin；不覆盖已登录的 ChatGPT 账号。
 */
export function CodexAccountCard({
  identity,
  accountBusy,
  accountError,
  authBusy,
  authError,
  pending,
  waiting,
  onReload,
  onLogin,
  onLogout,
  onCancel,
  request,
}: {
  identity?: Extract<CodexManagementResult, { kind: "account" }>;
  accountBusy: boolean;
  accountError?: string;
  authBusy: boolean;
  authError: boolean;
  pending: boolean;
  waiting: boolean;
  onReload: () => void | Promise<void>;
  onLogin: () => void;
  onLogout: () => void;
  onCancel: () => void;
  request: Request;
}) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const action = useCredentialAction(request, onReload);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const auth = identity?.auth;
  return (
    <SettingsDetailCard data-testid="codex-account" data-auth={auth}>
      <SettingsDetailCardHeader
        title={t("account")}
        action={
          <Button
            size="sm"
            variant="outline"
            disabled={accountBusy || authBusy || pending}
            onClick={() => {
              setConfirmLogout(false);
              void onReload();
            }}
          >
            {t(accountBusy && !identity ? "loading" : "reloadAccount")}
          </Button>
        }
      />
      {identity && (
        <p className="break-all">
          {auth === "none"
            ? t("none")
            : auth === "chatgpt"
              ? "ChatGPT"
              : auth === "apiKey"
                ? "API Key"
                : auth}{" "}
          {identity.email}
        </p>
      )}
      {auth === "chatgpt" && (
        <p>
          {t("plan")} {identity?.plan === "unknown" ? t("unknown") : identity?.plan}
        </p>
      )}
      {auth === "chatgpt" && (
        <p className="text-ui-sm text-foreground-subtle">{t("codexApiKeyChatGPT")}</p>
      )}
      {waiting ? (
        <div className="flex items-center gap-2" role="status">
          {t("waiting")}
          <Button size="sm" variant="outline" onClick={onCancel}>
            {t("cancel")}
          </Button>
        </div>
      ) : auth === "none" ? (
        <Button
          size="sm"
          data-testid="codex-login"
          disabled={authBusy || accountBusy || pending}
          onClick={onLogin}
        >
          {t("login")}
        </Button>
      ) : (
        identity && (
          <div className="flex flex-wrap items-center gap-2">
            {confirmLogout && <p className="w-full">{t("logoutWarning")}</p>}
            <Button
              size="sm"
              variant="outline"
              disabled={authBusy || accountBusy || pending}
              onClick={() => {
                if (!confirmLogout) return setConfirmLogout(true);
                setConfirmLogout(false);
                onLogout();
              }}
            >
              {t(confirmLogout ? "confirmLogout" : "logout")}
            </Button>
            {confirmLogout && (
              <Button size="sm" variant="outline" onClick={() => setConfirmLogout(false)}>
                {t("cancel")}
              </Button>
            )}
          </div>
        )
      )}
      {(auth === "none" || auth === "apiKey") && (
        <>
          <p className="text-ui-sm text-foreground-subtle">{t("codexApiKeyHint")}</p>
          <CredentialKeyForm
            testId="codex-api-key"
            placeholder={t(auth === "apiKey" ? "apiKeyReplacePlaceholder" : "apiKeyPlaceholder")}
            busy={action.busy || authBusy || pending}
            failed={action.failed}
            submitLabel={t("codexApiKeySave")}
            onSubmit={(apiKey) => action.run({ action: "codexApiKeySet", apiKey })}
          />
        </>
      )}
      {(authError || accountError) && (
        <p role="alert">{t(accountError ?? "accountFailed")}</p>
      )}
    </SettingsDetailCard>
  );
}

/** WorkBuddy CLI 凭据卡：WorkBuddy App 账号与外部 CLI API Key / Auth Token 分开管理。 */
export function WorkBuddyAccountCard({
  status,
  request,
  local,
  onRefresh,
}: {
  status: LocalEngineStatusLike;
  request: Request;
  local: boolean;
  onRefresh: () => void | Promise<void>;
}) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const action = useCredentialAction(request, onRefresh);
  const [kind, setKind] = useState<"apiKey" | "authToken">("apiKey");
  const [confirmClear, setConfirmClear] = useState(false);
  if (!local) return null;
  const credential = status.credential ?? "missing";
  return (
    <SettingsDetailCard data-testid="workbuddy-account">
      <SettingsDetailCardHeader title={t("localEngineAccount")} />
      <p className="text-ui-sm text-foreground-subtle">{t("workbuddyAccount")}</p>
      <p data-testid="workbuddy-credential" data-state={credential} className="text-ui-sm">
        {t("workbuddyCliCredential")}：{t(credential === "configured" ? "credentialConfigured" : "credentialMissing")}
      </p>
      <p className="text-ui-sm text-foreground-subtle">{t("workbuddyCliCredentialHint")}</p>
      <CredentialKeyForm
        testId="workbuddy-credential"
        placeholder={t("apiKeyPlaceholder")}
        busy={action.busy}
        failed={action.failed}
        submitLabel={t("credentialSave")}
        onSubmit={(credential) => action.run({ action: "workbuddyCredentialSet", kind, credential })}
      >
        <Select value={kind} onValueChange={(value) => setKind(value as "apiKey" | "authToken")}>
          <SelectTrigger className="w-36" aria-label={t("workbuddyCredentialKind")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="apiKey">{t("workbuddyCredentialApiKey")}</SelectItem>
            <SelectItem value="authToken">{t("workbuddyCredentialAuthToken")}</SelectItem>
          </SelectContent>
        </Select>
      </CredentialKeyForm>
      {credential === "configured" && status.credentialClearable && (
        <div className="flex flex-wrap items-center gap-2">
          {confirmClear && <p className="w-full">{t("credentialClearWarning")}</p>}
          <Button
            size="sm"
            variant="outline"
            data-testid="workbuddy-credential-clear"
            disabled={action.busy}
            onClick={() => {
              if (!confirmClear) return setConfirmClear(true);
              setConfirmClear(false);
              void action.run({ action: "workbuddyCredentialClear" });
            }}
          >
            {confirmClear ? t("credentialClearConfirm") : t("credentialClear")}
          </Button>
          {confirmClear && (
            <Button size="sm" variant="outline" onClick={() => setConfirmClear(false)}>
              {t("minimaxCancel")}
            </Button>
          )}
        </div>
      )}
    </SettingsDetailCard>
  );
}

const MINIMAX_FORMATS = [
  "openai-completions",
  "anthropic-messages",
  "openai-responses",
  "google-generative-ai",
] as const;

/** MiniMax BYOK：通过官方 `mcode provider add/remove` 配置自定义模型，凭据由 mcode 写入 profile。 */
export function MiniMaxByokCard({
  status,
  request,
  local,
  onRefresh,
}: {
  status: LocalEngineStatusLike;
  request: Request;
  local: boolean;
  onRefresh: () => void | Promise<void>;
}) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const action = useCredentialAction(request, onRefresh);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiFormat, setApiFormat] = useState<(typeof MINIMAX_FORMATS)[number]>("openai-completions");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [confirmRemove, setConfirmRemove] = useState<string>();
  if (!local) return null;
  const credential = status.credential ?? "missing";
  const valid = name.trim() && baseUrl.trim() && model.trim() && apiKey.trim();
  return (
    <SettingsDetailCard data-testid="minimax-byok" data-state={credential}>
      <SettingsDetailCardHeader title={t("minimaxByokTitle")} />
      <p className="text-ui-sm">
        {t("credentialStatus")}：{t(credential === "configured" ? "credentialConfigured" : "credentialMissing")}
      </p>
      <p className="text-ui-sm text-foreground-subtle">{t("minimaxByokHint")}</p>
      {status.providers && status.providers.length > 0 && (
        <ul className="space-y-1 text-ui-sm">
          {status.providers.map((providerId) => (
            <li key={providerId} className="flex flex-wrap items-center gap-2">
              <code>{providerId}</code>
              <Button
                size="sm"
                variant="outline"
                disabled={action.busy}
                onClick={() => {
                  if (confirmRemove !== providerId) return setConfirmRemove(providerId);
                  setConfirmRemove(undefined);
                  void action.run({ action: "minimaxProviderRemove", providerId });
                }}
              >
                {t(confirmRemove === providerId ? "credentialClearConfirm" : "credentialClear")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid || action.busy) return;
          const submittedApiKey = apiKey.trim();
          setApiKey("");
          void action.run({
            action: "minimaxProviderSet",
            name: name.trim(),
            baseUrl: baseUrl.trim(),
            apiFormat,
            model: model.trim(),
            apiKey: submittedApiKey,
          });
        }}
      >
        <div className="flex flex-wrap gap-2">
          <Input
            data-testid="minimax-provider-name"
            aria-label={t("minimaxProviderName")}
            placeholder={t("minimaxProviderName")}
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={action.busy}
            className="max-w-48"
          />
          <Input
            data-testid="minimax-provider-url"
            aria-label={t("minimaxProviderBaseUrl")}
            placeholder="https://api.example.com/v1"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            disabled={action.busy}
            className="max-w-72"
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <Select
            value={apiFormat}
            onValueChange={(value) => setApiFormat(value as (typeof MINIMAX_FORMATS)[number])}
          >
            <SelectTrigger className="w-48" aria-label={t("minimaxProviderApiFormat")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MINIMAX_FORMATS.map((format) => (
                <SelectItem key={format} value={format}>
                  {format}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Input
            data-testid="minimax-provider-model"
            aria-label={t("minimaxProviderModel")}
            placeholder={t("minimaxProviderModel")}
            value={model}
            onChange={(event) => setModel(event.target.value)}
            disabled={action.busy}
            className="max-w-48"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="password"
            autoComplete="off"
            data-testid="minimax-provider-api-key"
            aria-label={t("apiKeyPlaceholder")}
            placeholder={t("apiKeyPlaceholder")}
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            disabled={action.busy}
            className="max-w-md"
          />
          <Button
            type="submit"
            size="sm"
            data-testid="minimax-provider-save"
            disabled={action.busy || !valid}
          >
            {action.busy ? t("credentialSaving") : t("minimaxProviderSave")}
          </Button>
        </div>
      </form>
      {action.failed && (
        <p role="alert" className="text-ui-sm text-foreground-subtle">
          {t("credentialFailed")}
        </p>
      )}
    </SettingsDetailCard>
  );
}

/**
 * MiniMax 套餐额度：复用既有 ProviderSelfQuotaSection（经 usageStatsService 直查
 * `/v1/token_plan/remains`），Key 来自 ZCode 模型设置中命中 MiniMax 官方 host 的 Provider。
 * 该额度和 mcode 登录账号不是同一事实，界面标为「套餐额度」。
 */
