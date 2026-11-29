import { useCallback, useEffect } from "react";
import { ChevronsUpDownIcon, MonitorSmartphone, Settings2 } from "lucide-react";
import { TID_PAIRED_DEVICES_OPEN, TID_PAIRED_DEVICE_SWITCHER_ITEM } from "@zcode/shared/test-ids";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { DevicePlatformIcon } from "@/components/mobile-ui/DevicePlatformIcon.js";
import { SidebarNativeTooltip } from "@/ControlHintTooltip.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  usePairedDeviceSwitcherStore,
  PAIRED_DEVICE_STATUS_DOT_CLASS,
  type PairedDeviceConnectionStatus,
  type SelectedDeviceId,
} from "@/store/pairedDeviceSwitcherStore.js";
import { pairedDeviceHostId, pairedDeviceTarget } from "@/paired-devices/index.js";

/** 「本机」在 radio group 里的值；设备项用 deviceId，不会与它冲突。 */
export const LOCAL_DEVICE_VALUE = "__local__";

export function toSelectedDeviceId(value: string): SelectedDeviceId {
  return value === LOCAL_DEVICE_VALUE ? null : value;
}

/** 渲染层所在设备的平台（darwin / win32 / linux），只用于「本机」的平台图标。 */
function resolveLocalPlatform(): "darwin" | "win32" | "linux" {
  if (typeof navigator === "undefined") return "darwin";
  if (/windows/i.test(navigator.userAgent)) return "win32";
  if (/linux/i.test(navigator.userAgent) && !/android/i.test(navigator.userAgent)) return "linux";
  return "darwin";
}
const localPlatform = resolveLocalPlatform();


/**
 * 侧栏顶部的设备切换器（docs/paired-devices §3.6）：选哪台设备，下方的项目/任务列表就只
 * 显示那台的。当前所选设备是控制端 UI 的本地导航状态（store，不持久化，启动回本机）。
 * 未配对任何设备时只显示「本机」且不可展开。
 */
