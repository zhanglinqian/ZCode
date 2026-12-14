import type { ZCodeProductFlavor } from "../env.js";
import { ZCODE_PRODUCT_FLAVOR } from "../env.js";

/**
 * 产品标识（productId）是远端 Source Server 与桌面端之间「同一产品」的判据。
 *
 * Bug 原因：兼容清单只比较 productVersion / minCompatibleVersion，不区分产品。焚诀（二开版）
 * 合入官方 4.2.0 源码后版本号与官方处于同一代际，版本门禁会把「官方远端」判为「兼容」，
 * 两套桌面端因此探测、安装、启动同一个 `~/.zcode/server`，共享安装身份、会话库、凭据与
 * 服务单元。版本门禁解决「代际」问题，产品门禁解决「归属」问题，两者不能互相替代。
 *
 * `production` 与 `preview` 都归 `zcode`：预览版与正式版是同一产品的两个通道，不应被互连拒绝。
 */
export const SOURCE_SERVER_PRODUCT_IDS = ["zcode", "fenjue"] as const;

export type SourceServerProductId = (typeof SOURCE_SERVER_PRODUCT_IDS)[number];

/** 旧端（不带 productId 字段）一律按官方产品处理；焚诀端对缺失字段 fail-closed，见 evaluateSourceServerCompatibility。 */
export const LEGACY_SOURCE_SERVER_PRODUCT_ID: SourceServerProductId = "zcode";

export function productIdOf(flavor: ZCodeProductFlavor): SourceServerProductId {
  return flavor === "fenjue" ? "fenjue" : "zcode";
}

export const ZCODE_PRODUCT_ID: SourceServerProductId = productIdOf(ZCODE_PRODUCT_FLAVOR);

export function isSourceServerProductId(value: unknown): value is SourceServerProductId {
  return typeof value === "string" && SOURCE_SERVER_PRODUCT_IDS.some((id) => id === value);
}
