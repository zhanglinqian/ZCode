import { useTabStore } from "@/store/TabStoreProvider.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useCallback, useEffect } from "react";
import {
  ChevronsUpDownIcon,
  MonitorSmartphone,
  Settings2,
  LoaderCircleIcon,
  CircleHelpIcon,
  CircleCheckIcon,
} from "lucide-react";
import {
  TID_PAIRED_DEVICES_OPEN,
  TID_PAIRED_DEVICE_SWITCHER_ITEM,
} from "@zcode/shared/test-ids";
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
import { PairedDeviceTransportIcon } from "./PairedDeviceTransportIcon.js";
import { SidebarNativeTooltip } from "@/ControlHintTooltip.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  usePairedDeviceSwitcherStore,
  onlineTransportsByHost,
  PAIRED_DEVICE_STATUS_DOT_CLASS,
  type PairedDeviceConnectionStatus,
  type SelectedDeviceId,
} from "@/store/pairedDeviceSwitcherStore.js";
import {
  pairedDeviceHostId,
  pairedDeviceTarget,
} from "@/paired-devices/index.js";
import { logger } from "@/logger.js";
import {
  parsePairedDeviceServerTarget,
  type PairedDeviceTransport,
} from "@zcode/shared/paired-devices";
import {
  useProjectDeviceTaskCounts,
  type DeviceTaskCounts,
} from "@/project-sidebar/device-task-counts.js";

function DeviceTaskBadges({ counts }: { counts?: DeviceTaskCounts }) {
  const { intl } = useZCodeIntl();
  if (!counts) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5 text-ui-xs tabular-nums"
      data-device-task-counts="true"
    >
      {(
        [
          ["running", LoaderCircleIcon, "text-success"],
          ["attention", CircleHelpIcon, "text-warning-surface-foreground"],
          ["completed", CircleCheckIcon, "text-sky-500 dark:text-sky-400"],
        ] as const
      ).map(([kind, Icon, color]) => {
        const count = counts[kind];
        if (!count) return null;
        const label = intl.formatMessage({ id: `pairedDevices.switcher.tasks.${kind}` }, { count });
        return (
          <span
            key={kind}
            role="img"
            aria-label={label}
            title={label}
            data-device-task-status={kind}
            className={`inline-flex items-center gap-0.5 ${color}`}
          >
            <Icon aria-hidden="true" className="size-3" />
            {count}
          </span>
        );
      })}
    </span>
  );
}

/** 「本机」在 radio group 里的值；设备项用 deviceId，不会与它冲突。 */
export const LOCAL_DEVICE_VALUE = "__local__";

export function toSelectedDeviceId(value: string): SelectedDeviceId {
  return value === LOCAL_DEVICE_VALUE ? null : value;
}

/** 渲染层所在设备的平台（darwin / win32 / linux），只用于「本机」的平台图标。 */
function resolveLocalPlatform(): "darwin" | "win32" | "linux" {
  if (typeof navigator === "undefined") return "darwin";
  if (/windows/i.test(navigator.userAgent)) return "win32";
  if (
    /linux/i.test(navigator.userAgent) &&
    !/android/i.test(navigator.userAgent)
  )
    return "linux";
  return "darwin";
}
const localPlatform = resolveLocalPlatform();

/**
 * 侧栏顶部的设备切换器（docs/paired-devices §3.6）：选哪台设备，下方的项目/任务列表就只
 * 显示那台的。当前所选设备是控制端 UI 的本地导航状态（store，不持久化，启动回本机）。
 * 未配对时也能从设备菜单进入设置页，完成首次配对。
 */
