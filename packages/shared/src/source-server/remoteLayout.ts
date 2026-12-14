import type { SourceServerProductId } from "./product.js";
import { ZCODE_PRODUCT_ID } from "./product.js";

/**
 * 远端 Source Server 布局的唯一解析器。
 *
 * Bug 原因：R3 主链（`packages/server/src/source-server/transportAdapter.ts`、
 * `sourceServerProbe.ts`）与 Server CLI 都把远端根写死为 `$HOME/.zcode/server`，探测、安装、
 * `ensureDaemon`、`proxy-stdio`、`exec` 五处各持一份常量，另有两处裸写进命令字符串
 * （上传目标与 bootstrap CLI 名）。两套产品因此落到同一个根：共享 `install.json` 的
 * `installationId`（即 `sourceServerId`）、`current.json`、`server.lock`、`ingress-token`、
 * 服务单元与远端数据根。
 *
 * 这里只产出 **`$HOME` 相对的 POSIX 片段**，由远端 shell 展开为绝对路径（WSL 入口用
 * `--exec` + `bash -lc` 提供登录环境；本机不拼远端绝对路径）。所有使用点必须取同一个
 * 布局实例，否则会出现「探到 A 根、启动 B 根」。
 *
 * 目录结构刻意保持 `<base>/.zcode/server`：Server CLI 的 `inferDataBaseDir` 依赖
 * `basename` 字面量 `.zcode` / `server` 回推数据根（`packages/zcode-server-cli/src/runtime/paths.ts`），
 * 且在 SSH + systemd 路径上它是唯一的数据根来源。
 */
export interface RemoteServerLayout {
  readonly productId: SourceServerProductId;
  /** 远端数据根（`$HOME` 相对，POSIX），Server CLI 由它派生 `.zcode/**`。 */
  readonly dataBaseDir: string;
  /** 远端 server root（`$HOME` 相对，POSIX）。 */
  readonly serverRoot: string;
  /** 稳定启动器（`$HOME` 相对，POSIX）。 */
  readonly bin: string;
  /**
   * 供 backend.readFile / upload 等非 shell 接口使用的 `~` 相对路径：
   * 这些接口不走 shell，`"$HOME/..."` 不会被展开。
   */
  readonly serverRootHomeRelative: string;
}

/** 各产品的数据根目录名（相对 `$HOME`）；官方沿用 `$HOME` 本身。 */
const DATA_BASE_DIR_NAMES: Record<SourceServerProductId, string | null> = {
  zcode: null,
  fenjue: ".fen-jue-home",
};

/** 启动器文件名：远端 root 内 `bin/` 下的入口；焚诀不复用官方 `zcode` 命令名。 */
const LAUNCHER_NAMES: Record<SourceServerProductId, string> = {
  zcode: "zcode",
  fenjue: "fenjue",
};

const HOME_PREFIX = '"$HOME/';

function underHome(...segments: string[]): string {
  return `${HOME_PREFIX}${segments.join("/")}"`;
}

export function resolveRemoteServerLayout(productId: SourceServerProductId): RemoteServerLayout {
  const baseName = DATA_BASE_DIR_NAMES[productId];
  const base = baseName ? `${HOME_PREFIX}${baseName}"` : '"$HOME"';
  const baseHomeRelative = baseName ? `~/${baseName}` : "~";
  const serverRoot = `${base}/.zcode/server`;
  return {
    productId,
    dataBaseDir: base,
    serverRoot,
    bin: `${serverRoot}/bin/${LAUNCHER_NAMES[productId]}`,
    serverRootHomeRelative: `${baseHomeRelative}/.zcode/server`,
  };
}

/**
 * 本端产品的默认远端布局。未传 productId 时按编译期身份解析。
 * 测试或显式指定产品时传入 productId，不读进程环境。
 */
export function resolveDefaultRemoteServerLayout(
  productId: SourceServerProductId = ZCODE_PRODUCT_ID,
): RemoteServerLayout {
  return resolveRemoteServerLayout(productId);
}

/** `install.json.product` 的取值：ownership 校验据此拒绝跨产品 update/uninstall。 */
export function serverInstallOwnershipProduct(
  productId: SourceServerProductId,
): "zcode-server" | "fenjue-server" {
  return productId === "fenjue" ? "fenjue-server" : "zcode-server";
}

/**
 * OS 服务单元前缀。路径 hash 已能防止误删对方单元，但 `~/Library/LaunchAgents` 与
 * `~/.config/systemd/user` 下的文件名需要能分辨归属。
 */
export function serverServiceUnitPrefix(productId: SourceServerProductId): string {
  return productId === "fenjue" ? "dev.fenjue.server" : "com.zhipu.zcode.server";
}
