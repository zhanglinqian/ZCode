/**
 * fenjue-mobile-tools 模块清单（architecture-governance managed 模块）。
 * 层：adapters。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const fenjueMobileToolsModule = {
  id: "fenjue-mobile-tools",
  requires: ["desktop"],
  provides: ["fenjue-mobile-tools"],
  publicEntrypoints: ["contract.ts"],
} as const;
