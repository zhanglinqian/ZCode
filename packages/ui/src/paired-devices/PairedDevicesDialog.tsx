/* oxlint-disable eslint(max-lines) -- 配对设备弹窗：本机配对码、添加设备、设备列表与入站配对裁决共享同一平台状态。 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Copy, MonitorSmartphone, UserPlus } from "lucide-react";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

/** 已配对设备在远程项目目录里的主机 id：与地址无关，设备换 IP 不换身份。 */
export function pairedDeviceHostId(device: Pick<PairedDeviceRecord, "deviceId">): string {
  return remoteHostIdFromWorkspaceIdentity(
    buildRemoteWorkspaceIdentity(
      "/",
      buildPairedDeviceServerTarget({ deviceId: device.deviceId, host: "unused", port: 1 }),
    ),
  )!;
}

export function pairedDeviceTarget(device: PairedDeviceRecord): RemoteTarget | null {
  // 没有局域网地址的设备（经中继配对）用 relay 主机名标记，连接时自动走中枢殿。
  return buildPairedDeviceServerTarget({
    deviceId: device.deviceId,
    host: device.lanEndpoint?.host ?? PAIRED_DEVICE_RELAY_HOST,
    port: device.lanEndpoint?.port ?? 0,
    name: device.displayName,
  });
}

