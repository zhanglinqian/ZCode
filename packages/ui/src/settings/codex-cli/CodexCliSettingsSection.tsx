import { Terminal, Cpu, Bot, LoaderCircle } from "lucide-react";
import type { CodexManagementParams, CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { useState, useEffect } from "react";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useCodexModelPreferences } from "@/hooks/useCodexModelPreferences.js";
import { Button } from "@/components/ui/button.js";
import { type CodexPeer, useCodexManagement, useCodexTargets } from "@/hooks/useCodexManagement.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { SettingsSplitLayout } from "@/settings/SettingsSplitLayout.js";
import {
  SettingsNavigationGroup,
  SettingsNavigationItem,
  SettingsNavigationPane,
} from "@/settings/SettingsNavigationItem.js";
import {
  SettingsDetailCard,
  settingsDetailCardClassName,
  SettingsDetailCardHeader,
} from "@/settings/SettingsDetailCard.js";
import { CodexQuotaSection, DshQuotaSection } from "./EngineQuota.js";
import {
  DshCredentialCard,
  DshModelCard,
  EngineRuntimeStatusCard,
  engineManagementAdapters,
} from "./LocalEngineStatusCard.js";
import { MiniMaxEnginePanel, WorkBuddyEnginePanel } from "./LocalEnginePanels.js";

