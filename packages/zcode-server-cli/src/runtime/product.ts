import { resolveDefaultDataBaseDir } from "@zcode/shared/node";
import {
  serverInstallOwnershipProduct,
  serverServiceUnitPrefix,
  ZCODE_PRODUCT_ID,
  type SourceServerProductId,
} from "@zcode/shared";

/**
 * Server CLI 的产品身份。
 *
 * 构建期由 tsup 注入 `__ZCODE_PRODUCT_FLAVOR__`（见 tsup.config.ts）；未注入时 `@zcode/shared`
 * 回落为 preview，与官方构建同产品。焚诀构建必须注入 fenjue，否则桌面端传对了 `--server-root`，
 * 用户在远端终端手敲 `bin/fenjue serve` 仍会落到官方根。
 */
export const SERVER_PRODUCT_ID: SourceServerProductId = ZCODE_PRODUCT_ID;

/** `install.json.product`：ownership 校验据此拒绝跨产品 update/uninstall。 */
export const SERVER_OWNERSHIP_PRODUCT = serverInstallOwnershipProduct(SERVER_PRODUCT_ID);

/** OS 服务单元前缀：官方 `com.zhipu.zcode.server`，焚诀 `dev.fenjue.server`。 */
export const SERVER_SERVICE_UNIT_PREFIX = serverServiceUnitPrefix(SERVER_PRODUCT_ID);

/** 稳定启动器文件名（含 Windows 扩展）。 */
export function launcherFileName(platform: NodeJS.Platform = process.platform): string {
  const base = SERVER_PRODUCT_ID === "fenjue" ? "fenjue" : "zcode";
  return platform === "win32" ? `${base}.cmd` : base;
}

/** 未显式配置 `ZCODE_DATA_BASE_DIR` 时的默认远端 server root。 */
export function defaultServerDataRoot(home: string): string {
  return `${resolveDefaultDataBaseDir(home)}/.zcode/server`;
}
