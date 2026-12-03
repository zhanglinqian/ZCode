import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  access,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { downloadPrebuiltArchive } from "./prebuilt-binary-download.mjs";
import { getTargetPlatform } from "../packages/desktop/scripts/target-platform.mjs";
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../packages/desktop/package.json", import.meta.url));
const tar = require("tar");
export const CODEX_TARGETS = Object.freeze({
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
});
export async function hashFile(file, algorithm = "sha256", encoding = "hex") {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest(encoding);
}
async function listFiles(root, prefix = "") {
  const result = [];
  for (const entry of await readdir(join(root, prefix), {
    withFileTypes: true,
  })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) result.push(...(await listFiles(root, relative)));
    else if (entry.isFile()) result.push(relative);
    else throw Error("Codex runtime must not contain links or special files");
  }
  return result.sort();
}
export async function verifyCodexBundle(root, { version, target }) {
  const manifest = JSON.parse(await readFile(join(root, "codex-runtime.json"), "utf8"));
  if (
    manifest.schemaVersion !== 1 ||
    manifest.version !== version ||
    manifest.target !== target ||
    !Array.isArray(manifest.files)
  )
    throw Error("Codex bundle manifest mismatch");
  const entry = target.startsWith("win32-") ? "bin/codex.exe" : "bin/codex";
  if (manifest.entry !== entry || !manifest.files.some((file) => file.path === "LICENSE"))
    throw Error("Codex entry or license missing");
  const expectedFiles = manifest.files.map((file) => file.path).sort();
  const actualFiles = (await listFiles(root)).filter((file) => file !== "codex-runtime.json");
  if (JSON.stringify(expectedFiles) !== JSON.stringify(actualFiles))
    throw Error("Codex bundle file inventory mismatch");
  for (const file of manifest.files) {
    if (
      !/^[\w./-]+$/.test(file.path) ||
      file.path.split("/").includes("..") ||
      file.path.startsWith("/")
    )
      throw Error("Unsafe Codex manifest path");
    if ((await hashFile(join(root, file.path))) !== file.sha256)
      throw Error(`Codex bundle checksum mismatch: ${file.path}`);
  }
  await access(join(root, entry), target.startsWith("win32-") ? constants.F_OK : constants.X_OK);
  await access(join(root, "codex-path", target.startsWith("win32-") ? "rg.exe" : "rg"));
  if (!(await stat(join(root, "codex-path"))).isDirectory())
    throw Error("Codex helper path missing");
  return manifest;
}
async function archiveFor(artifact, cacheDir, download) {
  if (
    !artifact ||
    !artifact.url.startsWith("https://registry.npmjs.org/@openai/codex/-/") ||
    !/^sha512-[A-Za-z0-9+/]+=*$/.test(artifact.integrity)
  )
    throw Error("Invalid locked Codex artifact");
  const file = join(
    cacheDir,
    createHash("sha256").update(artifact.integrity).digest("hex") + ".tgz",
  );
  const matches = async (path) =>
    `sha512-${await hashFile(path, "sha512", "base64")}` === artifact.integrity;
  try {
    if (await matches(file)) return file;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = `${file}.${process.pid}.partial`;
  try {
    await download(artifact.url, temporary);
    if (!(await matches(temporary))) throw Error("Codex archive integrity mismatch");
    await rename(temporary, file);
    return file;
  } finally {
    await rm(temporary, { force: true });
  }
}
async function extract(archive, destination) {
  await mkdir(destination, { recursive: true });
  await tar.x({
    file: archive,
    cwd: destination,
    strict: true,
    preservePaths: false,
    filter: (path, entry) => {
      if (
        !path.startsWith("package/") ||
        path.split("/").includes("..") ||
        !["File", "Directory"].includes(entry.type)
      )
        throw Error("Unsafe Codex archive member");
      return true;
    },
  });
}
export async function prepareCodexRuntime({
  platform = process.platform,
  arch = process.arch,
  lock,
  cacheDir = join(repoRoot, ".zcode-runtime", "codex-cache"),
  destination = join(
    repoRoot,
    "packages",
    "desktop",
    "bundled-tools",
    `${platform}-${arch}`,
    "codex",
  ),
  licenseFile = join(repoRoot, "scripts", "licenses", "codex-LICENSE"),
  download = downloadPrebuiltArchive,
} = {}) {
  lock ??= JSON.parse(await readFile(join(repoRoot, "scripts", "codex-runtime-lock.json"), "utf8"));
  const target = `${platform}-${arch}`,
    triple = CODEX_TARGETS[target];
  if (
    !triple ||
    lock.schemaVersion !== 1 ||
    lock.license !== "Apache-2.0" ||
    !lock.artifacts[target]
  )
    throw Error("Unsupported or invalid Codex runtime target");
  try {
    return await verifyCodexBundle(destination, {
      version: lock.version,
      target,
    });
  } catch (error) {
    if (
      !["ENOENT"].includes(error.code) &&
      !(error instanceof SyntaxError) &&
      !/Codex/.test(error.message)
    )
      throw error;
  }
  await mkdir(cacheDir, { recursive: true });
  await mkdir(dirname(destination), { recursive: true });
  const stage = await mkdtemp(join(dirname(destination), ".codex-stage-"));
  const backup = destination + `.backup-${process.pid}`;
  let movedOld = false;
  try {
    const archive = await archiveFor(lock.artifacts[target], cacheDir, download);
    if ((await hashFile(licenseFile)) !== lock.licenseSource?.sha256)
      throw Error("Codex license checksum mismatch");
    await extract(archive, join(stage, "platform"));
    const vendor = join(stage, "platform", "package", "vendor", triple);
    const output = join(stage, "ready");
    await cp(vendor, output, { recursive: true, errorOnExist: true });
    await cp(licenseFile, join(output, "LICENSE"));
    const entry = platform === "win32" ? "bin/codex.exe" : "bin/codex";
    if (platform !== "win32") {
      await chmod(join(output, entry), 0o755);
      await chmod(join(output, "codex-path", "rg"), 0o755);
    }
    const files = await Promise.all(
      (await listFiles(output)).map(async (path) => ({
        path,
        sha256: await hashFile(join(output, path)),
      })),
    );
    const manifest = {
      schemaVersion: 1,
      version: lock.version,
      target,
      entry,
      files,
    };
    await writeFile(join(output, "codex-runtime.json"), JSON.stringify(manifest, null, 2) + "\n");
    await verifyCodexBundle(output, { version: lock.version, target });
    try {
      await rename(destination, backup);
      movedOld = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      await rename(output, destination);
    } catch (error) {
      if (movedOld) await rename(backup, destination);
      throw error;
    }
    if (movedOld) await rm(backup, { recursive: true });
    return manifest;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = getTargetPlatform();
  const cacheArgument = process.argv.find((value) => value.startsWith("--cache-dir="));
  const manifest = await prepareCodexRuntime({
    platform: target.os,
    arch: target.arch,
    ...(cacheArgument ? { cacheDir: resolve(cacheArgument.slice("--cache-dir=".length)) } : {}),
  });
  console.log(
    `Codex ${manifest.version} staged for ${manifest.target} (${manifest.files.length} files)`,
  );
}