export function CodexCliSettingsSection() {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.codex.${key}` });
  const peers = useCodexTargets();
  const [selected, select] = useState("");
  const peer = peers.get(selected);
  return (
    <div
      className="space-y-4 text-ui-base text-foreground"
      data-settings-search-id="settings.codex.title"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="text-ui-base leading-6 text-foreground-subtle">
          {t(peer ? "pairedDescription" : "overview")}
        </p>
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
    request,
    version,
    catalog,
    quota,
    dshQuota,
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
  type Settings = Extract<CodexManagementResult, { kind: "settings" }>;
  const [settings, setSettings] = useState<Settings>();
  const [mode, setMode] = useState<Settings["source"]["mode"]>("auto");
  const [url, setUrl] = useState("");
  const [notice, setNotice] = useState("");
  const [engine, selectEngine] = useState("codex");
  const [action, setAction] = useState<CodexManagementParams["action"]>();
  const working = !!action;
  const installing = action === "dshInstall";
  useEffect(() => {
    if (peer) return;
    let active = true;
    void request({ action: "settings" })
      .then((data) => {
        if (!active) return;
        if (data?.kind !== "settings") {
          setNotice("unsupported");
          return;
        }
        setSettings(data);
        setMode(data.source.mode);
        setUrl(data.source.mode === "custom" ? data.source.url : "");
      })
      .catch(() => {
        if (active) setNotice("unsupported");
      });
    return () => {
      active = false;
    };
  }, [peer, request, runtime?.generation]);
  // WorkBuddy / MiniMax Code 面板的「重新检测」：只重读本机 settings，不触发安装或下载。
  const refreshSettings = () =>
    void request({ action: "settings" })
      .then((data) => {
        if (data?.kind === "settings") setSettings(data);
      })
      .catch(() => undefined);
  const draft = mode === "custom" ? ({ mode, url: url.trim() } as const) : { mode };
  const dirty =
    settings &&
    (mode !== settings.source.mode ||
      (settings.source.mode === "custom" && url.trim() !== settings.source.url));
  async function configure(params: CodexManagementParams) {
    setAction(params.action);
    setNotice("");
    try {
      const data = await request(params);
      if (data?.kind === "settings") {
        setSettings(data);
        if (params.action === "sourceSave") {
          setNotice("saved");
          await version.read("version");
        }
      } else if (data?.kind === "probe") setNotice(data.ok ? "reachable" : "probe" + data.stage);
      else setNotice(data?.kind === "error" ? data.reason : "unsupported");
    } catch {
      setNotice("registry");
    } finally {
      setAction(undefined);
    }
  }
  const dsh = settings?.dsh;
  const workbuddy = settings?.workbuddy;
  const minimax = settings?.minimax;
  const dshRuntimeStatus = engineManagementAdapters.dsh.adaptRuntimeStatus(dsh);
  const codexRuntimeStatus = engineManagementAdapters.codex.adaptRuntimeStatus({ runtime, settings });
  const missing = !runtime && settings?.missing;
  const readQuota = quota.read;
  const readDshQuota = dshQuota.read;
  const consumeResetCredit = async (creditId: string | null, idempotencyKey: string) => {
    try {
      const result = await request({
        action: "consumeResetCredit",
        idempotencyKey,
        ...(creditId ? { creditId } : {}),
      });
      if (result?.kind === "resetCredit") return result.outcome;
      return "error" as const;
    } catch {
      return "error" as const;
    } finally {
      void readQuota("quota");
    }
  };
  useEffect(() => {
    if (engine === "codex" && runtime) void readQuota("quota");
  }, [engine, runtime, readQuota]);
  useEffect(() => {
    if (engine === "dsh" && dsh?.state === "installed") void readDshQuota("dshQuota");
  }, [engine, dsh?.state, readDshQuota]);
  const release = runtime?.release;
  const result = catalog.result?.kind === "catalog" ? catalog.result : undefined;
  const list = result?.catalog;
  const prefs = useCodexModelPreferences(list, !peer);
  const [input, setInput] = useState("");
  const [saveFailed, setSaveFailed] = useState(false);
  const id = input.trim();
  const save = (ok: boolean) => setSaveFailed(!ok);
  const failure = catalog.error ?? result?.failure;
  const engines = [
    { key: "codex", name: "Codex CLI", Icon: Terminal, ready: !!runtime },
    ...(peer
      ? []
      : [
          { key: "dsh", name: "DeepSeek Harness", Icon: Bot, ready: dsh?.state === "installed" },
          {
            key: "workbuddy",
            name: "WorkBuddy CLI",
            Icon: Bot,
            ready: workbuddy?.state === "installed",
          },
          {
            key: "minimax",
            name: "MiniMax Code",
            Icon: Bot,
            ready: minimax?.state === "installed",
          },
          { key: "native", name: "ZCode CLI", Icon: Cpu, ready: true },
        ]),
  ];
  const current = engines.find((item) => item.key === engine) ?? engines[0]!;
  return (
    <SettingsSplitLayout
      detailProps={{ className: "space-y-4" }}
      navigation={
        <SettingsNavigationPane>
          <SettingsNavigationGroup title={t("title")}>
            {engines.map(({ key, name, Icon, ready }) => (
              <SettingsNavigationItem
                key={key}
                label={name}
                selected={key === engine}
                testId={"engine-" + key}
                onSelect={() => selectEngine(key)}
                icon={<Icon className="size-4" />}
                trailing={
                  <span className="hidden md:flex">
                    <StatusDot tone={ready ? "green" : "muted"} />
                  </span>
                }
              />
            ))}
          </SettingsNavigationGroup>
        </SettingsNavigationPane>
      }
    >
      <h3 className="flex items-center gap-2 py-1 text-ui-lg font-medium">
        <current.Icon className="size-5" />
        {current.name}
      </h3>
      {engine === "native" && (
        <SettingsDetailCard data-testid="native-detail">
          <p>ZCode CLI · {t("nativeEngine")}</p>
        </SettingsDetailCard>
      )}
      {engine === "dsh" && (
        <EngineRuntimeStatusCard
          testId="dsh-engine"
          installDirectoryTestId="dsh-install-directory"
          status={dshRuntimeStatus}
          statusText={
            installing ? (
              <span role="status" className="flex items-center gap-2">
                <LoaderCircle className="size-4 animate-spin" />
                {t("installing")}
              </span>
            ) : !dsh ? (
              t("dshUnsupported")
            ) : dsh.state === "installed" ? (
              dsh.version
            ) : (
              t(dsh.state === "missing" ? "missing" : "dshBroken")
            )
          }
          sourceLabel={dshRuntimeStatus?.source ? t(dshRuntimeStatus.source) : undefined}
        >
          {dsh && !dsh.nodeReady && <p>{t("dshNode")}</p>}
          {dsh?.state === "missing" && (
            <Button
              disabled={working || dirty || !dsh.nodeReady}
              onClick={() =>
                void configure({
                  action: "dshInstall",
                  generation: dsh.generation,
                  version: dsh.candidate,
                })
              }
            >
              {t("dshInstall")} {dsh.candidate}
            </Button>
          )}
        </EngineRuntimeStatusCard>
      )}
      {engine === "dsh" && dsh?.state === "installed" && (
        <DshCredentialCard credential={dsh.credential} />
      )}
      {engine === "dsh" && dsh?.state === "installed" && (
        <DshQuotaSection
          quota={dshQuota.result?.kind === "dshQuota" ? dshQuota.result : undefined}
          error={dshQuota.error}
          loading={dshQuota.busy}
        />
      )}
      {engine === "dsh" && <DshModelCard visible={dsh?.state === "installed"} />}
      {engine === "workbuddy" && (
        <WorkBuddyEnginePanel
          status={workbuddy}
          local={!peer}
          missingHint={t("workbuddyMissing")}
          onRefresh={refreshSettings}
          install={
            workbuddy
              ? {
                  version: workbuddy.candidate,
                  nodeReady: workbuddy.nodeReady,
                  installing: action === "workbuddyInstall",
                  disabled: working || !!pending || authBusy || !!dirty,
                  failed: notice === "installFailed" && action === undefined,
                  nodeMissingHint: t("workbuddyNodeMissing"),
                  downloadHint: t("workbuddyDownloadHint"),
                  onInstall: () =>
                    void configure({
                      action: "workbuddyInstall",
                      ...(workbuddy.candidate ? { version: workbuddy.candidate } : {}),
                    }),
                }
              : undefined
          }
        />
      )}
      {engine === "minimax" && (
        <MiniMaxEnginePanel
          status={minimax}
          local={!peer}
          missingHint={t("minimaxMissing")}
          request={request}
          onRefresh={refreshSettings}
          install={
            minimax
              ? {
                  version: minimax.candidate,
                  nodeReady: minimax.nodeReady,
                  installing: action === "minimaxInstall",
                  disabled: working || !!pending || authBusy || !!dirty,
                  failed: notice === "installFailed" && action === undefined,
                  nodeMissingHint: t("minimaxNodeMissing"),
                  onInstall: () =>
                    void configure({
                      action: "minimaxInstall",
                      ...(minimax.candidate ? { version: minimax.candidate } : {}),
                    }),
                }
              : undefined
          }
        />
      )}
      <div hidden={engine !== "codex"} className="space-y-3">
        <EngineRuntimeStatusCard
          testId="codex-runtime"
          installDirectoryTestId="codex-install-directory"
          status={codexRuntimeStatus}
          statusText={
            missing && settings
              ? `${t("missing")} ${settings.candidate ?? "—"}`
              : runtime
                ? <span data-testid="codex-version">{runtime.version}</span>
                : version.error
                  ? t(version.error)
                  : t("localEngineUnsupported")
          }
          sourceLabel={codexRuntimeStatus?.source ? t(codexRuntimeStatus.source) : undefined}
          headerAction={
            <Button
              data-testid="codex-check"
              variant="outline"
              size="sm"
              disabled={version.busy || !!pending || authBusy || working || dirty}
              onClick={() =>
                missing ? void configure({ action: "candidate" }) : void version.read("check")
              }
            >
              {t(version.busy ? "loading" : "check")}
            </Button>
          }
        >
          {runtime?.version.split("+")[0]?.includes("-") && <p>{t("prerelease")}</p>}
          {missing && settings && (
            <div className="space-y-2">
              {settings.mirrorOnly && <p>{t("mirrorOnly")}</p>}
              {settings.candidate && (
                <Button
                  size="sm"
                  data-testid="codex-install"
                  disabled={dirty || working || !!pending}
                  onClick={() =>
                    void change({
                      action: "install",
                      generation: settings.selection,
                      version: settings.candidate!,
                    })
                  }
                >
                  {t("install")} {settings.candidate}
                </Button>
              )}
              {pending && <p role="status">{t("installing")}</p>}
            </div>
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
                  disabled={!!pending || authBusy || version.busy || working || dirty}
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
              {settings?.migration &&
                runtime.source === "bundle" &&
                runtime.version === "0.171.0-alpha.13.2" && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={dirty || working || !!pending || authBusy || version.busy}
                    onClick={() =>
                      void change({
                        action: "install",
                        generation: runtime.generation!,
                        version: runtime.version,
                      })
                    }
                  >
                    {t("migrate")} {runtime.version}
                  </Button>
                )}
              {runtime.source === "managed" && (peer || settings?.rollback) && (
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="codex-rollback"
                  disabled={!!pending || authBusy || version.busy || working || dirty}
                  onClick={() =>
                    void change({ action: "rollback", generation: runtime.generation! })
                  }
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
          {!missing && version.error && <p role="alert">{t(version.error)}</p>}
          {runtime?.source === "bundle" && (
            <p className="text-remote-foreground-muted">{t("bundled")}</p>
          )}
        </EngineRuntimeStatusCard>
        {!missing && (
          <>
            {!peer && (
              <SettingsDetailCard data-testid="codex-account" data-auth={identity?.auth}>
                <SettingsDetailCardHeader
                  title={t("account")}
                  action={
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={account.busy || authBusy || !!pending}
                      onClick={() => {
                        setConfirmLogout(false);
                        void account.read("account");
                        void quota.read("quota");
                      }}
                    >
                      {t(account.busy ? "loading" : "reloadAccount")}
                    </Button>
                  }
                />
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
              </SettingsDetailCard>
            )}
            <CodexQuotaSection
              quota={quota.result?.kind === "quota" ? quota.result : undefined}
              error={quota.error}
              loading={quota.busy}
              onRefresh={() => void readQuota("quota")}
              onConsumeResetCredit={peer ? undefined : consumeResetCredit}
            />
            <section className="space-y-3">
              <SettingsDetailCardHeader
                title={
                  <>
                    {t("models")} ({prefs.visible.length}/{prefs.models.length})
                  </>
                }
                action={
                  <Button
                    data-testid="codex-refresh"
                    variant="outline"
                    size="sm"
                    disabled={catalog.busy || !!pending || authBusy}
                    onClick={() => void catalog.read("refresh", true)}
                  >
                    {t(catalog.busy ? "loading" : "refresh")}
                  </Button>
                }
              />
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
                    <Button
                      data-testid="codex-add"
                      type="submit"
                      size="sm"
                      disabled={!prefs.canAdd(id)}
                    >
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
          </>
        )}
      </div>
      {!peer && (
        <div className="space-y-2">
          {settings && (
            <fieldset
              disabled={working || !!pending || version.busy}
              className={settingsDetailCardClassName}
            >
              <legend className="text-ui-base font-medium">{t("downloadSource")}</legend>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={mode}
                  onValueChange={(next) => {
                    setMode(next as typeof mode);
                    setNotice("");
                  }}
                >
                  <SelectTrigger
                    aria-label={t("downloadSource")}
                    data-testid="engine-source"
                    data-value={mode}
                    className="w-44"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="start">
                    {(["auto", "mirror", "official", "custom"] as const).map((x) => (
                      <SelectItem key={x} value={x} data-engine-source-option={x}>
                        {t("source" + x)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {mode === "custom" && (
                  <Input
                    aria-label={t("sourcecustom")}
                    value={url}
                    placeholder="https://registry.example.org/npm/"
                    onChange={(e) => {
                      setUrl(e.target.value);
                      setNotice("");
                    }}
                  />
                )}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void configure({ action: "sourceProbe", source: draft })}
                >
                  {t("probe")}
                </Button>
                <Button
                  size="sm"
                  data-testid="engine-save"
                  onClick={() =>
                    void configure({
                      action: "sourceSave",
                      source: draft,
                      expected: settings.revision,
                    })
                  }
                >
                  {t("saveSource")}
                </Button>
              </div>
            </fieldset>
          )}
          {notice && (
            <p role="status" data-testid={notice === "saved" ? "engine-saved" : undefined}>
              {t(notice)}
            </p>
          )}
        </div>
      )}
    </SettingsSplitLayout>
  );
}
