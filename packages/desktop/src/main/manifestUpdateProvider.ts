import { posix } from "node:path";
import type { CustomPublishOptions, PackageFileInfo } from "builder-util-runtime";
import {
  DEFAULT_ZCODE_ENDPOINT_ORIGIN,
  normalizeZCodeEndpointOrigin,
  toBearerAuthorization,
  type ElectronReleaseChannel,
} from "@zcode/shared";
import {
  Provider,
  AppImageUpdater,
  DebUpdater,
  RpmUpdater,
  PacmanUpdater,
  type AppUpdater,
  type ResolvedUpdateFileInfo,
  type UpdateFileInfo,
  type UpdateInfo,
} from "electron-updater";
import type { ProviderRuntimeOptions } from "electron-updater/out/providers/Provider.js";
import { parse as parseYaml } from "yaml";
import semver from "semver";

export const ELECTRON_MANIFEST_API_PATH = "/api/v1/releases/electron/manifest";

const MANIFEST_ACCEPT_HEADER = "application/x-yaml,text/yaml,text/plain,*/*";

export interface ManifestUpdateProviderOptions extends CustomPublishOptions {
  endpointOrigin?: string;
  manifestUrl?: string;
  deviceMid?: string;
  releasePlatform?: string;
  releaseChannel?: ElectronReleaseChannel;
  resolveEndpointOrigin?: () => string | Promise<string>;
  resolveReleaseChannel?: () => ElectronReleaseChannel | Promise<ElectronReleaseChannel>;
  resolveReleaseChannels?: () =>
    | readonly ElectronReleaseChannel[]
    | Promise<readonly ElectronReleaseChannel[]>;
  resolveSkippedVersions?: () =>
    | Partial<Record<ElectronReleaseChannel, string>>
    | Promise<Partial<Record<ElectronReleaseChannel, string>>>;
  /**
   * 按解析出的通道返回该通道的 manifest URL（可选）。fenjue 打包态的 manifest URL 是
   * 构建期写死的静态路径（current/<platform>/latest*），静态服务忽略 ?channel= 查询参数，
   * 预览通道必须换目录段（current-preview/）。未提供时保持单一 URL 行为。
   */
  resolveManifestUrlForChannel?: (
    channel: ElectronReleaseChannel,
    manifestUrl: string,
  ) => string | undefined;
  resolveZcodeJwtToken?: () => Promise<string | null | undefined>;
}

/**
 * 双通道 manifest URL 解析（纯函数，供打包边界与测试共用）。
 * fenjue 打包态 manifest 是构建期写死的静态路径，静态服务忽略 ?channel= 查询参数，
 * 通道切换只能换目录段。方向由打包基址决定：
 * - stable 打包基址含 `/current/`：preview 通道改写为 `/current-preview/`，stable 原样。
 * - preview 打包基址含 `/current-preview/`：stable 通道改写回 `/current/`，preview 原样
 *   （否则预览包永远探不到 stable 候选，只能看到「已是最新」——2027-01-02 实测回归）。
 * 无 manifestUrl（官方 API 通道）或 URL 不含任一目录段时返回 undefined，保持单一 URL。
 */
export function resolveChannelManifestUrl(
  channel: ElectronReleaseChannel,
  manifestUrl: string | undefined,
): string | undefined {
  if (!manifestUrl) return undefined;
  if (manifestUrl.includes("/current-preview/")) {
    return channel === "stable"
      ? manifestUrl.replace("/current-preview/", "/current/")
      : undefined;
  }
  if (channel !== "preview") return undefined;
  return manifestUrl.includes("/current/")
    ? manifestUrl.replace("/current/", "/current-preview/")
    : undefined;
}

function normalizeReleaseChannel(channel: string | null | undefined): ElectronReleaseChannel {
  return channel === "preview" ? "preview" : "stable";
}

function mapReleaseChannelToApiValue(channel: ElectronReleaseChannel): string {
  return channel === "preview" ? "3" : "1";
}

function mapElectronReleaseArch(arch: string): string {
  switch (arch) {
    case "arm64":
      return "aarch64";
    case "x64":
      return "x86_64";
    case "ia32":
      return "x86";
    default:
      return arch;
  }
}

