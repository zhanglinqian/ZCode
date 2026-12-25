/**
 * paired-device-p2p 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const pairedDeviceP2pModule = {
  id: "paired-device-p2p",
  requires: ["paired-devices"],
  provides: ["paired-device-p2p"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
