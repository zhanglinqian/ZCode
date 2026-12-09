// Fen Jue 更新包验签的「签名地址解析」规则，三端一致。纯函数、无 Electron 依赖，便于单测。
//
// 规格见 docs/desktop/fen-jue-product-identity.md「验签规则（2026-12-09 起）」：
// 1. 签名地址由清单条目显式声明（fenjueSigUrl），不再由客户端按扩展名或清单顺序推导；
// 2. 解析不出签名地址时必须由调用方按验签失败处理，不得跳过验签（fail-closed）。
//
// 修复依据（两次同类事故）：
// - 2026-11-28 win32：只认 .zip 扩展名，Windows 下载后整段验签被静默跳过；
// - 2026-12-08/09 linux：按扩展名列表顺序取清单第一个匹配项，清单里 AppImage 排在 deb 前，
//   拿 AppImage 的 .sig 验 deb 字节必然失败；线上 4.0.31 因此永远升不上去。

export type ManifestFileEntryLike = {
  url?: unknown;
  fenjueSigUrl?: unknown;
};

type DownloadedEntrySource =
  | {
      fileInfo?: { info?: unknown } | null;
    }
  | null
  | undefined;

function isHttpUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//.test(value.trim());
}

/**
 * 取「实际下载到的那条清单条目」。
 *
 * electron-updater 在下载完成时把命中的清单条目留在 downloadedUpdateHelper.fileInfo.info，
 * 这是唯一能证明「哪个包被下载了」的来源；清单 files 数组本身不含这层信息。
 * 取不到时返回 null，由调用方拒绝进入安装。
 */
export function pickDownloadedManifestEntry(
  downloadedUpdateHelper: DownloadedEntrySource,
): ManifestFileEntryLike | null {
  const entry: unknown = downloadedUpdateHelper?.fileInfo?.info;
  if (typeof entry !== "object" || entry === null) return null;
  const { url } = entry as ManifestFileEntryLike;
  return isHttpUrl(url) ? (entry as ManifestFileEntryLike) : null;
}

/**
 * URL 显式百分号编码：清单文件名含空格，Node fetch 与 Electron 网络栈对未编码 URL 的处理不同。
 * encodeURI 不幂等（`%20` 会再变成 `%2520`），所以已含百分号转义的地址原样返回。
 */
function encodeUpdateUrl(url: string): string {
  const trimmed = url.trim();
  return /%[0-9A-Fa-f]{2}/.test(trimmed) ? trimmed : encodeURI(trimmed);
}

/**
 * 解析一条清单条目对应的签名地址。
 *
 * 优先级：条目上显式声明的 `fenjueSigUrl` → 兼容未带该字段的清单，取 `url + ".sig"`。
 */
export function resolveDownloadedSignatureUrl(entry: ManifestFileEntryLike | null): string | null {
  if (!entry) return null;
  if (isHttpUrl(entry.fenjueSigUrl)) return encodeUpdateUrl(entry.fenjueSigUrl);
  if (isHttpUrl(entry.url)) return encodeUpdateUrl(`${entry.url.replace(/\/+$/, "")}.sig`);
  return null;
}

/**
 * 模拟 ≤4.0.36 客户端的取法：按平台扩展名列表在清单里取第一个后缀匹配的条目。
 * 只用于发布门禁的兼容性报告与回归测试，新客户端不得用它决定验签对象。
 */
export function resolveLegacyClientPackageUrl(
  files: Array<ManifestFileEntryLike | null> | null | undefined,
  platform: NodeJS.Platform,
): string | null {
  const extensions =
    platform === "win32"
      ? [".exe"]
      : platform === "linux"
        ? [".deb", ".appimage", ".rpm", ".pkg.tar.zst"]
        : [".zip"];
  for (const file of files ?? []) {
    const url = file?.url;
    if (isHttpUrl(url) && extensions.some((extension) => url.toLowerCase().endsWith(extension))) {
      return url;
    }
  }
  return null;
}
