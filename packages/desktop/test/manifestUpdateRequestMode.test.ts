import { describe, expect, it } from "vitest";
import {
  ManifestUpdateProvider,
  buildElectronManifestUrl,
} from "../src/main/manifestUpdateProvider.js";

/**
 * 更新清单请求的两种模式（焚诀独立并存方案 / fen-jue-product-identity.md「Fen Jue 自动更新」）：
 * - 官方 API 通道（无 manifestUrl）：/api/v1/releases/electron/manifest + platform/channel/device_mid
 *   查询串 + X-* 头 + 登录 Bearer。
 * - 焚诀固定清单（manifestUrl = 构建期注入的静态路径）：纯静态 GET。
 *
 * 不变量：静态清单不得携带查询串、Authorization 与 X-* 业务头——源站是 S3 网关时，
 * 非 SigV4 的 Authorization 会被当作非法请求 400（2026-12-17 实测回归）。
 */

const STATIC_MANIFEST = "http://47.93.185.158/current/windows-x64/latest.yml";
const MANIFEST_YAML = "version: 4.2.2\nfiles:\n  - url: http://47.93.185.158/4.2.2/windows-x64/Fen%20Jue-4.2.2-win-x64.exe\n    sha512: abc\n";

function createProvider(options: Record<string, unknown>) {
  const calls: { url: URL; headers: Record<string, string> }[] = [];
  const updater = { logger: { info() {}, warn() {}, error() {}, debug() {} } } as never;
  const provider = new ManifestUpdateProvider(
    {
      endpointOrigin: "https://api.example.test",
      releasePlatform: "windows-x86_64",
      deviceMid: "device-1",
      resolveZcodeJwtToken: async () => "jwt-token",
      ...options,
    } as never,
    updater,
    { isUseMultipleRangeRequest: false } as never,
  );
  provider.httpRequest = (async (url: URL, headers?: Record<string, string>) => {
    calls.push({ url, headers: headers ?? {} });
    return MANIFEST_YAML;
  }) as never;
  return { provider, calls };
}

describe("更新清单请求模式", () => {
  it("焚诀固定清单：URL 原样、不带查询串", () => {
    const url = buildElectronManifestUrl({
      endpointOrigin: "https://api.example.test",
      manifestUrl: STATIC_MANIFEST,
      platform: "windows-x86_64",
      deviceMid: "device-1",
      channel: "preview",
    });
    expect(url.toString()).toBe(STATIC_MANIFEST);
    expect(url.search).toBe("");
  });

  it("官方 API 通道：保留 platform/channel/device_mid 查询串", () => {
    const url = buildElectronManifestUrl({
      endpointOrigin: "https://api.example.test",
      platform: "windows-x86_64",
      deviceMid: "device-1",
      channel: "preview",
    });
    expect(url.pathname).toBe("/api/v1/releases/electron/manifest");
    expect(url.searchParams.get("platform")).toBe("windows-x86_64");
    expect(url.searchParams.get("device_mid")).toBe("device-1");
    expect(url.searchParams.get("channel")).toBe("3");
  });

  it("焚诀固定清单：只发 accept，不带 Authorization 与 X-* 头，也不读登录凭据", async () => {
    let tokenReads = 0;
    const { provider, calls } = createProvider({
      manifestUrl: STATIC_MANIFEST,
      resolveZcodeJwtToken: async () => {
        tokenReads += 1;
        return "jwt-token";
      },
    });
    const info = await provider.getLatestVersion();
    expect(info.version).toBe("4.2.2");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.toString()).toBe(STATIC_MANIFEST);
    expect(Object.keys(calls[0]?.headers ?? {}).sort()).toEqual(["accept"]);
    expect(tokenReads).toBe(0);
  });

  it("官方 API 通道：带 Bearer 与 X-Platform/X-Release-Channel/X-Device-Mid", async () => {
    const { provider, calls } = createProvider({});
    await provider.getLatestVersion();
    const headers = calls[0]?.headers ?? {};
    expect(headers.Authorization).toBe("Bearer jwt-token");
    expect(headers["X-Platform"]).toBe("windows-x86_64");
    expect(headers["X-Release-Channel"]).toBe("1");
    expect(headers["X-Device-Mid"]).toBe("device-1");
    expect(calls[0]?.url.searchParams.get("channel")).toBe("1");
  });
});
