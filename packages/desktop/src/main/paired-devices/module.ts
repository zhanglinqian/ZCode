/**
 * desktop-paired-devices 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const desktopPairedDevicesModule = {
  id: "desktop-paired-devices",
  requires: [
    "client",
    "desktop",
    "paired-devices",
    "paired-device-p2p",
    "release-upload",
    "services",
    "shared",
    "web-remote-relay",
  ],
  provides: ["desktop-paired-devices"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
