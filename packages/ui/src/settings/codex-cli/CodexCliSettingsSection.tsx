import { useState } from "react";
import { Input } from "@/components/ui/input.js";
import { useCodexModelPreferences } from "@/hooks/useCodexModelPreferences.js";
import { Button } from "@/components/ui/button.js";
import { type CodexPeer, useCodexManagement, useCodexTargets } from "@/hooks/useCodexManagement.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export function CodexCliSettingsSection() {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const peers = useCodexTargets();
  const [selected, select] = useState("");
  const peer = peers.get(selected);
  return (
    <div
      className="mx-auto w-full max-w-3xl space-y-4 px-6 py-6 text-ui-sm text-foreground"
      data-settings-search-id="settings.codex.title"
    >
      <h2 className="text-ui-lg font-semibold">{t("title")}</h2>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          data-testid="codex-target-local"
          aria-pressed={!selected}
          variant={selected ? "outline" : "default"}
          onClick={() => select("")}
        >
          {t("thisDevice")}
        </Button>
        {[...peers.values()].map(({ deviceId, label }) => (
          <Button
            key={deviceId}
            size="sm"
            data-testid="codex-target-peer"
            aria-pressed={selected === deviceId}
            variant={selected === deviceId ? "default" : "outline"}
            onClick={() => select(deviceId)}
          >
            {label}
          </Button>
        ))}
      </div>
      {selected && !peer ? (
        <p role="alert">
          {t("offline")} {selected}
        </p>
      ) : (
        <CodexTarget key={peer?.key ?? "local"} peer={peer} />
      )}
    </div>
  );
}

