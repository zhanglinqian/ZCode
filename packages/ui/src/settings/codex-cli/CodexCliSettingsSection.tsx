import { Button } from "@/components/ui/button.js";
import { useCodexManagement } from "@/hooks/useCodexManagement.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export function CodexCliSettingsSection() {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const { version, catalog, change, pending, failure: changeError } = useCodexManagement();
  const runtime = version.result?.kind === "version" ? version.result : undefined;
  const release = runtime?.release;
  const result = catalog.result?.kind === "catalog" ? catalog.result : undefined;
  const list = result?.catalog;
  const failure = catalog.error ?? result?.failure;
  return (
    <div
      className="mx-auto w-full max-w-3xl space-y-6 px-6 py-6 text-ui-sm text-foreground"
      data-settings-search-id="settings.codex.title"
    >
      <div>
        <h2 className="text-ui-lg font-semibold">{t("title")}</h2>
        <p className="mt-1 text-remote-foreground-muted">{t("description")}</p>
      </div>
      <section className="space-y-3 rounded-xl border border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-ui-base font-medium">{t("version")}</h3>
          <Button
            data-testid="codex-check"
            variant="outline"
            size="sm"
            disabled={version.busy || !!pending}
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
                disabled={!!pending || version.busy}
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
                disabled={!!pending || version.busy}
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
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-ui-base font-medium">
            {t("models")} {list && `(${list.models.length})`}
          </h3>
          <Button
            data-testid="codex-refresh"
            variant="outline"
            size="sm"
            disabled={catalog.busy || !!pending}
            onClick={() => void catalog.read("refresh", true)}
          >
            {t(catalog.busy ? "loading" : "refresh")}
          </Button>
        </div>
        {failure && <p role="alert">{t(failure)}</p>}
        {list && (
          <>
            <p className="text-remote-foreground-muted">
              {result?.stale && <strong>{t("stale")} · </strong>}
              {t(list.source)} · {t("fetched")} {new Date(list.fetchedAt).toLocaleString()}
            </p>
            <ul
              data-testid="codex-models"
              data-fetched={list.fetchedAt}
              className="divide-y divide-border rounded-xl border border-border"
            >
              {list.models.map((model) => (
                <li
                  data-codex-model={model.id}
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
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}
