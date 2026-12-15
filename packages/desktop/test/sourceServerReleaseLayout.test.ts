import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME,
  ZCODE_VERSION,
  type RemoteTarget,
} from "@zcode/shared";
import { resolveSourceServerReleaseAsset } from "../src/host/sourceServerReleaseResolver.js";

/**
 * Source Server 制品的两种布局（焚诀独立并存方案 §4.6）：
 * - 官方 CDN：描述符与 archive 都在版本目录根。
 * - 焚诀发布服务：`source-server` 是平台，封存到 `<version>/source-server/`。
 *
 * 不变量：根目录候选永远在前（官方请求顺序与命中次数不变）；archive 的相对 urls
 * 优先相对「实际命中的描述符所在目录」解析——描述符里 urls 就是同目录的裸文件名。
 */

const ARCHIVE_FILE_NAME = "zcode-server-linux-x64.tar.gz";

function buildDescriptorJson(): string {
  return JSON.stringify({
    schemaVersion: 1,
    version: ZCODE_VERSION,
    archives: [
      {
        target: "linux-x64",
        version: ZCODE_VERSION,
        fileName: ARCHIVE_FILE_NAME,
        sha256: "a".repeat(64),
        sizeBytes: 1024,
        urls: [ARCHIVE_FILE_NAME],
      },
    ],
  });
}

function createFakeNetwork(available: Record<string, string>) {
  const requested: string[] = [];
  const fetchImpl = (async (input: unknown) => {
    const url = typeof input === "string" ? input : String(input);
    requested.push(url);
    const body = available[url];
    return body === undefined
      ? new Response("not found", { status: 404 })
      : new Response(body, { status: 200 });
  }) as typeof globalThis.fetch;
  return { network: { fetch: fetchImpl }, requested };
}

const probe = { platform: "linux", arch: "x64", installed: false };
const remoteTarget: Exclude<RemoteTarget, { kind: "server" }> = {
  kind: "ssh",
  host: "10.0.0.2",
  username: "root",
};

const temporaryDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function resolveWith(
  remoteCdnBaseUrls: string[],
  available: Record<string, string>,
  remoteCacheDir?: string,
) {
  const { network, requested } = createFakeNetwork(available);
  const asset = await resolveSourceServerReleaseAsset(
    probe,
    { remoteCdnBaseUrls, remoteCacheDir },
    remoteTarget,
    network,
    { metadataOnly: true },
  );
  return { asset, requested };
}

describe("Source Server release 布局候选", () => {
  it("官方布局：版本根命中，不请求子目录，archive 相对版本根", async () => {
    const root = "https://cdn-zcode.z.ai/zcode/electron/releases";
    const descriptorUrl = `${root}/${ZCODE_VERSION}/${SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME}`;
    const { asset, requested } = await resolveWith([root], {
      [descriptorUrl]: buildDescriptorJson(),
    });
    expect(requested).toEqual([descriptorUrl]);
    expect(asset.urls[0]).toBe(`${root}/${ZCODE_VERSION}/${ARCHIVE_FILE_NAME}`);
  });

  it("焚诀布局：版本根 404 后命中 source-server/ 子目录，archive 相对子目录", async () => {
    const root = "http://47.93.185.158";
    const subdirUrl = `${root}/${ZCODE_VERSION}/source-server/${SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME}`;
    const { asset, requested } = await resolveWith([root], {
      [subdirUrl]: buildDescriptorJson(),
    });
    expect(requested[0]).toBe(
      `${root}/${ZCODE_VERSION}/${SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME}`,
    );
    expect(requested.at(-1)).toBe(subdirUrl);
    expect(asset.urls[0]).toBe(`${root}/${ZCODE_VERSION}/source-server/${ARCHIVE_FILE_NAME}`);
  });

  it("多 CDN 根：保持原有根目录候选顺序，子目录候选只在全部根目录失败后才出现；archive 先走命中描述符的那个根", async () => {
    const first = "https://cdn-first.example.test/releases";
    const second = "https://cdn-second.example.test/releases";
    const descriptorUrl = `${second}/${ZCODE_VERSION}/${SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME}`;
    const { asset, requested } = await resolveWith([first, second], {
      [descriptorUrl]: buildDescriptorJson(),
    });
    // buildReleaseBaseCandidates 对每个根给出 [根/版本, 根] 两个候选，顺序与改动前一致。
    expect(requested).toEqual([
      `${first}/${ZCODE_VERSION}/${SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME}`,
      `${first}/${SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME}`,
      descriptorUrl,
    ]);
    expect(requested.some((url) => url.includes("/source-server/"))).toBe(false);
    expect(asset.urls[0]).toBe(`${second}/${ZCODE_VERSION}/${ARCHIVE_FILE_NAME}`);
  });

  it("描述符来自缓存：不知道命中布局，archive 同时给出根目录与子目录候选", async () => {
    const root = "http://47.93.185.158";
    const remoteCacheDir = await mkdtemp(join(tmpdir(), "source-server-release-"));
    temporaryDirs.push(remoteCacheDir);
    const cacheDir = join(remoteCacheDir, "source-server", ZCODE_VERSION);
    await mkdir(cacheDir, { recursive: true });
    await writeFile(
      join(cacheDir, SOURCE_SERVER_RELEASE_DESCRIPTOR_FILE_NAME),
      buildDescriptorJson(),
      "utf8",
    );

    const { asset, requested } = await resolveWith([root], {}, remoteCacheDir);
    expect(requested.length).toBeGreaterThan(0);
    expect(asset.urls).toContain(`${root}/${ZCODE_VERSION}/${ARCHIVE_FILE_NAME}`);
    expect(asset.urls).toContain(`${root}/${ZCODE_VERSION}/source-server/${ARCHIVE_FILE_NAME}`);
  });
});