/** 配对设备弹窗：本机码、添加设备、设备列表与入站裁决共享一个面板；侧栏触发器与设备页共用。 */
export function PairedDevicesDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { intl } = useZCodeIntl();
  const platform = useOptionalPlatform();
  const services = useServices();
  const [self, setSelf] = useState<PairedDeviceSelf | null>(null);
  const [devices, setDevices] = useState<PairedDeviceRecord[]>([]);
  const [codeInput, setCodeInput] = useState("");
  const [adding, setAdding] = useState(false);
  const [ownCode, setOwnCode] = useState<{
    code: string;
    expiresAt: number;
    relayCode?: string;
    relayExpiresAt?: number;
  } | null>(null);
  const [relayUrlInput, setRelayUrlInput] = useState("");
  const [discovered, setDiscovered] = useState<
    { deviceId: string; displayName: string; host: string; port: number }[]
  >([]);
  const [pairingDeviceId, setPairingDeviceId] = useState<string | null>(null);
  const [savingRelayUrl, setSavingRelayUrl] = useState(false);
  const [busyDeviceId, setBusyDeviceId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ deviceId: string; value: string } | null>(null);
  const useOptionalPlatformRef = useRef(platform);
  useOptionalPlatformRef.current = platform;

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
    if (!open) return;
    setOwnCode(null);
    void reload().catch((error) => {
      logger.warn("failed to load paired devices", error);
    });
  }, [open, reload]);

  // 局域网里发现的设备变化时刷新列表（有人在别处上下线）。
  useEffect(() => {
    const platform = useOptionalPlatformRef.current;
    if (!platform?.onDiscoveredPairedDevicesChanged) return;
    return platform.onDiscoveredPairedDevicesChanged(() => {
      void (async () => {
        setDiscovered(await (platform.listDiscoveredPairedDevices?.() ?? []));
        setDevices(await (platform.listPairedDevices?.() ?? []));
      })().catch((error) => logger.warn("failed to refresh discovered paired devices", error));
    });
  }, []);

  const handleGenerateCode = useCallback(async () => {
    const result = await platform?.createPairedDevicePairingCode?.();
    if (!result || !result.success) {
      toast(
        intl.formatMessage({ id: "pairedDevices.code.failed" }, { error: result?.error ?? "" }),
        { variant: "warning" },
      );
      return;
    }
    setOwnCode({
      code: result.code,
      expiresAt: result.expiresAt,
      relayCode: result.relayCode,
      relayExpiresAt: result.relayExpiresAt,
    });
  }, [platform, intl]);

  const handleCopyCode = useCallback(async () => {
    if (!ownCode) return;
    try {
      await navigator.clipboard.writeText(ownCode.code);
      toast(intl.formatMessage({ id: "pairedDevices.code.copied" }), { variant: "success" });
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
      } finally {
        setPairingDeviceId(null);
      }
    },
    [platform, intl, reload],
  );

  const handleSaveRelayUrl = useCallback(async () => {
    setSavingRelayUrl(true);
    try {
      const result = await platform?.setPairedDeviceRelayUrl?.({ url: relayUrlInput.trim() });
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
    } finally {
      setSavingRelayUrl(false);
    }
  }, [platform, relayUrlInput, intl, reload]);

  const handleAdd = useCallback(async () => {
    const code = codeInput.trim();
    if (!code) {
      toast(intl.formatMessage({ id: "pairedDevices.add.invalid" }), { variant: "warning" });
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
    } finally {
      setAdding(false);
    }
  }, [codeInput, platform, intl, reload]);

  /** 连接 = 走与 SSH/Server 设备完全相同的远程连接链路；成功后设备出现在项目侧栏。 */
  const handleConnect = useCallback(
    async (device: PairedDeviceRecord) => {
      const remoteProjectService = services.remoteProjectService;
      if (!remoteProjectService) {
        toast(intl.formatMessage({ id: "pairedDevices.selfUnavailable" }), { variant: "warning" });
        return;
      }
      const target = pairedDeviceTarget(device);
      if (!target) {
        toast(intl.formatMessage({ id: "pairedDevices.noEndpoint" }), { variant: "warning" });
        return;
      }
      setBusyDeviceId(device.deviceId);
      try {
        await remoteProjectService.saveHost({ id: pairedDeviceHostId(device), target });
        await remoteProjectService.connectHost(pairedDeviceHostId(device));
        toast(
          intl.formatMessage({ id: "pairedDevices.connect.success" }, { name: device.displayName }),
          { variant: "success" },
        );
      } catch (error) {
        toast(
          intl.formatMessage(
            { id: "pairedDevices.connect.failed" },
            { error: error instanceof Error ? error.message : String(error) },
          ),
          { variant: "warning" },
        );
      } finally {
        setBusyDeviceId(null);
      }
    },
    [services.remoteProjectService, intl],
  );

  const handleRename = useCallback(async () => {
    if (!renaming) return;
    const result = await platform?.renamePairedDevice?.({
      deviceId: renaming.deviceId,
      displayName: renaming.value,
    });
    if (!result?.success) {
      toast(
        intl.formatMessage({ id: "pairedDevices.rename.failed" }, { error: result?.error ?? "" }),
        { variant: "warning" },
      );
      return;
    }
    setRenaming(null);
    await reload();
  }, [renaming, platform, intl, reload]);

  /** 移除 = 撤销配对：先尽力通知对端删除本机记录，再删除本机记录与项目目录里的主机行。 */
  const handleRemove = useCallback(
    async (device: PairedDeviceRecord) => {
      try {
        await services.remoteProjectService?.removeHost(pairedDeviceHostId(device));
      } catch {
        // 设备可能从未加入项目目录；继续撤销配对关系。
      }
      await platform?.removePairedDevice?.({ deviceId: device.deviceId });
      await reload();
    },
    [services.remoteProjectService, platform, reload],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "pairedDevices.title" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "pairedDevices.description" })}
          </DialogDescription>
        </DialogHeader>

        <section className="space-y-1">
          <h3 className="text-ui-sm font-medium">
            {intl.formatMessage({ id: "pairedDevices.self" })}
          </h3>
          {self ? (
            <p className="text-ui-xs text-muted-foreground break-all">
              {self.displayName} · {self.deviceId}
              <br />
              {self.inboundPort
                ? intl.formatMessage({ id: "pairedDevices.selfPort" }, { port: self.inboundPort })
                : intl.formatMessage({ id: "pairedDevices.selfPortOff" })}
            </p>
          ) : (
            <p className="text-ui-xs text-muted-foreground">
              {intl.formatMessage({ id: "pairedDevices.selfUnavailable" })}
            </p>
          )}
        </section>

        <section className="space-y-2">
          <h3 className="text-ui-sm font-medium">
            {intl.formatMessage({ id: "pairedDevices.code.title" })}
          </h3>
          <p className="text-ui-xs text-muted-foreground">
            {intl.formatMessage({ id: "pairedDevices.code.hint" })}
          </p>
          {ownCode ? (
            <div className="space-y-2">
              <textarea
                readOnly
                value={ownCode.code}
                aria-label={intl.formatMessage({ id: "pairedDevices.code.title" })}
                className="w-full resize-none break-all rounded-md border border-border bg-background p-2 font-mono text-ui-xs"
                rows={4}
                onFocus={(event) => event.currentTarget.select()}
              />
              {ownCode.relayCode ? (
                <div className="space-y-1">
                  <p className="text-ui-xs font-medium">
                    {intl.formatMessage({ id: "pairedDevices.code.relayTitle" })}
                  </p>
                  <p className="text-ui-xs text-muted-foreground">
                    {intl.formatMessage({ id: "pairedDevices.code.relayHint" })}
                  </p>
                  <p className="font-mono text-ui-sm tracking-widest">{ownCode.relayCode}</p>
                </div>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleCopyCode()}
              >
                <Copy className="size-4" />
                {intl.formatMessage({ id: "pairedDevices.code.copy" })}
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void handleGenerateCode()}
            >
              {intl.formatMessage({ id: "pairedDevices.code.generate" })}
            </Button>
          )}
        </section>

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
              aria-label={intl.formatMessage({ id: "pairedDevices.relay.title" })}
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
                const paired = devices.some((item) => item.deviceId === device.deviceId);
                return (
                  <li
                    key={device.deviceId}
                    className="flex items-center gap-2 rounded-md border border-border p-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-ui-sm font-medium">{device.displayName}</p>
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
                        ? intl.formatMessage({ id: "pairedDevices.discovered.paired" })
                        : intl.formatMessage({ id: "pairedDevices.discovered.pair" })}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="space-y-2">
          <h3 className="text-ui-sm font-medium">
            {intl.formatMessage({ id: "pairedDevices.add.title" })}
          </h3>
          <div className="flex items-start gap-2">
            <textarea
              value={codeInput}
              onChange={(event) => setCodeInput(event.target.value)}
              placeholder={intl.formatMessage({ id: "pairedDevices.add.codePlaceholder" })}
              aria-label={intl.formatMessage({ id: "pairedDevices.add.title" })}
              rows={3}
              className="flex-1 resize-none break-all rounded-md border border-border bg-background p-2 font-mono text-ui-xs"
            />
            <Button type="button" size="sm" onClick={handleAdd} disabled={adding}>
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
            <p className="text-ui-xs text-muted-foreground">
              {intl.formatMessage({ id: "pairedDevices.empty" })}
            </p>
          ) : (
            <ul className="space-y-2">
              {devices.map((device) => (
                <li key={device.deviceId} className="rounded-md border border-border p-2">
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-ui-sm font-medium">{device.displayName}</p>
                      <p className="truncate text-ui-xs text-muted-foreground">
                        {device.lanEndpoint
                          ? `${device.lanEndpoint.host}:${device.lanEndpoint.port}`
                          : intl.formatMessage({ id: "pairedDevices.viaRelay" })}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busyDeviceId === device.deviceId}
                      onClick={() => void handleConnect(device)}
                    >
                      {intl.formatMessage({ id: "pairedDevices.connect" })}
                    </Button>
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
                    <div className="mt-2 flex items-center gap-2">
                      <Input
                        value={renaming.value}
                        onChange={(event) =>
                          setRenaming({ deviceId: device.deviceId, value: event.target.value })
                        }
                        aria-label={intl.formatMessage({ id: "pairedDevices.rename" })}
                        className="flex-1"
                        onKeyDown={(event) => {
                          if (event.key === "Enter") void handleRename();
                        }}
                      />
                      <Button type="button" size="sm" onClick={() => void handleRename()}>
                        {intl.formatMessage({ id: "pairedDevices.rename.save" })}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setRenaming(null)}
                      >
                        {intl.formatMessage({ id: "pairedDevices.rename.cancel" })}
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="mt-1 px-2 text-ui-xs"
                      onClick={() =>
                        setRenaming({ deviceId: device.deviceId, value: device.displayName })
                      }
                    >
                      {intl.formatMessage({ id: "pairedDevices.rename" })}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </DialogContent>
    </Dialog>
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
  const resolve = async (accept: boolean) => {
    await platform?.resolvePairedDevicePairing?.({ pairRequestId: request.pairRequestId, accept });
    onDone();
  };
  return (
    <AlertDialog open onOpenChange={(next) => (!next ? void resolve(false) : undefined)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {intl.formatMessage({ id: "pairedDevices.incoming.title" })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {intl.formatMessage(
              { id: "pairedDevices.incoming.description" },
              { name: request.requester.displayName, id: request.requester.deviceId },
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => void resolve(false)}>
            {intl.formatMessage({ id: "pairedDevices.incoming.reject" })}
          </AlertDialogCancel>
          <AlertDialogAction onClick={() => void resolve(true)}>
            {intl.formatMessage({ id: "pairedDevices.incoming.accept" })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** 侧栏入口：只在桌面端且平台提供配对设备能力时渲染。 */
export function PairedDevicesTrigger() {
  const { intl } = useZCodeIntl();
  const platform = useOptionalPlatform();
  const [open, setOpen] = useState(false);
  const [incoming, setIncoming] = useState<PairingRequest | null>(null);

  useEffect(() => {
    if (!platform?.onPairedDevicePairingRequested) return;
    return platform.onPairedDevicePairingRequested((request) => setIncoming(request));
  }, [platform]);

  if (!platform?.listPairedDevices) return null;
  const title = intl.formatMessage({ id: "pairedDevices.trigger" });
  return (
    <>
      <ControlHintTooltip title={title}>
        <Button
          type="button"
          variant="ghost"
          size="icon-lg"
          aria-label={title}
          data-testid="paired-devices-trigger"
          onClick={() => setOpen(true)}
        >
          <MonitorSmartphone className="size-4" />
        </Button>
      </ControlHintTooltip>
      <PairedDevicesDialog open={open} onOpenChange={setOpen} />
      {incoming ? (
        <IncomingPairingRequest request={incoming} onDone={() => setIncoming(null)} />
      ) : null}
    </>
  );
}
