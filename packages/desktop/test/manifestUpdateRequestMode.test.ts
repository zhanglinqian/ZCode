import { describe, expect, it } from "vitest";
import {
  ManifestUpdateProvider,
  buildElectronManifestUrl,
  resolveChannelManifestUrl,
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
const MANIFEST_YAML =
  "version: 4.2.2\nfiles:\n  - url: http://47.93.185.158/4.2.2/windows-x64/Fen%20Jue-4.2.2-win-x64.exe\n    sha512: abc\n";

function manifestYaml(
  version: string,
  fileUrl = "/release/update.exe",
): string {
  return `version: ${version}\nfiles:\n  - url: ${fileUrl}\n    sha512: abc\n`;
}

function createProvider(options: Record<string, unknown>) {
  const calls: { url: URL; headers: Record<string, string> }[] = [];
  const updater = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  } as never;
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
  provider.httpRequest = (async (
    url: URL,
    headers?: Record<string, string>,
  ) => {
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

  it("双通道选择版本较高的预览清单并保留其下载 URL 来源", async () => {
    const stableUrl = "https://stable.example.test/current/latest.yml";
    const previewUrl =
      "https://preview.example.test/current-preview/latest.yml";
    const { provider, calls } = createProvider({
      manifestUrl: stableUrl,
      resolveReleaseChannels: async () => ["stable", "preview"],
      resolveManifestUrlForChannel: (channel: string) =>
        channel === "preview" ? previewUrl : undefined,
    });
    provider.httpRequest = (async (
      url: URL,
      headers?: Record<string, string>,
    ) => {
      calls.push({ url, headers: headers ?? {} });
      return url.hostname === "preview.example.test"
        ? manifestYaml("4.2.4-a.1")
        : manifestYaml("4.2.3");
    }) as never;

    const info = await provider.getLatestVersion();
    const files = provider.resolveFiles(info);

    expect(calls.map(({ url }) => url.toString()).sort()).toEqual(
      [stableUrl, previewUrl].sort(),
    );
    expect(info.version).toBe("4.2.4-a.1");
    expect(
      (info as UpdateInfo & { zcodeReleaseChannel?: string })
        .zcodeReleaseChannel,
    ).toBe("preview");
    expect(files[0]?.url.toString()).toBe(
      "https://preview.example.test/release/update.exe",
    );
    expect(calls.every(({ headers }) => Object.keys(headers).join() === "accept")).toBe(
      true,
    );
  });

  it("双通道同版本时优先 stable", async () => {
    const { provider } = createProvider({
      manifestUrl: STATIC_MANIFEST,
      resolveReleaseChannels: async () => ["stable", "preview"],
      resolveManifestUrlForChannel: (channel: string, url: string) =>
        channel === "preview"
          ? url.replace("/current/", "/current-preview/")
          : undefined,
    });
    provider.httpRequest = (async () => manifestYaml("4.2.4")) as never;

    const info = await provider.getLatestVersion();

    expect(
      (info as UpdateInfo & { zcodeReleaseChannel?: string })
        .zcodeReleaseChannel,
    ).toBe("stable");
  });

  it("一路清单请求失败时仍使用另一路有效清单", async () => {
    const { provider } = createProvider({
      manifestUrl: STATIC_MANIFEST,
      resolveReleaseChannels: async () => ["stable", "preview"],
      resolveManifestUrlForChannel: (channel: string, url: string) =>
        channel === "preview"
          ? url.replace("/current/", "/current-preview/")
          : undefined,
    });
    provider.httpRequest = (async (url: URL) => {
      if (url.pathname.includes("current-preview"))
        throw new Error("preview unavailable");
      return manifestYaml("4.2.3");
    }) as never;

    const info = await provider.getLatestVersion();

    expect(info.version).toBe("4.2.3");
    expect(
      (info as UpdateInfo & { zcodeReleaseChannel?: string })
        .zcodeReleaseChannel,
    ).toBe("stable");
  });

  it("最高版本被跳过时选择另一通道未跳过的候选", async () => {
    const { provider } = createProvider({
      manifestUrl: STATIC_MANIFEST,
      resolveReleaseChannels: async () => ["stable", "preview"],
      resolveSkippedVersions: async () => ({ preview: "4.2.4-a.1" }),
      resolveManifestUrlForChannel: (channel: string, url: string) =>
        channel === "preview"
          ? url.replace("/current/", "/current-preview/")
          : undefined,
    });
    provider.httpRequest = (async (url: URL) =>
      url.pathname.includes("current-preview")
        ? manifestYaml("4.2.4-a.1")
        : manifestYaml("4.2.3")) as never;

    const info = await provider.getLatestVersion();

    expect(info.version).toBe("4.2.3");
    expect(
      (info as UpdateInfo & { zcodeReleaseChannel?: string })
        .zcodeReleaseChannel,
    ).toBe("stable");
  });

  it("官方 API 双通道分别请求 stable 与 preview 并携带对应通道值", async () => {
    const { provider, calls } = createProvider({
      resolveReleaseChannels: async () => ["stable", "preview"],
    });

    await provider.getLatestVersion();

    expect(calls.map(({ url }) => url.searchParams.get("channel")).sort()).toEqual([
      "1",
      "3",
    ]);
    expect(calls.map(({ headers }) => headers["X-Release-Channel"]).sort()).toEqual([
      "1",
      "3",
    ]);
    expect(calls.every(({ headers }) => headers.Authorization === "Bearer jwt-token")).toBe(
      true,
    );
  });

  it("双通道两份清单都不可用时检查失败", async () => {
    const { provider } = createProvider({
      manifestUrl: STATIC_MANIFEST,
      resolveReleaseChannels: async () => ["stable", "preview"],
      resolveManifestUrlForChannel: (channel: string, url: string) =>
        channel === "preview"
          ? url.replace("/current/", "/current-preview/")
          : undefined,
    });
    provider.httpRequest = (async () => {
      throw new Error("manifest unavailable");
    }) as never;

    await expect(provider.getLatestVersion()).rejects.toThrow(
      "No electron update manifest",
    );
  });
});

describe("resolveChannelManifestUrl 通道 URL 解析", () => {
  const stableBase = "http://47.93.185.158/current/windows-x64/latest.yml";
  const previewBase =
    "http://47.93.185.158/current-preview/windows-x64/latest.yml";

  it("stable 打包基址：preview 通道改写为 current-preview，stable 原样", () => {
    expect(resolveChannelManifestUrl("preview", stableBase)).toBe(previewBase);
    expect(resolveChannelManifestUrl("stable", stableBase)).toBe(undefined);
  });

  it("preview 打包基址：stable 通道改写回 current，preview 原样", () => {
    expect(resolveChannelManifestUrl("stable", previewBase)).toBe(stableBase);
    expect(resolveChannelManifestUrl("preview", previewBase)).toBe(undefined);
  });

  it("无 manifestUrl 或 URL 不含通道目录段时返回 undefined", () => {
    expect(resolveChannelManifestUrl("preview", undefined)).toBe(undefined);
    expect(resolveChannelManifestUrl("preview", "")).toBe(undefined);
    expect(
      resolveChannelManifestUrl("preview", "https://api.example.test/latest.yml"),
    ).toBe(undefined);
  });
});