export function PairedDeviceSwitcher() {
  const { intl } = useZCodeIntl();
  const platform = useOptionalPlatform();
  const services = useServices();
  const supported = Boolean(platform?.listPairedDevices);
  const selectedDeviceId = usePairedDeviceSwitcherStore((state) => state.selectedDeviceId);
  const selectDevice = usePairedDeviceSwitcherStore((state) => state.selectDevice);
  const devices = usePairedDeviceSwitcherStore((state) => state.devices);
  const setStoreDevices = usePairedDeviceSwitcherStore((state) => state.setDevices);
  const statusByDevice = usePairedDeviceSwitcherStore((state) => state.connectionStatus);
  const setManageOpen = usePairedDeviceSwitcherStore((state) => state.setManageDialogOpen);

  const reload = useCallback(async () => {
    const list = (await platform?.listPairedDevices?.()) ?? [];
    const remoteProjectService = (services.windowProjectDirectory ?? services).remoteProjectService;
    const directory = await remoteProjectService?.readDirectory().catch(() => undefined);
    if (!directory || !remoteProjectService) return;
    // 自动保活（docs/paired-devices §7.3）：配对设备必须进 remote-projects 目录，Host 启动时的
    // runStartupReconnectBatch 才会为它建连、断线后才会重连。以前要用户点「连接」才 saveHost；
    // 现在这里补登记——saveHost 幂等（同 id 覆盖 target、保留 membershipId），只对目录里还没有
    // 或地址变了的设备写，避免每次刷新都触发一次目录变更广播。
    const known = new Map(directory.hosts.map((host) => [host.id, host]));
    for (const device of list) {
      const hostId = pairedDeviceHostId(device);
      const target = pairedDeviceTarget(device);
      if (!target) continue;
      const existing = known.get(hostId);
      // 按字段比较而不是 JSON.stringify：不依赖键顺序，也不会被 undefined 字段干扰。
      const saved = existing?.target;
      if (
        saved?.kind === "server" &&
        target.kind === "server" &&
        saved.url === target.url &&
        (saved.serverId ?? null) === (target.serverId ?? null) &&
        (saved.name ?? null) === (target.name ?? null)
      )
        continue;
      await remoteProjectService.saveHost({ id: hostId, target }).catch(() => undefined);
    }
    const refreshed = await remoteProjectService.readDirectory().catch(() => directory);
    const next: Record<string, PairedDeviceConnectionStatus> = {};
    for (const device of list) {
      const host = refreshed.hosts.find((item) => item.id === pairedDeviceHostId(device));
      next[device.deviceId] = host?.connectionStatus ?? "offline";
    }
    setStoreDevices(list, next);
  }, [platform, services, setStoreDevices]);

  const directoryVersion = usePairedDeviceSwitcherStore((state) => state.directoryVersion);
  useEffect(() => {
    if (!supported) return;
    void reload().catch(() => setStoreDevices([], {}));
  }, [supported, reload, setStoreDevices, directoryVersion]);

  // 所选设备被撤销/消失时回到本机，避免停在一个不存在的设备上看到空列表。
  useEffect(() => {
    if (selectedDeviceId && !devices.some((device) => device.deviceId === selectedDeviceId))
      selectDevice(null);
  }, [devices, selectedDeviceId, selectDevice]);

  if (!supported) return null;

  const selected = devices.find((device) => device.deviceId === selectedDeviceId);
  const selectedLabel = selected
    ? selected.displayName
    : intl.formatMessage({ id: "pairedDevices.switcher.local" });
  // 「本机」的平台图标：按渲染层环境推断（与 WorkspaceEditorButtonGroup 同一写法）。
  // 未知环境回落到 darwin（DevicePlatformIcon 对未知值也只画通用图标）。
  const selectedPlatform = selected?.platform ?? localPlatform;
  const switchLabel = intl.formatMessage({ id: "pairedDevices.switcher.label" });

  const trigger = (
    <Button
      type="button"
      variant="ghost"
      size="lg"
      className="w-full justify-start gap-2"
      aria-label={switchLabel}
      data-testid={TID_PAIRED_DEVICES_OPEN}
      data-selected-device-id={selectedDeviceId ?? LOCAL_DEVICE_VALUE}
    >
      <DevicePlatformIcon platform={selectedPlatform} className="size-4" />
      <span className="min-w-0 flex-1 truncate text-left font-medium">{selectedLabel}</span>
      {devices.length > 0 ? (
        <ChevronsUpDownIcon className="size-4 shrink-0 text-foreground-subtle" />
      ) : null}
    </Button>
  );

  return (
    <>
      <SidebarNativeTooltip>
        {devices.length === 0 ? (
          trigger
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-64">
              <DropdownMenuRadioGroup
                value={selectedDeviceId ?? LOCAL_DEVICE_VALUE}
                onValueChange={(value) => selectDevice(toSelectedDeviceId(value))}
              >
                <DropdownMenuRadioItem value={LOCAL_DEVICE_VALUE}>
                  <MonitorSmartphone className="size-4" />
                  {intl.formatMessage({ id: "pairedDevices.switcher.local" })}
                </DropdownMenuRadioItem>
                {devices.map((device) => {
                  const status: PairedDeviceConnectionStatus = statusByDevice[device.deviceId] ?? "offline";
                  return (
                    <DropdownMenuRadioItem
                      key={device.deviceId}
                      value={device.deviceId}
                      data-testid={TID_PAIRED_DEVICE_SWITCHER_ITEM}
                      data-connection-status={status}
                    >
                      <DevicePlatformIcon platform={device.platform} className="size-4" />
                      <span className="min-w-0 flex-1 truncate">{device.displayName}</span>
                      <span
                        aria-hidden="true"
                        className={`size-2 shrink-0 rounded-full ${PAIRED_DEVICE_STATUS_DOT_CLASS[status]}`}
                      />
                    </DropdownMenuRadioItem>
                  );
                })}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setManageOpen(true)}>
                <Settings2 className="size-4" />
                {intl.formatMessage({ id: "pairedDevices.switcher.manage" })}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </SidebarNativeTooltip>
    </>
  );
}

/** 供侧栏判断：当前是否选中的是本机（本机才显示自动化/插件市场）。 */
export function useIsLocalDeviceSelected(): boolean {
  return usePairedDeviceSwitcherStore((state) => state.selectedDeviceId === null);
}

/** 供「新建任务」决定落点：选中的是对端时返回其 hostId，否则 undefined。 */
export function useSelectedDeviceHostId(): string | undefined {
  const selectedDeviceId = usePairedDeviceSwitcherStore((state) => state.selectedDeviceId);
  return selectedDeviceId ? pairedDeviceHostId({ deviceId: selectedDeviceId }) : undefined;
}
