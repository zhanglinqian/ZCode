import type { MobileToolCommand } from "./contract.js";
/** 从仓库根目录执行；探针仅使用临时测试密钥。 */
export const mobileToolExamples: readonly MobileToolCommand[] = [
  "node apps/fenjue-mobile/tool/bundle_web.mjs",
  "pnpm exec tsx apps/fenjue-mobile/tool/verify_node_interop.mts --mobile",
];
