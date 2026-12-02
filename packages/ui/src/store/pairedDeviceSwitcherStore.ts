import { create } from "zustand";
import type { PairedDeviceRecord } from "@zcode/shared";

/**
 * 侧栏当前所选设备（docs/paired-devices §3.6）。
 *
 * `null` = 本机；否则是已配对设备的 deviceId。选哪台，侧栏的项目/任务列表就只显示那台的。
 * 这是控制端 UI 的本地导航状态：**不持久化**，每次启动回到本机（产品决定）——
 * 避免一打开就停在一台离线设备上看到空列表。
 */
export type SelectedDeviceId = string | null;

export type PairedDeviceConnectionStatus = "online" | "connecting" | "offline";

/** 连接状态点的样式；切换器下拉与配对设置页共用，避免两处各画一种。 */
export const PAIRED_DEVICE_STATUS_DOT_CLASS: Record<
  PairedDeviceConnectionStatus,
  string
> = {
  online: "bg-emerald-500",
  connecting: "bg-amber-500 animate-pulse",
  offline: "bg-muted-foreground/40",
};

interface PairedDeviceSwitcherState {
  selectedDeviceId: SelectedDeviceId;
  selectDevice: (deviceId: SelectedDeviceId) => void;
  /**
   * 配对设备目录与各自的连接状态，由切换器同步写入（单一写入方）。
   * 侧栏的「正在连接 / 连不上」提示只读这里，不自己再拉目录。
   */
  devices: PairedDeviceRecord[];
  connectionStatus: Record<string, PairedDeviceConnectionStatus>;
  setDevices: (
    devices: PairedDeviceRecord[],
    connectionStatus: Record<string, PairedDeviceConnectionStatus>,
  ) => void;
  /**
   * 配对目录版本号：配对设置页在配对/撤销/改名后 bump，切换器据此重读目录并补登记。
   * 设置页操作与全局入站裁决在 Main 持久化完成后显式通知。
   */
  directoryVersion: number;
  bumpDirectoryVersion: () => void;
}

export const usePairedDeviceSwitcherStore = create<PairedDeviceSwitcherState>(
  (set) => ({
    selectedDeviceId: null,
    selectDevice: (selectedDeviceId) => set({ selectedDeviceId }),
    devices: [],
    connectionStatus: {},
    setDevices: (devices, connectionStatus) =>
      set((state) => ({
        devices,
        connectionStatus,
        selectedDeviceId:
          state.selectedDeviceId &&
          devices.some((device) => device.deviceId === state.selectedDeviceId)
            ? state.selectedDeviceId
            : null,
      })),
    directoryVersion: 0,
    bumpDirectoryVersion: () =>
      set((state) => ({ directoryVersion: state.directoryVersion + 1 })),
  }),
);
