// Fen Jue 发布门禁：签名之后、stage 之前必须通过（本地）；promote 之后做远端复核。
// 远端复核不能放在 seal 之前——候选版本目录在切换前对公网是 404。
//
// 规格见 docs/desktop/fen-jue-product-identity.md「发布门禁」。退出码非 0 = 不得发布。
//
//   本地全量验签（--manifest <发布目录/latest*.yml> --package-dir <发布目录> --platform linux）：
//     清单里每个文件条目，用目录里它自己的 .sig 验包字节；核对 sha512/size 与包一致、
//     fenjueSigUrl 已写入且为绝对 URL。目录里不存在的条目（未发布的 rpm/pacman）跳过并打印。
//   远端复核（--remote <清单 URL>）：每个条目的 fenjueSigUrl 可取，且与 url+".sig" 字节一致，
//     包可取且 Content-Length 与清单 size 一致。
//   旧客户端兼容报告（两种模式都打印，不阻断）：模拟 ≤4.0.36 客户端「取清单第一个后缀匹配
//     条目的 .sig」的取法，指出哪种安装格式会验签失败。它只能发现问题，不能替旧客户端修复。
//
//   --public-key <pem> 可覆盖验签公钥；默认从 packages/desktop/src/main/macSelfUpdate.ts 读取，
//   保证与客户端编入的公钥是同一份。
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "yaml";

const UPDATABLE_EXTENSIONS = [".exe", ".zip", ".deb", ".appimage", ".rpm", ".pkg.tar.zst"];
const LEGACY_CLIENT_EXTENSIONS = {
  win32: [".exe"],
  linux: [".deb", ".appimage", ".rpm", ".pkg.tar.zst"],
  darwin: [".zip"],
};

export function fileNameOfUrl(url) {
  return decodeURIComponent(String(url).split("?")[0].split("/").pop() ?? "");
}

export function isUpdatablePackage(url) {
  const name = fileNameOfUrl(url).toLowerCase();
  return UPDATABLE_EXTENSIONS.some((extension) => name.endsWith(extension));
}

/**
 * 旧客户端（≤4.0.36）会把「清单第一个后缀匹配条目」的 .sig 用于任何实际下载的包。
 * 返回每种可更新格式在旧客户端上的验签结果；signatures 是「文件名 → base64 签名」。
 */
export function reportLegacyClientCompatibility({ files, platform, signatures }) {
  const extensions = LEGACY_CLIENT_EXTENSIONS[platform] ?? [".zip"];
  const legacyEntry = files.find((file) =>
    extensions.some((extension) => fileNameOfUrl(file.url).toLowerCase().endsWith(extension)),
  );
  if (!legacyEntry) return { legacySignatureFile: null, results: [] };
  const legacySignatureFile = `${fileNameOfUrl(legacyEntry.url)}.sig`;
  const legacySignature = signatures[legacySignatureFile];
  const results = files
    .filter((file) => isUpdatablePackage(file.url))
    .map((file) => {
      const ownSignature = signatures[`${fileNameOfUrl(file.url)}.sig`];
      const passed = Boolean(legacySignature) && legacySignature === ownSignature;
      return { fileName: fileNameOfUrl(file.url), passed };
    });
  return { legacySignatureFile, results };
}

export async function loadFenJueUpdatePublicKey(publicKeyPath) {
  if (publicKeyPath) return readFile(publicKeyPath, "utf8");
  const sourcePath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../src/main/macSelfUpdate.ts",
  );
  const match = (await readFile(sourcePath, "utf8")).match(
    /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/,
  );
  if (!match) throw new Error(`${sourcePath} 里找不到验签公钥`);
  return match[0];
}

function formatLegacyReport({ legacySignatureFile, results }, { platform, files }) {
  const lines = legacySignatureFile
    ? [
        `[legacy] ≤4.0.36 客户端固定取 ${legacySignatureFile} 的签名`,
        ...results.map(
          ({ fileName, passed }) =>
            `[legacy]   以 ${fileName} 安装：${passed ? "可升级" : "验签会失败（需手动安装一次）"}`,
        ),
      ]
    : ["[legacy] 清单里没有旧客户端会识别的包条目"];
  const hasAppImage = files.some((file) =>
    fileNameOfUrl(file.url).toLowerCase().endsWith(".appimage"),
  );
  const hasDeb = files.some((file) => fileNameOfUrl(file.url).toLowerCase().endsWith(".deb"));
  if (platform === "linux" && hasAppImage && !hasDeb) {
    lines.push(
      "[migration] Linux 清单只含 AppImage，DebUpdater 不会为既有 deb 安装提供更新；需手动安装一次 AppImage",
    );
  }
  return lines;
}

