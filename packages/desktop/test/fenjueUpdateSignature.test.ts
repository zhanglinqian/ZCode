import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { parse, stringify } from "yaml";
import { afterEach, expect, it } from "vitest";
import { rewriteFenJueUpdateManifest } from "../scripts/fenjue-update-manifest.mjs";
import {
  isUpdatablePackage,
  reportLegacyClientCompatibility,
  verifyLocalFenJueRelease,
} from "../scripts/verify-fenjue-release.mjs";
import {
  pickDownloadedManifestEntry,
  resolveDownloadedSignatureUrl,
  resolveLegacyClientPackageUrl,
} from "../src/main/fenjueUpdateSignature";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const APPIMAGE = "Fen Jue-4.0.37-linux-x86_64.AppImage";
const DEB = "Fen Jue-4.0.37-linux-amd64.deb";

it("实际下载的清单条目只在带 http(s) url 时才被采纳", () => {
  const entry = { url: `http://h/${DEB}`, fenjueSigUrl: `http://h/${DEB}.sig` };
  expect(pickDownloadedManifestEntry({ fileInfo: { info: entry } })).toBe(entry);
  expect(pickDownloadedManifestEntry(null)).toBeNull();
  expect(pickDownloadedManifestEntry({})).toBeNull();
  expect(pickDownloadedManifestEntry({ fileInfo: null })).toBeNull();
  expect(pickDownloadedManifestEntry({ fileInfo: { info: "x" } })).toBeNull();
  expect(pickDownloadedManifestEntry({ fileInfo: { info: { url: DEB } } })).toBeNull();
});

it("签名地址优先取清单显式声明，其次才是该条目自身的 url，都没有则返回 null", () => {
  const declared = `http://h/${DEB}.sig`;
  // 声明地址未编码时做一次百分号编码；已是编码态则原样返回（encodeURI 不幂等，会变成 %2520）。
  const encodedDeclared = `http://h/Fen%20Jue-4.0.37-linux-amd64.deb.sig`;
  expect(
    resolveDownloadedSignatureUrl({ url: `http://h/${APPIMAGE}`, fenjueSigUrl: declared }),
  ).toBe(encodedDeclared);
  expect(
    resolveDownloadedSignatureUrl({ url: `http://h/${DEB}`, fenjueSigUrl: encodedDeclared }),
  ).toBe(encodedDeclared);
  // 兼容未带 fenjueSigUrl 的清单：只用该条目自己的 url，不按扩展名或顺序找别的条目。
  expect(resolveDownloadedSignatureUrl({ url: `http://h/${DEB}` })).toBe(
    `http://h/Fen%20Jue-4.0.37-linux-amd64.deb.sig`,
  );
  expect(resolveDownloadedSignatureUrl({ url: "http://h/pkg/" })).toBe("http://h/pkg.sig");
  expect(resolveDownloadedSignatureUrl({ url: "Fen Jue.zip" })).toBeNull();
  expect(resolveDownloadedSignatureUrl({ fenjueSigUrl: 42 })).toBeNull();
  expect(resolveDownloadedSignatureUrl(null)).toBeNull();
});

it("清单文件名含空格时签名地址显式百分号编码", () => {
  const url = `http://h/4.0.37/linux-x64/${DEB}`;
  expect(resolveDownloadedSignatureUrl({ url })).toBe(
    `http://h/4.0.37/linux-x64/Fen%20Jue-4.0.37-linux-amd64.deb.sig`,
  );
});

it("旧客户端取法在多格式清单里固定命中第一个后缀匹配条目（线上 4.0.31 事故）", () => {
  const files = [{ url: `http://h/${APPIMAGE}` }, { url: `http://h/${DEB}` }];
  expect(resolveLegacyClientPackageUrl(files, "linux")).toBe(`http://h/${APPIMAGE}`);
  expect(resolveLegacyClientPackageUrl([{ url: "http://h/a.dmg" }], "linux")).toBeNull();
  expect(resolveLegacyClientPackageUrl([{ url: "http://h/a.exe" }], "win32")).toBe(
    "http://h/a.exe",
  );
  expect(resolveLegacyClientPackageUrl(null, "darwin")).toBeNull();
});

