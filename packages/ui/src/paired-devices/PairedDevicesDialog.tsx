/* oxlint-disable eslint(max-lines) -- 配对设置与全局入站裁决复用平台设备目录。 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Copy, UserPlus } from "lucide-react";
import QRCode from "qrcode";
import {
  PAIRED_DEVICE_RELAY_HOST,
  buildPairedDeviceServerTarget,
  buildRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
  type PairedDeviceRecord,
  type PairedDeviceSelf,
  type PairingRequest,
  type RemoteTarget,
} from "@zcode/shared";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  PAIRED_DEVICE_STATUS_DOT_CLASS,
  usePairedDeviceSwitcherStore,
} from "@/store/pairedDeviceSwitcherStore.js";

/** 已配对设备在远程项目目录里的主机 id：与地址无关，设备换 IP 不换身份。 */
export function pairedDeviceHostId(
  device: Pick<PairedDeviceRecord, "deviceId">,
): string {
  return remoteHostIdFromWorkspaceIdentity(
    buildRemoteWorkspaceIdentity(
      "/",
      buildPairedDeviceServerTarget({
        deviceId: device.deviceId,
        host: "unused",
        port: 1,
      }),
    ),
  )!;
}

export function pairedDeviceTarget(
  device: PairedDeviceRecord,
): RemoteTarget | null {
  // 没有局域网地址的设备（经中继配对）用 relay 主机名标记，连接时自动走中枢殿。
  return buildPairedDeviceServerTarget({
    deviceId: device.deviceId,
    host: device.lanEndpoint?.host ?? PAIRED_DEVICE_RELAY_HOST,
    port: device.lanEndpoint?.port ?? 0,
    name: device.displayName,
  });
}