export async function verifyLocalFenJueRelease({
  manifestPath,
  packageDir,
  platform,
  publicKeyPem,
}) {
  const publicKey = createPublicKey(publicKeyPem);
  const manifest = parse(await readFile(manifestPath, "utf8"));
  const files = manifest.files ?? [];
  if (files.length === 0) throw new Error(`${manifestPath}: 清单没有 files 条目`);
  const failures = [];
  const skipped = [];
  const signatures = {};

  for (const file of files) {
    const fileName = fileNameOfUrl(file.url);
    const filePath = join(packageDir, fileName);
    const bytes = await readFile(filePath).catch(() => null);
    if (!bytes) {
      skipped.push(fileName);
      continue;
    }
    if (!/^https?:\/\//.test(String(file.url))) failures.push(`${fileName}: url 不是绝对地址`);
    if (file.fenjueSigUrl !== `${file.url}.sig`) {
      failures.push(`${fileName}: fenjueSigUrl 缺失或与 url 不一致`);
    }
    if (file.size !== bytes.length) failures.push(`${fileName}: size 与包不一致`);
    const sha512 = createHash("sha512").update(bytes).digest("base64");
    if (file.sha512 !== sha512) failures.push(`${fileName}: sha512 与包不一致`);
    const signatureBase64 = await readFile(`${filePath}.sig`, "utf8")
      .then((content) => content.trim())
      .catch(() => "");
    signatures[`${fileName}.sig`] = signatureBase64;
    let verified = false;
    try {
      // Ed25519 是纯消息签名（无预摘要），算法参数必须传 null。
      verified = verify(null, bytes, { key: publicKey }, Buffer.from(signatureBase64, "base64"));
    } catch {
      verified = false;
    }
    if (!verified) failures.push(`${fileName}: 用它自己的 .sig 验签失败`);
  }

  const legacy = reportLegacyClientCompatibility({ files, platform, signatures });
  return { failures, skipped, legacyLines: formatLegacyReport(legacy, { files, platform }) };
}

export async function verifyRemoteFenJueRelease({ manifestUrl, platform }) {
  // 取不到时返回错误文字而不是抛出：一个条目缺签名不应掩盖其余条目的核对结果。
  const text = async (url) => {
    try {
      const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(60_000) });
      if (!response.ok) return { ok: false, body: `HTTP ${response.status}` };
      return { ok: true, body: await response.text() };
    } catch (error) {
      return { ok: false, body: error instanceof Error ? error.message : String(error) };
    }
  };
  const manifestText = await text(manifestUrl);
  if (!manifestText.ok) throw new Error(`${manifestUrl}: 清单取不到（${manifestText.body}）`);
  const files = parse(manifestText.body)?.files ?? [];
  if (files.length === 0) throw new Error(`${manifestUrl}: 清单没有 files 条目`);
  const failures = [];
  const signatures = {};
  // 只核对参与更新的包格式：dmg 等条目历来列在清单里但不上传，本地门禁同样跳过它们。
  const updatable = files.filter((file) => isUpdatablePackage(file.url));
  if (updatable.length === 0) throw new Error(`${manifestUrl}: 清单没有可更新的包条目`);
  for (const file of updatable) {
    const fileName = fileNameOfUrl(file.url);
    if (file.fenjueSigUrl !== `${file.url}.sig`) {
      failures.push(`${fileName}: fenjueSigUrl 缺失或与 url 不一致`);
    }
    const [declared, derived] = await Promise.all([
      text(file.fenjueSigUrl ?? `${file.url}.sig`),
      text(`${file.url}.sig`),
    ]);
    if (!declared.ok || !derived.ok || declared.body.trim() !== derived.body.trim()) {
      failures.push(
        `${fileName}: fenjueSigUrl 与 url.sig 不一致或取不到（${declared.ok ? "已取到" : declared.body} / ${derived.ok ? "已取到" : derived.body}）`,
      );
    }
    signatures[`${fileName}.sig`] = declared.ok ? declared.body.trim() : "";
    if (file.size != null) {
      const response = await fetch(file.url, {
        method: "HEAD",
        cache: "no-store",
        signal: AbortSignal.timeout(60_000),
      }).catch(() => null);
      const length = Number(response?.headers.get("content-length"));
      if (!response?.ok || length !== file.size) {
        failures.push(
          `${fileName}: 包取不到或 Content-Length(${length}) 与清单 size(${file.size}) 不一致`,
        );
      }
    }
  }
  const legacy = reportLegacyClientCompatibility({ files, platform, signatures });
  return { failures, skipped: [], legacyLines: formatLegacyReport(legacy, { files, platform }) };
}

async function main(argv) {
  const options = Object.fromEntries(
    argv.flatMap((argument, index) =>
      argument.startsWith("--") ? [[argument.slice(2), argv[index + 1]]] : [],
    ),
  );
  const platform = options.platform ?? process.platform;
  const result = options.remote
    ? await verifyRemoteFenJueRelease({ manifestUrl: options.remote, platform })
    : await verifyLocalFenJueRelease({
        manifestPath: options.manifest,
        packageDir: options["package-dir"],
        platform,
        publicKeyPem: await loadFenJueUpdatePublicKey(options["public-key"]),
      });
  for (const line of result.legacyLines) console.log(line);
  if (result.skipped.length > 0) {
    console.log(
      `[gate] 目录里不存在、已跳过的条目（确认它们不参与更新）: ${result.skipped.join(", ")}`,
    );
  }
  if (result.failures.length > 0) {
    for (const failure of result.failures) console.error(`[gate] FAIL ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("[gate] ok");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2)).catch((error) => {
    console.error(`[gate] FAIL ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