async function releaseFixture() {
  const root = await mkdtemp(join(tmpdir(), "zcode-fenjue-release-"));
  roots.push(root);
  const buildDir = join(root, "build");
  const releaseDir = join(root, "release");
  await mkdir(buildDir, { recursive: true });
  await mkdir(releaseDir, { recursive: true });

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const packages = [
    [APPIMAGE, "appimage bytes"],
    [DEB, "deb bytes"],
    ["Fen Jue-4.0.37.rpm", "rpm bytes"],
  ];
  const fileEntries = [];
  for (const [name, content] of packages) {
    const bytes = Buffer.from(content);
    await writeFile(join(releaseDir, name), bytes);
    await writeFile(
      `${join(releaseDir, name)}.sig`,
      // Ed25519 是纯消息签名（无预摘要），算法参数必须传 null。
      sign(null, bytes, privateKey).toString("base64"),
    );
    fileEntries.push({
      url: name,
      sha512: createHash("sha512").update(bytes).digest("base64"),
      size: bytes.length,
    });
  }
  const manifestPath = join(buildDir, "latest-linux.yml");
  await writeFile(
    manifestPath,
    [
      "version: 4.0.37",
      "files:",
      ...fileEntries.map(
        (entry) => `  - url: ${entry.url}\n    sha512: ${entry.sha512}\n    size: ${entry.size}`,
      ),
      `path: ${APPIMAGE}`,
      `releaseDate: '2026-12-09T00:00:00.000Z'`,
      "",
    ].join("\n"),
  );
  return { buildDir, releaseDir, manifestPath, publicKeyPem };
}

it("清单改写：url 绝对化并显式写入 fenjueSigUrl，未签名的条目不写入", async () => {
  const { buildDir, releaseDir, manifestPath } = await releaseFixture();
  // rpm 不参与更新：删掉它的 .sig，模拟「打包存在但不发布签名」的条目。
  await rm(join(releaseDir, "Fen Jue-4.0.37.rpm.sig"));
  const outputPath = join(releaseDir, "latest-linux.yml");
  const { unsigned } = await rewriteFenJueUpdateManifest({
    manifestPath,
    outputPath,
    urlPrefix: "http://h/4.0.37/linux-x64",
    packageDir: releaseDir,
  });
  expect(unsigned).toEqual(["Fen Jue-4.0.37.rpm"]);
  const manifest = parse(await readFile(outputPath, "utf8"));
  expect(manifest).toMatchObject({
    version: "4.0.37",
    path: `http://h/4.0.37/linux-x64/${APPIMAGE}`,
    releaseDate: "2026-12-09T00:00:00.000Z",
  });
  const byName = new Map(
    manifest.files.map((file: { url: string }) => [file.url.split("/").pop(), file.fenjueSigUrl]),
  );
  expect(byName.get(APPIMAGE)).toBe(`http://h/4.0.37/linux-x64/${APPIMAGE}.sig`);
  expect(byName.get(DEB)).toBe(`http://h/4.0.37/linux-x64/${DEB}.sig`);
  expect(byName.get("Fen Jue-4.0.37.rpm")).toBeUndefined();
  // 源清单不被改动。
  expect(await readFile(manifestPath, "utf8")).toContain(`  - url: ${APPIMAGE}\n`);
  await expect(
    rewriteFenJueUpdateManifest({ manifestPath, urlPrefix: "4.0.37", packageDir: releaseDir }),
  ).rejects.toThrow("绝对地址");
});