function CodexTarget({ peer }: { peer?: CodexPeer }) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const {
    version,
    catalog,
    change,
    pending,
    failure: changeError,
    account,
    authenticate,
    authBusy,
    authError,
    waiting,
    cancel,
  } = useCodexManagement(peer);
  const identity = account.result?.kind === "account" ? account.result : undefined;
  const [confirmLogout, setConfirmLogout] = useState(false);
  const runtime = version.result?.kind === "version" ? version.result : undefined;
  const release = runtime?.release;
  const result = catalog.result?.kind === "catalog" ? catalog.result : undefined;
  const list = result?.catalog;
  const prefs = useCodexModelPreferences(list, !peer);
  const [input, setInput] = useState("");
  const [saveFailed, setSaveFailed] = useState(false);
  const id = input.trim();
  const save = (ok: boolean) => setSaveFailed(!ok);
  const failure = catalog.error ?? result?.failure;
  return (
    <div className="space-y-6">
      <p className="text-remote-foreground-muted">
        {t(peer ? "pairedDescription" : "description")}
      </p>
      <section className="space-y-3 rounded-xl border border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-ui-base font-medium">{t("version")}</h3>
          <Button
            data-testid="codex-check"
            variant="outline"
            size="sm"
            disabled={version.busy || !!pending || authBusy}
            onClick={() => void version.read("check")}
          >
            {t(version.busy ? "loading" : "check")}
          </Button>
        </div>
        {runtime && (
          <p data-testid="codex-version">
            {runtime.version} · {t(runtime.source)}
            {runtime.version.split("+")[0]?.includes("-") && <> · {t("prerelease")}</>}
          </p>
        )}
        {release && (
          <div data-testid="codex-release" className="space-y-1">
            <p>
              {t("stable")} {release.version} · {t(release.status)}
            </p>
            {release.publishedAt && (
              <p>
                {t("published")} {new Date(release.publishedAt).toLocaleDateString()}
              </p>
            )}
            <p>
              {t("checked")} {new Date(release.checkedAt).toLocaleString()}
            </p>
          </div>
        )}
        {runtime?.generation !== undefined && (
          <div className="flex flex-wrap items-center gap-2">
            {release?.status === "update" && (
              <Button
                size="sm"
                data-testid="codex-install"
                disabled={!!pending || authBusy || version.busy}
                onClick={() =>
                  void change({
                    action: "install",
                    generation: runtime.generation!,
                    version: release.version,
                  })
                }
              >
                {t(runtime.source === "managed" ? "upgrade" : "install")}
              </Button>
            )}
            {runtime.source === "managed" && (
              <Button
                size="sm"
                variant="outline"
                data-testid="codex-rollback"
                disabled={!!pending || authBusy || version.busy}
                onClick={() => void change({ action: "rollback", generation: runtime.generation! })}
              >
                {t("rollback")}
              </Button>
            )}
            {pending && (
              <span role="status">{t(pending === "install" ? "installing" : "rollingBack")}</span>
            )}
          </div>
        )}
        {changeError && <p role="alert">{t(changeError)}</p>}
        {version.error && <p role="alert">{t(version.error)}</p>}
        <p className="text-remote-foreground-muted">{t("bundled")}</p>
      </section>
      {!peer && (
        <section
          className="space-y-3 rounded-xl border border-border p-4"
          data-testid="codex-account"
          data-auth={identity?.auth}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-ui-base font-medium">{t("account")}</h3>
            <Button
              size="sm"
              variant="outline"
              disabled={account.busy || authBusy || !!pending}
              onClick={() => {
                setConfirmLogout(false);
                void account.read("account");
              }}
            >
              {t(account.busy ? "loading" : "reloadAccount")}
            </Button>
          </div>
          {identity && (
            <p className="break-all">
              {identity.auth === "none"
                ? t("none")
                : identity.auth === "chatgpt"
                  ? "ChatGPT"
                  : identity.auth === "apiKey"
                    ? "API Key"
                    : identity.auth}{" "}
              {identity.email}
            </p>
          )}
          {identity?.auth === "chatgpt" && (
            <p>
              {t("plan")} {identity.plan === "unknown" ? t("unknown") : identity.plan}
            </p>
          )}
          {waiting ? (
            <div className="flex items-center gap-2" role="status">
              {t("waiting")}
              <Button size="sm" variant="outline" onClick={cancel}>
                {t("cancel")}
              </Button>
            </div>
          ) : identity?.auth === "none" ? (
            <Button
              size="sm"
              data-testid="codex-login"
              disabled={authBusy || account.busy || !!pending}
              onClick={() => void authenticate("login")}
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
                  disabled={authBusy || account.busy || !!pending}
                  onClick={() => {
                    if (!confirmLogout) return setConfirmLogout(true);
                    setConfirmLogout(false);
                    void authenticate("logout");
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
          {(authError || account.error) && (
            <p role="alert">{t(account.error ?? "accountFailed")}</p>
          )}
        </section>
      )}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-ui-base font-medium">
            {t("models")} ({prefs.visible.length}/{prefs.models.length})
          </h3>
          <Button
            data-testid="codex-refresh"
            variant="outline"
            size="sm"
            disabled={catalog.busy || !!pending || authBusy}
            onClick={() => void catalog.read("refresh", true)}
          >
            {t(catalog.busy ? "loading" : "refresh")}
          </Button>
        </div>
        {failure && <p role="alert">{t(failure)}</p>}
        {!peer && (
          <>
            <p className="text-remote-foreground-muted">{t("preferences")}</p>
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (!prefs.canAdd(id)) return;
                const ok = prefs.add(id);
                save(ok);
                if (ok) setInput("");
              }}
            >
              <Input
                data-testid="codex-custom-id"
                placeholder={t("customId")}
                aria-label={t("customId")}
                value={input}
                onChange={(event) => setInput(event.target.value)}
              />
              <Button data-testid="codex-add" type="submit" size="sm" disabled={!prefs.canAdd(id)}>
                {t("add")}
              </Button>
            </form>
            {id && !prefs.canAdd(id) && <p role="alert">{t("invalidId")}</p>}
            {saveFailed && <p role="alert">{t("saveFailed")}</p>}
            {prefs.preferred && (
              <div className="flex flex-wrap items-center gap-2 break-all">
                {t("preferred")} {prefs.preferred}
                <Button
                  data-testid="codex-reset-default"
                  variant="outline"
                  size="sm"
                  onClick={() => save(prefs.select())}
                >
                  {t("resetDefault")}
                </Button>
              </div>
            )}
          </>
        )}
        {list && (
          <p className="text-remote-foreground-muted">
            {result?.stale && <strong>{t("stale")} · </strong>}
            {t(list.source)} · {t("fetched")} {new Date(list.fetchedAt).toLocaleString()}
          </p>
        )}
        <ul
          data-testid="codex-models"
          data-fetched={list?.fetchedAt}
          className="divide-y divide-border rounded-xl border border-border"
        >
          {prefs.models.map((model) => (
            <li
              data-codex-model={model.id}
              data-hidden={prefs.hidden.has(model.id)}
              data-default={prefs.preferred === model.id}
              key={model.id}
              className="space-y-1 break-words px-4 py-3"
            >
              <p className="font-medium">{model.displayName || model.id}</p>
              {model.displayName && model.displayName !== model.id && <code>{model.id}</code>}
              <p className="text-remote-foreground-muted">
                {t("effort")} {model.reasoningEfforts?.join(" · ") || "—"}
                {" / "}
                {t("default")} {model.defaultReasoningEffort ?? "—"}
              </p>
              {!peer && (
                <div className="flex flex-wrap items-center gap-2">
                  {prefs.preferred === model.id
                    ? t("preferred")
                    : !prefs.hidden.has(model.id) && (
                        <Button
                          size="sm"
                          variant="outline"
                          data-testid={`codex-default-${model.id}`}
                          onClick={() => save(prefs.select(model.id))}
                        >
                          {t("setDefault")}
                        </Button>
                      )}
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid={`codex-hide-${model.id}`}
                    disabled={!prefs.hidden.has(model.id) && prefs.visible.length <= 1}
                    onClick={() => save(prefs.toggle(model.id))}
                  >
                    {t(prefs.hidden.has(model.id) ? "show" : "hide")}
                  </Button>
                  {prefs.custom.has(model.id) && (
                    <Button
                      size="sm"
                      variant="outline"
                      data-testid={`codex-remove-${model.id}`}
                      onClick={() => save(prefs.remove(model.id))}
                    >
                      {t("remove")}
                    </Button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
