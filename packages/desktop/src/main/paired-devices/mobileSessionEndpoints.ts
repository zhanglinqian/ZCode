import { networkInterfaces } from "node:os";
import { mobileDeviceSessionEndpointsSchema } from "@zcode/shared/paired-devices";
import {
  encodeFrame,
  type completeMobileDeviceSession,
} from "../../shared/paired-devices/index.js";

type MobileSession = ReturnType<typeof completeMobileDeviceSession>;

/** 本机非回环 IPv4 地址，与配对码携带的候选一致（最多 8 个）。 */
export function lanEndpointCandidates(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .filter((address) => address.family === "IPv4" && !address.internal)
    .map((address) => address.address)
    .slice(0, 8);
}

/**
 * 手机会话握手后的地址通告（docs/paired-devices §4「局域网地址是候选，不是事实」）。
 *
 * Bug 原因：手机的局域网地址只在局域网配对时记一次，经中继配对的没有地址，此后永远走中继。
 * 这里把本机当前的可达地址告诉手机，它下一次连接就能先试局域网。只是候选，可用与否仍由
 * 手机以握手判定。在已认证的 AEAD 通道内发送，不进入 Host/Web 业务。
 * 没有非回环 IPv4 或局域网未在监听时不发（通告至少一条且端口须非 0，发不合法的通告会让
 * 这次接入失败）。
 */
export function createMobileSessionEndpointsFrame(
  session: MobileSession,
  listeningPort: number,
): ReturnType<typeof encodeFrame> | undefined {
  const lanHosts = lanEndpointCandidates();
  if (lanHosts.length === 0 || listeningPort <= 0) return undefined;
  return encodeFrame({
    type: "data",
    payload: session.seal(
      Buffer.from(
        JSON.stringify(
          mobileDeviceSessionEndpointsSchema.parse({
            zcode_type: "paired-device-session-endpoints",
            endpoints: lanHosts.map((host) => ({ host, port: listeningPort })),
          }),
        ),
        "utf8",
      ),
    ),
  });
}
