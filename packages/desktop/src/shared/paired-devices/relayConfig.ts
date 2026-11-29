import { createCredentialService } from "@zcode/services/node";

const RELAY_URL_CREDENTIAL_KEY = "paired-devices:relay-url:v1";

/** 本产品默认使用的中枢殿中继；经 80 端口 nginx 的 /paired-relay/ 路径转发。 */
export const DEFAULT_PAIRED_DEVICE_RELAY_URL = "ws://47.93.185.158/paired-relay/v1/ws";

/**
 * 允许的中继地址形态：ws:// 或 wss://。没有路径或只有根路径时补上 /v1/ws；
 * 带路径的地址（例如经 nginx 的 /paired-relay/v1/ws）原样保留。非法返回 null。
 */
export function normalizeRelayUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "ws:" && url.protocol !== "wss:") return null;
    if (url.pathname === "" || url.pathname === "/") url.pathname = "/v1/ws";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * 中继地址的唯一读取入口：用户在设置里保存的值优先，其次是指定给打包/调试用的环境变量。
 * 与配对设备目录一样放在系统凭据密文里，避免被旧版本的设置写回冲掉。
 */
export async function getPairedDeviceRelayUrl(): Promise<string | undefined> {
  // 默认地址给本产品自带的公共服务；私有部署可用环境变量或在设置里覆盖。
  const env =
    normalizeRelayUrl(process.env["ZCODE_PAIRED_DEVICE_RELAY_URL"] ?? "") ??
    normalizeRelayUrl(DEFAULT_PAIRED_DEVICE_RELAY_URL);
  const credentials = createCredentialService();
  const stored = (await credentials.loadMany([RELAY_URL_CREDENTIAL_KEY]))[RELAY_URL_CREDENTIAL_KEY];
  if (stored === "off") return env ?? undefined;
  return normalizeRelayUrl(stored ?? "") ?? env ?? undefined;
}

export async function setPairedDeviceRelayUrl(input: string): Promise<void> {
  const normalized = normalizeRelayUrl(input);
  const credentials = createCredentialService();
  if (!normalized) {
    // 空串表示用户显式关闭中继：写入一个标记，读取时不再回落到默认地址。
    await credentials.updateMany({ [RELAY_URL_CREDENTIAL_KEY]: "off" });
    return;
  }
  await credentials.updateMany({ [RELAY_URL_CREDENTIAL_KEY]: normalized });
}
