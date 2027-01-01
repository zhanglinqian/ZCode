import { createHash, createPrivateKey, sign } from "node:crypto";
import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
import { createReadStream, existsSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve, basename } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
export async function indexApk(path) {
  const table = Array.from({ length: 256 }, (_, i) =>
    createHash("sha256")
      .update(`fenjue-apk-chunk-v1:${i}`)
      .digest()
      .readUInt32BE(),
  );
  const buffer = Buffer.alloc(262144),
    chunks = [];
  let gear = 0,
    length = 0,
    offset = 0;
  const finish = () => {
    chunks.push({
      offset,
      size: length,
      sha256: sha(buffer.subarray(0, length)),
    });
    offset += length;
    length = 0;
    gear = 0;
  };
  for await (const bytes of createReadStream(path))
    for (const byte of bytes) {
      buffer[length++] = byte;
      gear = (gear * 2 + table[byte]) >>> 0;
      if (length >= 16384 && ((gear & 65535) === 0 || length === 262144))
        finish();
    }
  if (length) finish();
  return chunks;
}
export async function createManifest(apk, metadata, url) {
  const bytes = await readFile(apk);
  if (
    !Number.isInteger(metadata.versionCode) ||
    metadata.versionCode <= 0 ||
    bytes.length === 0 ||
    bytes.length > 512 * 1024 * 1024 ||
    !["http:", "https:"].includes(new URL(url).protocol)
  )
    throw Error("Invalid APK release metadata");
  return {
    schemaVersion: 1,
    algorithm: "gear32-v1",
    ...metadata,
    url,
    size: bytes.length,
    sha256: sha(bytes),
    chunks: await indexApk(apk),
  };
}
export function signManifest(manifest, key) {
  const bytes = Buffer.from(JSON.stringify(manifest) + "\n");
  return { bytes, signature: sign(null, bytes, key).toString("base64") };
}
function resolveAndroidBuildTools() {
  const configured = process.env.FENJUE_ANDROID_BUILD_TOOLS;
  if (configured) return configured;
  const sdk = process.env.ANDROID_HOME || join(homedir(), "Library/Android/sdk");
  const root = join(sdk, "build-tools");
  const preferred = join(root, "36.1.0");
  if (existsSync(join(preferred, "aapt")) && existsSync(join(preferred, "apksigner"))) return preferred;
  // 不同构建机的 build-tools 次版本不完全一致（WSL 为 36.0.0），缺默认目录时选本机最新可用版本。
  const available = existsSync(root)
    ? readdirSync(root)
        .filter((name) => existsSync(join(root, name, "aapt")) && existsSync(join(root, name, "apksigner")))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    : [];
  return available[0] ? join(root, available[0]) : preferred;
}

async function main() {
  const [apkArg, baseArg, outputArg] = process.argv.slice(2);
  if (!apkArg || !baseArg || !outputArg)
    throw Error(
      "Usage: mobile_update_release.mjs <signed-apk> <immutable-platform-url/> <output-directory>",
    );
  const apk = resolve(apkArg),
    output = resolve(outputArg),
    base = new URL(baseArg.endsWith("/") ? baseArg : baseArg + "/");
  const tools = resolveAndroidBuildTools();
  const badging = execFileSync(join(tools, "aapt"), ["dump", "badging", apk], {
    encoding: "utf8",
  });
  const match = badging.match(
    /package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/,
  );
  if (!match) throw Error("Cannot read APK identity");
  execFileSync(join(tools, "apksigner"), ["verify", apk]);
  const manifest = await createManifest(
    apk,
    { packageName: match[1], versionCode: Number(match[2]), version: match[3] },
    new URL(basename(apk), base).toString(),
  );
  const keyPath =
    process.env.FENJUE_UPDATE_SIGNING_KEY ||
    join(homedir(), ".workbuddy/secrets/fenjue-update-ed25519.md");
  const keyMaterial = await readFile(keyPath, "utf8");
  const pem = keyMaterial.match(
    /-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/,
  )?.[0];
  if (!pem) throw Error("Release signing key unavailable");
  const signed = signManifest(manifest, createPrivateKey(pem));
  await mkdir(output, { recursive: true });
  if (resolve(output, basename(apk)) !== apk)
    await copyFile(apk, join(output, basename(apk)));
  await mkdir(join(output, "signatures"), { recursive: true });
  await writeFile(
    join(output, "signatures", sha(signed.bytes) + ".sig"),
    signed.signature,
  );
  await writeFile(join(output, "latest.json"), signed.bytes);
  await writeFile(join(output, "latest.json.sig"), signed.signature);
  await writeFile(
    join(output, basename(apk) + ".sha256"),
    manifest.sha256 + "  " + basename(apk) + "\n",
  );
  console.log(
    JSON.stringify({
      version: manifest.version,
      versionCode: manifest.versionCode,
      size: manifest.size,
      chunks: manifest.chunks.length,
    }),
  );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  await main();