/** 配对设备弹窗：本机码、添加设备、设备列表与入站裁决共享一个面板；侧栏触发器与设备页共用。 */
export function PairedDevicesSettings() {
  const { intl } = useZCodeIntl();
  const platform = useOptionalPlatform();
  const services = useBaseWorkspaceServices();
  const [self, setSelf] = useState<PairedDeviceSelf | null>(null);
  const [devices, setDevices] = useState<PairedDeviceRecord[]>([]);
  const [codeInput, setCodeInput] = useState("");
  const [adding, setAdding] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [ownCode, setOwnCode] = useState<{
    code: string;
    expiresAt: number;
  } | null>(null);
  const ownCodeValue = ownCode?.code ?? "";
  const [pairingQr, setPairingQr] = useState<{
    code: string;
    src: string;
  } | null>(null);
  const pairingCodeLoadRequestedRef = useRef(false);
  useEffect(() => {
    if (!ownCodeValue) return;
    let cancelled = false;
    // 二维码只派生自当前配对码；重新生成或卸载后，旧异步结果不能覆盖新码。
    void QRCode.toDataURL(ownCodeValue, {
      width: 512,
      margin: 4,
      errorCorrectionLevel: "M",
    })
      .then((src) => {
        if (!cancelled) setPairingQr({ code: ownCodeValue, src });
      })
      .catch(() => logger.warn("failed to render pairing QR code"));
    return () => {
      cancelled = true;
    };
  }, [ownCodeValue]);
  const [relayUrlInput, setRelayUrlInput] = useState("");
  const [discovered, setDiscovered] = useState<
    { deviceId: string; displayName: string; host: string; port: number }[]
  >([]);
  const [pairingDeviceId, setPairingDeviceId] = useState<string | null>(null);
  const [savingRelayUrl, setSavingRelayUrl] = useState(false);
  const [renaming, setRenaming] = useState<{
    deviceId: string;
    value: string;
  } | null>(null);
  const useOptionalPlatformRef = useRef(platform);
  useOptionalPlatformRef.current = platform;
  // 连接状态由切换器同步进 store（单一写入方），弹窗只读；目录重读后 bump 让切换器跟着刷新。
  const connectionStatus = usePairedDeviceSwitcherStore(
    (state) => state.connectionStatus,
  );
  // 仅控制端设备（手机）是对方连入本机，本机不发起连接：它的在线状态来自 Main acceptor 的
  // 入站快照（docs/paired-devices §6.2）。切换器的 connectionStatus 只为可被控设备维护，
  // 此前设备行对所有设备都读它，仅控制端设备永远落到「未连接，会自动重试」。
  // null 表示当前平台不提供该能力。
  const [inboundPeerDeviceIds, setInboundPeerDeviceIds] = useState<
    string[] | null
  >(null);
  const bumpDirectoryVersion = usePairedDeviceSwitcherStore(
    (state) => state.bumpDirectoryVersion,
  );

  const directoryVersion = usePairedDeviceSwitcherStore(
    (state) => state.directoryVersion,
  );

  const reload = useCallback(async () => {
    if (!platform?.listPairedDevices || !platform.getPairedDeviceSelf) return;
    const [list, selfInfo] = await Promise.all([
      platform.listPairedDevices(),
      platform.getPairedDeviceSelf(),
    ]);
    setDevices(list);
    setSelf(selfInfo);
    setDiscovered(await (platform.listDiscoveredPairedDevices?.() ?? []));
    setRelayUrlInput(selfInfo.relayUrl ?? "");
  }, [platform]);

  useEffect(() => {
    void reload().catch((error) => {
      logger.warn("failed to load paired devices", error);
    });
  }, [reload, directoryVersion]);

  // 局域网里发现的设备变化时刷新列表（有人在别处上下线）。
  useEffect(() => {
    const platform = useOptionalPlatformRef.current;
    if (!platform?.onDiscoveredPairedDevicesChanged) return;
    return platform.onDiscoveredPairedDevicesChanged(() => {
      void (async () => {
        setDiscovered(await (platform.listDiscoveredPairedDevices?.() ?? []));
        setDevices(await (platform.listPairedDevices?.() ?? []));
      })().catch((error) =>
        logger.warn("failed to refresh discovered paired devices", error),
      );
    });
  }, []);

  useEffect(() => {
    const platform = useOptionalPlatformRef.current;
    if (
      !platform?.listPairedDeviceInboundPeers ||
      !platform.onPairedDeviceInboundPeersChanged
    )
      return;
    let disposed = false;
    let latestRequest = 0;
    const refresh = async () => {
      const request = ++latestRequest;
      const result = await platform.listPairedDeviceInboundPeers!();
      // 迟到的旧快照不得覆盖较新的读取结果。
      if (!disposed && request === latestRequest) {
        setInboundPeerDeviceIds(result.deviceIds);
      }
    };
    const warn = (error: unknown) =>
      logger.warn("failed to refresh paired device inbound peers", error);
    // 先订阅再取快照：两者之间发生的变化由事件触发的重读覆盖，最坏多读一次；
    // 反过来会漏掉「取完快照、尚未订阅」窗口里的变化。
    const unsubscribe = platform.onPairedDeviceInboundPeersChanged(() => {
      void refresh().catch(warn);
    });
    void refresh().catch(warn);
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  const handleGenerateCode = useCallback(async (refresh: boolean) => {
    setGenerating(true);
    try {
      const result = await platform?.createPairedDevicePairingCode?.({
        refresh,
      });
      if (!result || !result.success) {
        toast(
          intl.formatMessage(
            { id: "pairedDevices.code.failed" },
            { error: result?.error ?? "" },
          ),
          { variant: "warning" },
        );
        return;
      }
      setOwnCode({ code: result.code, expiresAt: Number.MAX_SAFE_INTEGER });
    } finally {
      setGenerating(false);
    }
  }, [platform, intl]);

  useEffect(() => {
    if (
      !platform?.createPairedDevicePairingCode ||
      pairingCodeLoadRequestedRef.current
    )
      return;
    pairingCodeLoadRequestedRef.current = true;
    void handleGenerateCode(false);
  }, [handleGenerateCode, platform]);

  const handleCopyCode = useCallback(async () => {
    if (!ownCode) return;
    try {
      await navigator.clipboard.writeText(ownCode.code);
      toast(intl.formatMessage({ id: "pairedDevices.code.copied" }), {
        variant: "success",
      });
    } catch {
      // 剪贴板不可用时码仍显示在输入框里，用户可以手动选中复制。
    }
  }, [ownCode, intl]);

  /** 对局域网里发现的设备发起配对：按它的当前地址直连，对方屏幕上仍会出现批准请求。 */
  const handlePairDiscovered = useCallback(
    async (device: { deviceId: string; host: string; port: number }) => {
      setPairingDeviceId(device.deviceId);
      try {
        const result = await platform?.requestPairedDevicePairing?.({
          host: device.host,
          port: device.port,
        });
        toast(
          result?.success
            ? intl.formatMessage(
                { id: "pairedDevices.add.success" },
                { name: result.device.displayName },
              )
            : intl.formatMessage(
                { id: "pairedDevices.add.failed" },
                { error: result?.error ?? "unsupported" },
              ),
          { variant: result?.success ? "success" : "warning" },
        );
        await reload();
        bumpDirectoryVersion();
      } finally {
        setPairingDeviceId(null);
      }
    },
    [platform, intl, reload, bumpDirectoryVersion],
  );

  const handleSaveRelayUrl = useCallback(async () => {
    setSavingRelayUrl(true);
    try {
      const result = await platform?.setPairedDeviceRelayUrl?.({
        url: relayUrlInput.trim(),
      });
      toast(
        result?.success
          ? intl.formatMessage({ id: "pairedDevices.relay.saved" })
          : intl.formatMessage(
              { id: "pairedDevices.relay.failed" },
              { error: result?.error ?? "" },
            ),
        { variant: result?.success ? "success" : "warning" },
      );
      await reload();
      bumpDirectoryVersion();
    } finally {
      setSavingRelayUrl(false);
    }
  }, [platform, relayUrlInput, intl, reload, bumpDirectoryVersion]);

  const handleAdd = useCallback(async () => {
    const code = codeInput.trim();
    if (!code) {
      toast(intl.formatMessage({ id: "pairedDevices.add.invalid" }), {
        variant: "warning",
      });
      return;
    }
    setAdding(true);
    try {
      const result = await platform?.requestPairedDevicePairing?.({ code });
      if (!result || !result.success) {
        toast(
          intl.formatMessage(
            { id: "pairedDevices.add.failed" },
            { error: result?.error ?? "unsupported" },
          ),
          { variant: "warning" },
        );
        return;
      }
      setCodeInput("");
      toast(
        intl.formatMessage(
          { id: "pairedDevices.add.success" },
          { name: result.device.displayName },
        ),
        { variant: "success" },
      );
      await reload();
      bumpDirectoryVersion();
    } finally {
      setAdding(false);
    }
  }, [codeInput, platform, intl, reload, bumpDirectoryVersion]);

  const handleRename = useCallback(async () => {
    if (!renaming) return;
    const result = await platform?.renamePairedDevice?.({
      deviceId: renaming.deviceId,
      displayName: renaming.value,
    });
    if (!result?.success) {
      toast(
        intl.formatMessage(
          { id: "pairedDevices.rename.failed" },
          { error: result?.error ?? "" },
        ),
        { variant: "warning" },
      );
      return;
    }
    setRenaming(null);
    await reload();
    bumpDirectoryVersion();
  }, [renaming, platform, intl, reload, bumpDirectoryVersion]);

  /** 移除 = 撤销配对：先尽力通知对端删除本机记录，再删除本机记录与项目目录里的主机行。 */
  const handleRemove = useCallback(
    async (device: PairedDeviceRecord) => {
      try {
        await services.remoteProjectService?.removeHost(
          pairedDeviceHostId(device),
        );
      } catch {
        // 设备可能从未加入项目目录；继续撤销配对关系。
      }
      await platform?.removePairedDevice?.({ deviceId: device.deviceId });
      await reload();
      bumpDirectoryVersion();
    },
    [services.remoteProjectService, platform, reload, bumpDirectoryVersion],
  );

  return (
    <div
      data-testid="paired-devices-settings"
      className="space-y-4 rounded-xl border border-card-border bg-card p-4"
    >
      <section className="space-y-1">
        <h3 className="text-ui-sm font-medium">
          {intl.formatMessage({ id: "pairedDevices.self" })}
        </h3>
        {self ? (
          <p className="text-ui-xs text-muted-foreground break-all">
            {self.displayName}
            <br />
            {self.inboundPort
              ? intl.formatMessage(
                  { id: "pairedDevices.selfPort" },
                  { port: self.inboundPort },
                )
              : intl.formatMessage({ id: "pairedDevices.selfPortOff" })}
          </p>
        ) : (
          <p className="text-ui-xs text-muted-foreground">
            {intl.formatMessage({ id: "pairedDevices.selfUnavailable" })}
          </p>
        )}
      </section>

      <section className="space-y-2.5">
        <h3 className="text-ui-sm font-medium">
          {intl.formatMessage({ id: "pairedDevices.code.title" })}
        </h3>
        <p className="text-ui-xs text-muted-foreground">
          {intl.formatMessage({ id: "pairedDevices.code.hint" })}
        </p>
        {ownCode ? (
          <div className="grid min-w-0 gap-3 rounded-lg border border-border bg-background p-3 md:grid-cols-[12rem_minmax(0,1fr)] md:items-start">
            {pairingQr?.code === ownCode.code ? (
              <img
                data-testid="paired-code-qr"
                src={pairingQr.src}
                alt={intl.formatMessage({ id: "pairedDevices.code.qr" })}
                className="size-48 max-w-full rounded-md bg-white p-2"
                width={192}
                height={192}
              />
            ) : (
              <div
                className="size-48 max-w-full rounded-md bg-muted"
                role="status"
                aria-label={intl.formatMessage({ id: "pairedDevices.code.loading" })}
              />
            )}
            <div className="min-w-0 space-y-2">
              <textarea
                data-testid="paired-code-value"
                readOnly
                value={ownCode.code}
                aria-label={intl.formatMessage({
                  id: "pairedDevices.code.title",
                })}
                className="w-full resize-none break-all rounded-md border border-border bg-input p-2 font-mono text-ui-xs"
                rows={3}
                onFocus={(event) => event.currentTarget.select()}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="paired-code-copy"
                  onClick={() => void handleCopyCode()}
                >
                  <Copy className="size-4" />
                  {intl.formatMessage({ id: "pairedDevices.code.copy" })}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={generating}
                  data-testid="paired-code-generate"
                  onClick={() => void handleGenerateCode(true)}
                >
                  {intl.formatMessage({ id: "pairedDevices.code.regenerate" })}
                </Button>
              </div>
              <p className="text-ui-xs text-muted-foreground">
                {intl.formatMessage({ id: "pairedDevices.code.valid" })}
              </p>
            </div>
          </div>
        ) : generating ? (
          <p className="text-ui-xs text-muted-foreground" role="status">
            {intl.formatMessage({ id: "pairedDevices.code.loading" })}
          </p>
        ) : null}
        {!ownCode ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={generating}
            data-testid="paired-code-generate"
            onClick={() => void handleGenerateCode(true)}
          >
            {intl.formatMessage({ id: "pairedDevices.code.regenerate" })}
          </Button>
        ) : null}
      </section>

      <section className="space-y-2">
        <h3 className="text-ui-sm font-medium">
          {intl.formatMessage({ id: "pairedDevices.add.title" })}
        </h3>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
          <textarea
            data-testid="paired-code-input"
            value={codeInput}
            onChange={(event) => setCodeInput(event.target.value)}
            placeholder={intl.formatMessage({
              id: "pairedDevices.add.codePlaceholder",
            })}
            aria-label={intl.formatMessage({ id: "pairedDevices.add.title" })}
            rows={2}
            className="flex-1 resize-none break-all rounded-md border border-border bg-background p-2 font-mono text-ui-xs"
          />
          <Button
            type="button"
            size="sm"
            className="shrink-0"
            onClick={handleAdd}
            disabled={adding}
          >
            <UserPlus className="size-4" />
            {adding
              ? intl.formatMessage({ id: "pairedDevices.add.waiting" })
              : intl.formatMessage({ id: "pairedDevices.add.submit" })}
          </Button>
        </div>
      </section>
      <section className="space-y-2">
        <h3 className="text-ui-sm font-medium">
          {intl.formatMessage({ id: "pairedDevices.list" })}
        </h3>
        {devices.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-4 text-ui-xs text-muted-foreground">
            {intl.formatMessage({ id: "pairedDevices.empty" })}
          </p>
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-background">
            {devices.map((device) => {
              // 仅控制端设备读入站快照；平台不提供时不显示状态，不回退成「未连接，会自动重试」。
              const rowStatus =
                device.clientRole === "controller"
                  ? inboundPeerDeviceIds === null
                    ? null
                    : inboundPeerDeviceIds.includes(device.deviceId)
                      ? "online"
                      : "notConnected"
                  : connectionStatus[device.deviceId] ?? "offline";
              return (
              <li
                key={device.deviceId}
                className="px-3 py-2.5"
              >
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <div className="min-w-0 flex-1 basis-48">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <p className="truncate text-ui-sm font-medium">
                        {device.displayName}
                      </p>
                    {device.clientRole === "controller" && (
                      <span className="rounded-md bg-tag px-1.5 py-0.5 text-ui-xs text-muted-foreground">
                        {intl.formatMessage({
                          id: "pairedDevices.role.controller",
                        })}
                      </span>
                    )}
                    </div>
                    <p className="truncate text-ui-xs text-muted-foreground">
                      {device.lanEndpoint
                        ? `${device.lanEndpoint.host}:${device.lanEndpoint.port}`
                        : intl.formatMessage({ id: "pairedDevices.viaRelay" })}
                    </p>
                  </div>
                  {/* 可被控设备已配对即自动保活（docs/paired-devices §7.3），不再需要手动连接；这里只显示状态。 */}
                  {rowStatus && (
                    <span
                      className="flex shrink-0 items-center gap-1.5 text-ui-xs text-muted-foreground"
                      data-testid="paired-device-dialog-status"
                      data-connection-status={rowStatus}
                    >
                      <span
                        aria-hidden="true"
                        className={`size-2 rounded-full ${
                          PAIRED_DEVICE_STATUS_DOT_CLASS[
                            rowStatus === "notConnected" ? "offline" : rowStatus
                          ]
                        }`}
                      />
                      {intl.formatMessage({
                        id: `pairedDevices.status.${rowStatus}`,
                      })}
                    </span>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void handleRemove(device)}
                  >
                    {intl.formatMessage({ id: "pairedDevices.remove" })}
                  </Button>
                </div>
                {renaming?.deviceId === device.deviceId ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Input
                      value={renaming.value}
                      onChange={(event) =>
                        setRenaming({
                          deviceId: device.deviceId,
                          value: event.target.value,
                        })
                      }
                      aria-label={intl.formatMessage({
                        id: "pairedDevices.rename",
                      })}
                      className="flex-1"
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void handleRename();
                      }}
                    />
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void handleRename()}
                    >
                      {intl.formatMessage({ id: "pairedDevices.rename.save" })}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setRenaming(null)}
                    >
                      {intl.formatMessage({
                        id: "pairedDevices.rename.cancel",
                      })}
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="mt-1 px-2 text-ui-xs"
                    onClick={() =>
                      setRenaming({
                        deviceId: device.deviceId,
                        value: device.displayName,
                      })
                    }
                  >
                    {intl.formatMessage({ id: "pairedDevices.rename" })}
                  </Button>
                )}
              </li>
              );
            })}
          </ul>
        )}
      </section>
      <details className="space-y-4">
        <summary className="cursor-pointer text-ui-sm text-muted-foreground">
          {intl.formatMessage({ id: "pairedDevices.options" })}
        </summary>
        <section className="space-y-2">
          <h3 className="text-ui-sm font-medium">
            {intl.formatMessage({ id: "pairedDevices.relay.title" })}
          </h3>
          <p className="text-ui-xs text-muted-foreground">
            {intl.formatMessage({ id: "pairedDevices.relay.hint" })}
            {self?.relayUrl
              ? self.relayOnline
                ? intl.formatMessage({ id: "pairedDevices.relay.online" })
                : intl.formatMessage({ id: "pairedDevices.relay.offline" })
              : ""}
          </p>
          <div className="flex items-center gap-2">
            <Input
              value={relayUrlInput}
              onChange={(event) => setRelayUrlInput(event.target.value)}
              placeholder="ws://host:port/v1/ws"
              aria-label={intl.formatMessage({
                id: "pairedDevices.relay.title",
              })}
              className="flex-1"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={savingRelayUrl}
              onClick={() => void handleSaveRelayUrl()}
            >
              {intl.formatMessage({ id: "pairedDevices.relay.save" })}
            </Button>
          </div>
        </section>

        <section className="space-y-2">
          <h3 className="text-ui-sm font-medium">
            {intl.formatMessage({ id: "pairedDevices.discovered.title" })}
          </h3>
          <p className="text-ui-xs text-muted-foreground">
            {intl.formatMessage({ id: "pairedDevices.discovered.hint" })}
          </p>
          {discovered.length === 0 ? (
            <p className="text-ui-xs text-muted-foreground">
              {intl.formatMessage({ id: "pairedDevices.discovered.empty" })}
            </p>
          ) : (
            <ul className="space-y-1">
              {discovered.map((device) => {
                const paired = devices.some(
                  (item) => item.deviceId === device.deviceId,
                );
                return (
                  <li
                    key={device.deviceId}
                    className="flex items-center gap-2 rounded-md border border-border p-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-ui-sm font-medium">
                        {device.displayName}
                      </p>
                      <p className="truncate text-ui-xs text-muted-foreground">
                        {device.host}:{device.port}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={paired || pairingDeviceId === device.deviceId}
                      onClick={() => void handlePairDiscovered(device)}
                    >
                      {paired
                        ? intl.formatMessage({
                            id: "pairedDevices.discovered.paired",
                          })
                        : intl.formatMessage({
                            id: "pairedDevices.discovered.pair",
                          })}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </details>
    </div>
  );
}

/** 入站配对申请：必须由本机用户明确批准，对端才会进入已配对设备目录。 */
function IncomingPairingRequest({
  request,
  onDone,
}: {
  request: PairingRequest;
  onDone: () => void;
}) {
  const { intl } = useZCodeIntl();
  const platform = useOptionalPlatform();
  const resolving = useRef(false);
  const resolve = async (accept: boolean) => {
    // Radix 的按钮和关闭事件可能在同一操作中触发，裁决只能提交一次。
    if (resolving.current) return;
    resolving.current = true;
    try {
      await platform?.resolvePairedDevicePairing?.({
        pairRequestId: request.pairRequestId,
        accept,
      });
      onDone();
    } catch (error) {
      resolving.current = false;
      logger.warn("failed to resolve paired device request", error);
    }
  };
  return (
    <AlertDialog
      open
      onOpenChange={(next) => (!next ? void resolve(false) : undefined)}
    >
      <AlertDialogContent data-pair-request-id={request.pairRequestId}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {intl.formatMessage({ id: "pairedDevices.incoming.title" })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {intl.formatMessage(
              {
                id:
                  request.requester.clientRole === "controller"
                    ? "pairedDevices.incoming.controllerDescription"
                    : "pairedDevices.incoming.description",
              },
              {
                name: request.requester.displayName,
                id: request.requester.deviceId,
              },
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel
            data-testid="paired-request-reject"
            onClick={() => void resolve(false)}
          >
            {intl.formatMessage({ id: "pairedDevices.incoming.reject" })}
          </AlertDialogCancel>
          <AlertDialogAction
            data-testid="paired-request-accept"
            onClick={() => void resolve(true)}
          >
            {intl.formatMessage({ id: "pairedDevices.incoming.accept" })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Root 唯一挂载的入站批准入口；设备管理在设置页中呈现。 */
export function PairedDevicesTrigger() {
  const platform = useOptionalPlatform();
  const [incoming, setIncoming] = useState<PairingRequest | null>(null);
  const bumpDirectoryVersion = usePairedDeviceSwitcherStore(
    (state) => state.bumpDirectoryVersion,
  );

  useEffect(() => {
    if (!platform?.onPairedDevicePairingRequested) return;
    return platform.onPairedDevicePairingRequested((request) =>
      setIncoming(request),
    );
  }, [platform]);

  if (!platform?.listPairedDevices) return null;
  return (
    <>
      {incoming ? (
        <IncomingPairingRequest
          key={incoming.pairRequestId}
          request={incoming}
          onDone={() => {
            // 旧裁决的迟到结果不能清除后续申请。
            setIncoming((current) =>
              current?.pairRequestId === incoming.pairRequestId
                ? null
                : current,
            );
            bumpDirectoryVersion();
          }}
        />
      ) : null}
    </>
  );
}