export function PairedDeviceSwitcher() {
  const { intl } = useZCodeIntl();
  const platform = useOptionalPlatform();
  const services = useBaseWorkspaceServices();
  const supported = Boolean(platform?.listPairedDevices);
  const selectedDeviceId = usePairedDeviceSwitcherStore(
    (state) => state.selectedDeviceId,
  );
  const selectDevice = usePairedDeviceSwitcherStore(
    (state) => state.selectDevice,
  );
  const devices = usePairedDeviceSwitcherStore((state) => state.devices);
  const setStoreDevices = usePairedDeviceSwitcherStore(
    (state) => state.setDevices,
  );
  const statusByDevice = usePairedDeviceSwitcherStore(
    (state) => state.connectionStatus,
  );
  const transportByDevice = usePairedDeviceSwitcherStore(
    (state) => state.transportByDevice,
  );
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  const taskCountsByHost = useProjectDeviceTaskCounts();

  const reload = useCallback(
    async (isCurrent: () => boolean, onConnectionSettled: () => void) => {
      // list 为 null = 平台不支持或读取失败：跳过清理与补登记，绝不能把「读不到配对列表」
      // 当成「没有配对设备」去删目录条目。
      const list = platform?.listPairedDevices
        ? await platform.listPairedDevices()
        : null;
      if (!isCurrent()) return;
      if (!list) {
        setStoreDevices([], {});
        return;
      }
      // 自指防护（docs/paired-devices §7.3）：目录里不应出现指向本机的条目；即使出现，
      // 也不能为它 saveHost / 维持连接（连接侧另有 selfTarget 永久错误兜底）。
      const selfDeviceId = await platform
        ?.getPairedDeviceSelf?.()
        .catch(() => undefined);
      const hostDevices = list.filter(
        (device) => device.clientRole !== "controller",
      );
      const knownDevices = new Set(
        hostDevices
          .filter((device) => device.deviceId !== selfDeviceId?.deviceId)
          .map((d) => d.deviceId),
      );
      const remoteProjectService = (services.windowProjectDirectory ?? services)
        .remoteProjectService;
      const directory = await remoteProjectService
        ?.readDirectory()
        .catch(() => undefined);
      if (!directory || !remoteProjectService || !isCurrent()) return;
      // 残留清理（docs/paired-devices §7.3）：撤销配对只删凭据记录与连接，不删远程目录条目；
      // 对端 pair-sync 全量重声明也不触碰本地目录。目录里「配对主机但设备已不在配对列表」的
      // 条目在此移除，否则每次启动都会对它建连一次（Host 侧按永久错误拒绝，但条目仍会以
      // 「正在连接/离线」的形态留在目录与 UI 里）。主机下仍有项目行时 removeHost 会抛
      // remote-project.authoritative-host——保留条目不阻塞其余清理。
      for (const host of directory.hosts) {
        const target = host.target;
        if (!target || target.kind !== "server") continue;
        const paired = parsePairedDeviceServerTarget(target);
        if (!paired) continue;
        if (knownDevices.has(paired.deviceId)) continue;
        await remoteProjectService
          .removeHost(host.id)
          .catch((error: unknown) => {
            logger.warn("[paired-device-switcher] 清理残留配对主机失败", {
              hostId: host.id,
              deviceId: paired.deviceId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }
      // 自动保活（docs/paired-devices §7.3）：配对设备必须进 remote-projects 目录，Host 启动时的
      // runStartupReconnectBatch 才会为它建连、断线后才会重连。以前要用户点「连接」才 saveHost；
      // 现在这里补登记——saveHost 幂等（同 id 覆盖 target、保留 membershipId），只对目录里还没有
      // 或地址变了的设备写，避免每次刷新都触发一次目录变更广播。
      const known = new Map(directory.hosts.map((host) => [host.id, host]));
      for (const device of hostDevices) {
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
        await remoteProjectService.saveHost({ id: hostId, target });
        // 根因：启动重连早于 Renderer 补登记时，新设备只落目录、从未请求连接；不能等重启再保活。
        // 这里只请求既有注册表 admission，不持有物理连接或另起重试，也不等待离线对端上线。
        void remoteProjectService
          .connectHost(hostId)
          .catch((error: unknown) =>
            logger.warn("[paired-device-switcher] 配对设备连接失败", {
              hostId,
              error,
            }),
          )
          .finally(onConnectionSettled);
      }
      const refreshed = await remoteProjectService
        .readDirectory()
        .catch(() => directory);
      const next: Record<string, PairedDeviceConnectionStatus> = {};
      const transports: Record<string, PairedDeviceTransport> = {};
      // 承载只随在线连接显示：离线/连接中的设备不留下上一次的传输方式。
      const online = onlineTransportsByHost(refreshed.hosts);
      for (const device of hostDevices) {
        const host = refreshed.hosts.find(
          (item) => item.id === pairedDeviceHostId(device),
        );
        next[device.deviceId] = host?.connectionStatus ?? "offline";
        const transport = online[pairedDeviceHostId(device)];
        if (transport) transports[device.deviceId] = transport;
      }
      if (isCurrent()) setStoreDevices(hostDevices, next, transports);
    },
    [platform, services, setStoreDevices],
  );

  const directoryVersion = usePairedDeviceSwitcherStore(
    (state) => state.directoryVersion,
  );
  useEffect(() => {
    if (!supported) return;
    let disposed = false;
    let dirty = false;
    let refreshing = false;
    const refresh = () => {
      if (disposed) return;
      dirty = true;
      if (refreshing) return;
      refreshing = true;
      void (async () => {
        try {
          // 连接状态在读取期间变化时再读一次；并行读取的迟到结果不能覆盖更新的 online 状态。
          while (dirty && !disposed) {
            dirty = false;
            try {
              await reload(() => !disposed, refresh);
            } catch (error) {
              if (!disposed)
                logger.warn(
                  "[paired-device-switcher] 刷新配对设备状态失败",
                  error,
                );
            }
          }
        } finally {
          refreshing = false;
        }
      })();
    };
    const subscription = services.broadcastService.onMessage((event) => {
      if (event.channel === "state:projects") refresh();
    });
    refresh();
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [supported, reload, services.broadcastService, directoryVersion]);

  // 所选设备被撤销/消失时回到本机，避免停在一个不存在的设备上看到空列表。
  useEffect(() => {
    if (
      selectedDeviceId &&
      !devices.some((device) => device.deviceId === selectedDeviceId)
    )
      selectDevice(null);
  }, [devices, selectedDeviceId, selectDevice]);

  if (!supported) return null;

  const selected = devices.find(
    (device) => device.deviceId === selectedDeviceId,
  );
  const selectedLabel = selected
    ? selected.displayName
    : intl.formatMessage({ id: "pairedDevices.switcher.local" });
  // 「本机」的平台图标：按渲染层环境推断（与 WorkspaceEditorButtonGroup 同一写法）。
  // 未知环境回落到 darwin（DevicePlatformIcon 对未知值也只画通用图标）。
  const selectedPlatform = selected?.platform ?? localPlatform;
  const switchLabel = intl.formatMessage({
    id: "pairedDevices.switcher.label",
  });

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
      <span className="min-w-0 flex-1 truncate text-left font-medium">
        {selectedLabel}
      </span>
      <DeviceTaskBadges
        counts={
          !selectedDeviceId || statusByDevice[selectedDeviceId] === "online"
            ? taskCountsByHost.get(
                selectedDeviceId ? pairedDeviceHostId({ deviceId: selectedDeviceId }) : "local",
              )
            : undefined
        }
      />
      {devices.length > 0 ? (
        <ChevronsUpDownIcon className="size-4 shrink-0 text-foreground-subtle" />
      ) : null}
    </Button>
  );

  return (
    <>
      <SidebarNativeTooltip>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <DropdownMenuRadioGroup
              value={selectedDeviceId ?? LOCAL_DEVICE_VALUE}
              onValueChange={(value) => selectDevice(toSelectedDeviceId(value))}
            >
              <DropdownMenuRadioItem value={LOCAL_DEVICE_VALUE}>
                <MonitorSmartphone className="size-4" />
                <span className="min-w-0 flex-1 truncate">
                  {intl.formatMessage({ id: "pairedDevices.switcher.local" })}
                </span>
                <DeviceTaskBadges counts={taskCountsByHost.get("local")} />
              </DropdownMenuRadioItem>
              {devices.map((device) => {
                const status: PairedDeviceConnectionStatus =
                  statusByDevice[device.deviceId] ?? "offline";
                const transport = transportByDevice[device.deviceId];
                return (
                  <DropdownMenuRadioItem
                    key={device.deviceId}
                    value={device.deviceId}
                    data-testid={TID_PAIRED_DEVICE_SWITCHER_ITEM}
                    data-connection-status={status}
                    data-transport={transport}
                  >
                    <DevicePlatformIcon
                      platform={device.platform}
                      className="size-4"
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {device.displayName}
                    </span>
                    <DeviceTaskBadges
                      counts={
                        status === "online"
                          ? taskCountsByHost.get(pairedDeviceHostId(device))
                          : undefined
                      }
                    />
                    {transport ? (
                      <PairedDeviceTransportIcon
                        transport={transport}
                        label={intl.formatMessage({
                          id: `pairedDevices.transport.${transport}`,
                        })}
                      />
                    ) : null}
                    <span
                      aria-hidden="true"
                      className={`size-2 shrink-0 rounded-full ${PAIRED_DEVICE_STATUS_DOT_CLASS[status]}`}
                    />
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              data-testid="paired-devices-manage"
              onSelect={() => {
                setPendingSettingsSectionIntent("remoteDevices");
                openSettingsTab();
              }}
            >
              <Settings2 className="size-4" />
              {intl.formatMessage({ id: "pairedDevices.switcher.manage" })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarNativeTooltip>
    </>
  );
}

/** 供侧栏判断：当前是否选中的是本机（本机才显示自动化/插件市场）。 */
export function useIsLocalDeviceSelected(): boolean {
  return usePairedDeviceSwitcherStore(
    (state) => state.selectedDeviceId === null,
  );
}

/** 供「新建任务」决定落点：选中的是对端时返回其 hostId，否则 undefined。 */
export function useSelectedDeviceHostId(): string | undefined {
  const selectedDeviceId = usePairedDeviceSwitcherStore(
    (state) => state.selectedDeviceId,
  );
  return selectedDeviceId
    ? pairedDeviceHostId({ deviceId: selectedDeviceId })
    : undefined;
}