it("发布门禁（本地）：每个包用它自己的 .sig 验签通过，并如实报告旧客户端会失败的格式", async () => {
  const { buildDir, releaseDir, manifestPath, publicKeyPem } = await releaseFixture();
  await rm(join(releaseDir, "Fen Jue-4.0.37.rpm.sig"));
  // rpm 包不在发布目录：模拟未发布条目，应跳过而不是判失败。
  await rm(join(releaseDir, "Fen Jue-4.0.37.rpm"));
  const outputPath = join(releaseDir, "latest-linux.yml");
  await rewriteFenJueUpdateManifest({
    manifestPath,
    outputPath,
    urlPrefix: "http://h/4.0.37/linux-x64",
    packageDir: releaseDir,
  });

  const result = await verifyLocalFenJueRelease({
    manifestPath: outputPath,
    packageDir: releaseDir,
    platform: "linux",
    publicKeyPem,
  });
  expect(result.failures).toEqual([]);
  expect(result.skipped).toEqual(["Fen Jue-4.0.37.rpm"]);
  // AppImage 在清单首位：旧客户端拿它的签名去验 deb，必然失败——门禁必须把这点说出来。
  expect(result.legacyLines).toEqual([
    `[legacy] ≤4.0.36 客户端固定取 ${APPIMAGE}.sig 的签名`,
    `[legacy]   以 ${APPIMAGE} 安装：可升级`,
    `[legacy]   以 ${DEB} 安装：验签会失败（需手动安装一次）`,
    // rpm 列在清单里但没有签名：旧客户端同样验不过，如实列出。
    `[legacy]   以 Fen Jue-4.0.37.rpm 安装：验签会失败（需手动安装一次）`,
  ]);

  // 两个格式都发布时，清单只有一种格式才能让旧客户端全部通过。
  expect(
    reportLegacyClientCompatibility({
      files: [{ url: `http://h/${DEB}` }],
      platform: "linux",
      signatures: { [`${DEB}.sig`]: "sig" },
    }),
  ).toMatchObject({ results: [{ fileName: DEB, passed: true }] });
});

it("AppImage-only Linux 清单明确提示 deb 用户需要手动迁移", async () => {
  const { releaseDir, manifestPath, publicKeyPem } = await releaseFixture();
  const manifest = parse(await readFile(manifestPath, "utf8"));
  manifest.files = manifest.files.filter((file: { url: string }) => file.url === APPIMAGE);
  manifest.path = APPIMAGE;
  const outputPath = join(releaseDir, "latest-linux.yml");
  await writeFile(outputPath, stringify(manifest));
  await rewriteFenJueUpdateManifest({
    manifestPath: outputPath,
    outputPath,
    urlPrefix: "http://h/4.0.37/linux-x64",
    packageDir: releaseDir,
  });

  const result = await verifyLocalFenJueRelease({
    manifestPath: outputPath,
    packageDir: releaseDir,
    platform: "linux",
    publicKeyPem,
  });
  expect(result.failures).toEqual([]);
  expect(result.legacyLines).toContain(
    "[migration] Linux 清单只含 AppImage，DebUpdater 不会为既有 deb 安装提供更新；需手动安装一次 AppImage",
  );
});

it("发布门禁（本地）：签名错位、包被改动、缺签名三种情况都必须判失败", async () => {
  const first = await releaseFixture();
  const outputPath = join(first.releaseDir, "latest-linux.yml");
  await rewriteFenJueUpdateManifest({
    manifestPath: first.manifestPath,
    outputPath,
    urlPrefix: "http://h/4.0.37/linux-x64",
    packageDir: first.releaseDir,
  });
  const run = () =>
    verifyLocalFenJueRelease({
      manifestPath: outputPath,
      packageDir: first.releaseDir,
      platform: "linux",
      publicKeyPem: first.publicKeyPem,
    });
  expect((await run()).failures).toEqual([]);

  // 1. 签名错位：deb 用 AppImage 的 .sig（线上 4.0.31 客户端的实际行为）。
  await copyFile(join(first.releaseDir, `${APPIMAGE}.sig`), join(first.releaseDir, `${DEB}.sig`));
  expect((await run()).failures).toEqual([`${DEB}: 用它自己的 .sig 验签失败`]);

  // 2. 包被改动：sha512/size 不一致，验签也不通过。
  await writeFile(join(first.releaseDir, DEB), Buffer.from("tampered deb bytes"));
  expect((await run()).failures).toEqual([
    `${DEB}: size 与包不一致`,
    `${DEB}: sha512 与包不一致`,
    `${DEB}: 用它自己的 .sig 验签失败`,
  ]);

  // 3. 缺签名且清单未声明。
  const second = await releaseFixture();
  const secondOutput = join(second.releaseDir, "latest-linux.yml");
  await rewriteFenJueUpdateManifest({
    manifestPath: second.manifestPath,
    outputPath: secondOutput,
    urlPrefix: "http://h/4.0.37/linux-x64",
    packageDir: second.releaseDir,
  });
  await rm(join(second.releaseDir, `${DEB}.sig`));
  const third = await verifyLocalFenJueRelease({
    manifestPath: secondOutput,
    packageDir: second.releaseDir,
    platform: "linux",
    publicKeyPem: second.publicKeyPem,
  });
  // 清单里的声明与 url 一致，不算缺失；失败原因是 .sig 取不到、验签必然不通过。
  expect(third.failures).toEqual([`${DEB}: 用它自己的 .sig 验签失败`]);
});

