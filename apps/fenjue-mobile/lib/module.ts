import type { MobileAppEntrypoint } from "./contract.js";

export const fenjueMobileAppModule = {
  id: "fenjue-mobile-app",
  requires: [],
  provides: ["fenjue-mobile-app"],
  publicEntrypoints: ["main.dart", "update/protocol.dart"] satisfies MobileAppEntrypoint[],
} as const;