function mapElectronReleasePlatform(platform: NodeJS.Platform): string {
  switch (platform) {
    case "win32":
      return "windows";
    case "darwin":
      return "darwin";
    case "linux":
      return "linux";
    default:
      return platform;
  }
}

export function getElectronReleasePlatform(
  platform: NodeJS.Platform = process.platform,
  arch = process.env["TEST_UPDATER_ARCH"] || process.arch,
): string {
  return `${mapElectronReleasePlatform(platform)}-${mapElectronReleaseArch(arch)}`;
}

export function buildElectronManifestUrl(options: {
  endpointOrigin: string;
  manifestUrl?: string;
  platform: string;
  deviceMid?: string;
  channel: ElectronReleaseChannel;
}): URL {
  // Bug 原因：焚诀固定清单 URL 是静态文件（current/<platform>/latest*），此前也被追加
  // platform/channel/device_mid 查询串。源站切成 S3 网关后查询串虽被容忍，但语义上静态
  // 文件不应带灰度参数；官方 API 通道仍需要这些参数，所以只在固定清单 URL 时原样返回。
  if (options.manifestUrl?.trim()) {
    return new URL(options.manifestUrl.trim());
  }
  const url = new URL(ELECTRON_MANIFEST_API_PATH, normalizeZCodeEndpointOrigin(options.endpointOrigin));
  url.searchParams.set("platform", options.platform);
  if (options.deviceMid?.trim()) {
    url.searchParams.set("device_mid", options.deviceMid.trim());
  }
  url.searchParams.set("channel", mapReleaseChannelToApiValue(options.channel));
  return url;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function readManifestFileList(updateInfo: UpdateInfo): UpdateFileInfo[] {
  if (Array.isArray(updateInfo.files) && updateInfo.files.length > 0) {
    return updateInfo.files;
  }

  const legacyInfo = updateInfo as UpdateInfo & {
    path?: unknown;
    sha2?: unknown;
    sha512?: unknown;
  };
  if (typeof legacyInfo.path === "string") {
    return [
      {
        url: legacyInfo.path,
        ...(typeof legacyInfo.sha2 === "string" ? { sha2: legacyInfo.sha2 } : {}),
        ...(typeof legacyInfo.sha512 === "string" ? { sha512: legacyInfo.sha512 } : {}),
      } as UpdateFileInfo,
    ];
  }

  throw new Error("Manifest update info does not contain files or path");
}

function resolveManifestUrl(pathname: string, baseUrl: URL): URL {
  return new URL(pathname, baseUrl);
}

function getLinuxUpdateExtensions(updater: AppUpdater): readonly string[] | null {
  // Linux 的实际更新器由安装包类型决定，不能把 deb/rpm/pacman 统一当作
  // 不支持更新的产物删除；复用已有 updater 实例，避免再次读取安装类型产生分歧。
  if (updater instanceof AppImageUpdater) return [".appimage"];
  if (updater instanceof DebUpdater) return [".deb"];
  if (updater instanceof RpmUpdater) return [".rpm"];
  if (updater instanceof PacmanUpdater) return [".pkg.tar.zst", ".pacman"];
  return null;
}

type ManifestCandidate = {
  channel: ElectronReleaseChannel;
  updateInfo: UpdateInfo;
};

type UpdateInfoWithManifestSource = UpdateInfo & {
  zcodeManifestUrl?: string;
};

function resolveManifestFiles(
  updateInfo: UpdateInfo,
  baseUrl: URL,
  linuxExtensions: readonly string[] | null,
): ResolvedUpdateFileInfo[] {
  const updateFiles = readManifestFileList(updateInfo).filter((file) => {
    const pathname = resolveManifestUrl(file.url, baseUrl).pathname.toLowerCase();
    return !linuxExtensions || linuxExtensions.some((extension) => pathname.endsWith(extension));
  });
  // 缺少当前格式时，上游 findFile 会回退其他包或返回 undefined，
  // 随后报非法缓存路径/TypeError；在解析边界失败，禁止跨安装格式更新。
  if (updateFiles.length === 0) {
    throw new Error(`Manifest contains no update file for ${linuxExtensions?.join(" / ")}`);
  }
  const resolved: ResolvedUpdateFileInfo[] = updateFiles.map((fileInfo) => {
    if (!fileInfo.sha512 && !("sha2" in fileInfo && fileInfo.sha2)) {
      throw new Error(`Manifest file is missing checksum: ${fileInfo.url}`);
    }

    const url = resolveManifestUrl(fileInfo.url, baseUrl);
    // PacmanUpdater 仍用 .pacman 后缀识别缓存名，.pkg.tar.zst 会退回
    // info.url；只给缓存提供文件名，避免完整 URL 被拼进 pending/temp-https:/...。
    const info = linuxExtensions?.includes(".pkg.tar.zst")
      ? { ...fileInfo, url: posix.basename(decodeURIComponent(url.pathname)) }
      : fileInfo;
    return {
      url,
      info,
    } satisfies ResolvedUpdateFileInfo;
  });

  const packages = isRecord((updateInfo as { packages?: unknown }).packages)
    ? ((updateInfo as { packages?: Record<string, PackageFileInfo> }).packages ?? null)
    : null;
  const packageInfo = packages?.[process.arch] ?? packages?.ia32;
  if (packageInfo && resolved[0]) {
    resolved[0].packageInfo = {
      ...packageInfo,
      path: resolveManifestUrl(packageInfo.path, baseUrl).href,
    };
  }

  return resolved;
}

export class ManifestUpdateProvider extends Provider<UpdateInfo> {
  private readonly options: ManifestUpdateProviderOptions;
  private readonly releasePlatform: string;
  private readonly linuxExtensions: readonly string[] | null;
  private readonly logger: AppUpdater["logger"];
  private resolveBaseUrl = new URL(DEFAULT_ZCODE_ENDPOINT_ORIGIN);

  constructor(
    options: ManifestUpdateProviderOptions,
    updater: AppUpdater,
    runtimeOptions: ProviderRuntimeOptions,
  ) {
    super(runtimeOptions);
    this.options = options;
    this.logger = updater.logger;
    this.linuxExtensions = getLinuxUpdateExtensions(updater);
    this.releasePlatform = options.releasePlatform?.trim() || getElectronReleasePlatform();
    this.resolveBaseUrl = new URL(
      normalizeZCodeEndpointOrigin(options.endpointOrigin ?? DEFAULT_ZCODE_ENDPOINT_ORIGIN),
    );
  }

  override get isUseMultipleRangeRequest(): boolean {
    return false;
  }

  override async getLatestVersion(): Promise<UpdateInfo> {
    const endpointOrigin = await this.resolveEndpointOrigin();
    const releaseChannels = await this.resolveReleaseChannels();
    const authorization = await this.resolveManifestAuthorization();
    const results = await Promise.allSettled(
      releaseChannels.map((channel) =>
        this.fetchManifestCandidate(channel, endpointOrigin, authorization),
      ),
    );
    const candidates: ManifestCandidate[] = [];
    results.forEach((result, index) => {
      const channel = releaseChannels[index];
      if (!channel) return;
      if (result.status === "fulfilled") {
        candidates.push(result.value);
      } else {
        // 请求地址和底层异常可能含部署信息；只记录通道，另一通道仍可独立生效。
        this.logger?.warn(`[auto-update] ${channel} manifest request failed; checking other channels`);
      }
    });
    if (candidates.length === 0) {
      throw new Error("No electron update manifest could be loaded from the configured channels");
    }

    const skippedVersions = (await this.options.resolveSkippedVersions?.()) ?? {};
    const ordered = candidates.sort((left, right) => {
      const versionOrder = semver.rcompare(left.updateInfo.version, right.updateInfo.version);
      if (versionOrder !== 0) return versionOrder;
      return left.channel === "stable" ? -1 : 1;
    });
    const selected =
      ordered.find(
        ({ channel, updateInfo }) =>
          skippedVersions[channel]?.trim() !== updateInfo.version.trim(),
      ) ?? ordered[0];
    if (!selected) {
      throw new Error("No electron update manifest could be selected");
    }
    return selected.updateInfo;
  }

  private async fetchManifestCandidate(
    channel: ElectronReleaseChannel,
    endpointOrigin: string,
    authorization: string | null,
  ): Promise<ManifestCandidate> {
    const channelManifestUrl = this.options.resolveManifestUrlForChannel?.(
      channel,
      this.options.manifestUrl ?? "",
    );
    const manifestUrl = buildElectronManifestUrl({
      endpointOrigin,
      manifestUrl: channelManifestUrl || this.options.manifestUrl,
      platform: this.releasePlatform,
      deviceMid: this.options.deviceMid,
      channel,
    });
    const headers = this.isStaticManifest
      ? { accept: MANIFEST_ACCEPT_HEADER }
      : {
          accept: MANIFEST_ACCEPT_HEADER,
          "X-Platform": this.releasePlatform,
          "X-Release-Channel": mapReleaseChannelToApiValue(channel),
          ...(authorization ? { Authorization: authorization } : {}),
          ...(this.options.deviceMid?.trim()
            ? { "X-Device-Mid": this.options.deviceMid.trim() }
            : {}),
        };
    const raw = await this.httpRequest(manifestUrl, headers);
    return {
      channel,
      updateInfo: this.parseManifestResponse(raw, manifestUrl, channel),
    };
  }

  private async resolveManifestAuthorization(): Promise<string | null> {
    if (this.isStaticManifest) return null;
    try {
      return toBearerAuthorization(await this.options.resolveZcodeJwtToken?.());
    } catch {
      // 登录凭据是可选信息；读取失败不能阻断更新恢复通道，也不能把异常中的凭据写入日志。
      this.logger?.warn(
        "[auto-update] credential read failed; checking manifest without authorization",
      );
      return null;
    }
  }

  /**
   * 固定清单 URL（焚诀打包态由 ZCODE_FENJUE_UPDATE_MANIFEST_URL 注入）即静态文件：
   * 不带灰度参数、登录凭据与业务头。官方 API 通道不传 manifestUrl。
   */
  private get isStaticManifest(): boolean {
    return Boolean(this.options.manifestUrl?.trim());
  }

  private parseManifestResponse(
    raw: string | null,
    manifestUrl: URL,
    releaseChannel: ElectronReleaseChannel,
  ): UpdateInfo {
    if (!raw) {
      throw new Error(`Empty electron update manifest: ${manifestUrl.toString()}`);
    }

    const parsed = parseYaml(raw);
    if (
      !isRecord(parsed) ||
      typeof parsed.version !== "string" ||
      !semver.valid(parsed.version)
    ) {
      throw new Error(`Invalid electron update manifest: ${manifestUrl.toString()}`);
    }

    return {
      ...(parsed as unknown as UpdateInfo),
      // manifest 来源随结果传回 main，双通道结果才能做 stale 检查。
      zcodeReleaseChannel: releaseChannel,
      // resolveFiles 必须用胜出清单自己的 URL base 解析相对文件路径。
      zcodeManifestUrl: manifestUrl.toString(),
    } as UpdateInfo;
  }

  override resolveFiles(updateInfo: UpdateInfo): ResolvedUpdateFileInfo[] {
    const manifestUrl = (updateInfo as UpdateInfoWithManifestSource).zcodeManifestUrl;
    const baseUrl = manifestUrl ? new URL("/", manifestUrl) : this.resolveBaseUrl;
    return resolveManifestFiles(updateInfo, baseUrl, this.linuxExtensions);
  }

  private async resolveEndpointOrigin(): Promise<string> {
    const resolved =
      (await this.options.resolveEndpointOrigin?.()) ??
      this.options.endpointOrigin ??
      DEFAULT_ZCODE_ENDPOINT_ORIGIN;
    return normalizeZCodeEndpointOrigin(resolved);
  }

  private async resolveReleaseChannels(): Promise<readonly ElectronReleaseChannel[]> {
    const resolved = this.options.resolveReleaseChannels
      ? await this.options.resolveReleaseChannels()
      : [
          (await this.options.resolveReleaseChannel?.()) ??
            this.options.releaseChannel ??
            "stable",
        ];
    const channels = [...new Set(resolved.map((channel) => normalizeReleaseChannel(channel)))];
    return channels.length > 0 ? channels : ["stable"];
  }
}