it("只有可更新的包格式参与旧客户端兼容报告", () => {
  expect(isUpdatablePackage(`http://h/${DEB}`)).toBe(true);
  expect(isUpdatablePackage(`http://h/${APPIMAGE}`)).toBe(true);
  expect(isUpdatablePackage("http://h/Fen%20Jue-4.0.37-mac-arm64.dmg")).toBe(false);
  expect(isUpdatablePackage("http://h/latest-linux.yml")).toBe(false);
});

it("清单改写 --prefer deb：deb 排到最前并成为默认更新文件，旧客户端因此取到 deb 自己的签名", async () => {
  const { releaseDir, manifestPath } = await releaseFixture();
  const outputPath = join(releaseDir, "latest-linux.yml");
  await rewriteFenJueUpdateManifest({
    manifestPath,
    outputPath,
    urlPrefix: "http://h/4.0.38/linux-x64",
    packageDir: releaseDir,
    preferExtension: "deb",
  });
  const manifest = parse(await readFile(outputPath, "utf8"));
  const urls = manifest.files.map((file: { url: string }) => file.url);
  expect(urls[0]).toBe(`http://h/4.0.38/linux-x64/${DEB}`);
  expect(urls.slice(1).sort()).toEqual(
    [
      `http://h/4.0.38/linux-x64/${APPIMAGE}`,
      "http://h/4.0.38/linux-x64/Fen Jue-4.0.37.rpm",
    ].sort(),
  );
  expect(manifest.path).toBe(`http://h/4.0.38/linux-x64/${DEB}`);
  expect(manifest.files[0].fenjueSigUrl).toBe(`http://h/4.0.38/linux-x64/${DEB}.sig`);
  // 不传 --prefer 时保持打包产出的顺序与 path。
  await rewriteFenJueUpdateManifest({
    manifestPath,
    outputPath,
    urlPrefix: "http://h/4.0.38/linux-x64",
    packageDir: releaseDir,
  });
  const untouched = parse(await readFile(outputPath, "utf8"));
  expect(untouched.path).toBe(`http://h/4.0.38/linux-x64/${APPIMAGE}`);
});

it("清单改写 --prefer 指向清单里不存在的格式时命令以非 0 退出，而不是静默保持原顺序", async () => {
  const { releaseDir, manifestPath } = await releaseFixture();
  // 经 CLI 子进程验证：vitest 的模块变换下，把对该导入的调用包进 try/catch 会抛
  // 「rewriteFenjueUpdateManifest is not defined」（与被测逻辑无关），这里同时覆盖命令行参数接线。
  const script = join(import.meta.dirname, "../scripts/fenjue-update-manifest.mjs");
  const run = promisify(execFile);
  const failure = await run(process.execPath, [
    script,
    "--manifest",
    manifestPath,
    "--out",
    join(releaseDir, "latest-linux.yml"),
    "--prefix",
    "http://h/4.0.38/linux-x64",
    "--package-dir",
    releaseDir,
    "--prefer",
    "pacman",
  ]).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as { stderr?: string }).stderr).toContain("没有 .pacman 条目");
});
