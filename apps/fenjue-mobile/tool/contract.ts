/** 本模块只提供仓库开发命令，不提供App运行时服务。 */
export type MobileToolCommand =
  | "node apps/fenjue-mobile/tool/bundle_web.mjs"
  | "node apps/fenjue-mobile/tool/verify_pairing_qr.mjs"
  | "node apps/fenjue-mobile/tool/verify_android_scan.mjs"
  | "node apps/fenjue-mobile/tool/verify_android_restart.mjs"
  | "pnpm exec tsx apps/fenjue-mobile/tool/verify_node_interop.mts"
  | "pnpm exec tsx apps/fenjue-mobile/tool/verify_node_interop.mts --mobile"
  | "pnpm exec tsx apps/fenjue-mobile/tool/run_android_e2e.mts"
  | "pnpm exec tsx apps/fenjue-mobile/tool/mobile_provider_fixture.mts";
