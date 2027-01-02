import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  linuxReleasePaths,
  linuxReleaseStatus,
  readLinuxReleaseAttempt,
  readOptional,
  writeRecord,
} from "./fenjue-release-linux-execution.mjs";

const platform = "linux-x64";
const leaf = "latest-linux.yml";
const deadlineEnv = "FENJUE_RELEASE_DEADLINE_AT";
const digestPattern = /^[a-f0-9]{64}$/;

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const safeLeaf = (name) =>
  typeof name === "string" &&
  name !== "." &&
  !name.includes("..") &&
  !name.includes("/") &&
  !name.includes("\\") &&
  Array.from(name).every(
    (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
  ) &&
  name.length > 0;

async function signedState(stem, version, channel) {
  const raw = await readFile(`${stem}.json`);
  const sig = await readFile(`${stem}.sig`);
  const manifest = JSON.parse(raw);
  const { files } = manifest;
  if (
    sig.length !== 64 ||
    manifest.platform !== platform ||
    manifest.version !== version ||
    manifest.channel !== channel ||
    (manifest.product ?? "fenjue") !== "fenjue" ||
    manifest.handoff ||
    !Array.isArray(files) ||
    files.length === 0 ||
    new Set(files.map(({ path }) => path)).size !== files.length ||
    files.some(
      ({ path, size, sha256 }) =>
        !safeLeaf(path) || !Number.isSafeInteger(size) || size <= 0 || !digestPattern.test(sha256),
    )
  ) {
    throw new Error("invalid Linux signed manifest identity or inventory");
  }
  const apps = files.filter(({ path }) => /\.appimage$/i.test(path));
  const allowed =
    apps.length === 1 &&
    new Set([leaf, "SHA512SUMS", apps[0].path, `${apps[0].path}.sig`, `${apps[0].path}.blockmap`]);
  if (
    !allowed ||
    ![leaf, "SHA512SUMS", `${apps[0].path}.sig`].every((name) =>
      files.some(({ path }) => path === name),
    ) ||
    files.some(({ path }) => !allowed.has(path))
  )
    throw new Error("Linux manifest must contain an AppImage-only release");
  return { candidate: { id: digest(raw), signature: digest(sig) }, files };
}

async function verifyFiles(dir, files) {
  if (!(await lstat(dir)).isDirectory() || (await readdir(dir)).length !== files.length) {
    throw new Error("Linux release inventory changed");
  }
  for (const item of files) {
    const path = join(dir, item.path);
    const info = await lstat(path);
    if (!info.isFile() || info.size !== item.size)
      throw new Error(`Linux release file changed: ${item.path}`);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    if (hash.digest("hex") !== item.sha256)
      throw new Error(`Linux release digest changed: ${item.path}`);
  }
}

async function command(file, args, { capture = false } = {}) {
  const child = spawn(file, args, { stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"] });
  let output = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  if (code !== 0)
    throw Object.assign(
      new Error(`${args.includes("upload") ? "upload" : file} exited with ${code}`),
      { exitCode: code ?? 1 },
    );
  return output.trim();
}

async function prepare(
  { version, expected, updateKey, publicRoot },
  { base, source, release, state, stem },
) {
  if ((await readOptional(`${stem}.json`)) || (await readOptional(`${stem}.sig`))) {
    throw new Error("Linux publisher state already exists; refusing to stage again");
  }
  const { parse } = await import("yaml");
  const sourceManifest = join(source, leaf);
  const manifest = parse(await readFile(sourceManifest, "utf8"));
  const name = decodeURIComponent(String(manifest.files?.[0]?.url).split("/").at(-1));
  if (
    manifest.version !== version ||
    manifest.files?.length !== 1 ||
    !safeLeaf(name) ||
    !/\.appimage$/i.test(name)
  ) {
    throw new Error("expected a single AppImage in the pinned Linux build manifest");
  }
  await mkdir(release);
  await mkdir(state, { recursive: true });
  const dist = join(base, "dist");
  await mkdir(dist, { recursive: true });
  await copyFile(join(source, name), join(release, name));
  try {
    await copyFile(join(source, `${name}.blockmap`), join(release, `${name}.blockmap`));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const desktop = "packages/desktop/scripts";
  await command(
    process.execPath,
    [join(desktop, "sign-fenjue-update.mjs"), join(release, name), updateKey],
    { capture: true },
  );
  await command(process.execPath, [
    join(desktop, "fenjue-update-manifest.mjs"),
    "--manifest",
    sourceManifest,
    "--out",
    join(release, leaf),
    "--prefix",
    new URL(`${version}/${platform}/`, publicRoot).href,
    "--package-dir",
    release,
  ]);
  await copyFile(sourceManifest, join(dist, leaf));
  await command(process.execPath, [
    join(desktop, "verify-fenjue-release.mjs"),
    "--manifest",
    join(release, leaf),
    "--package-dir",
    release,
    "--platform",
    "linux",
  ]);
  const names = (await readdir(release)).sort().map((name) => join(release, name));
  const sums = await command("shasum", ["-a", "512", "--", ...names], { capture: true });
  await writeFile(join(release, "SHA512SUMS"), `${sums.replaceAll(`${release}/`, "")}\n`, {
    flag: "wx",
  });
  await writeFile(join(state, "EXPECTED"), `${expected}\n`, { flag: "wx" });
}

async function publish([
  version,
  channel,
  expected,
  updateKey,
  certDir,
  endpoint,
  publicRoot,
  runId,
  attemptArg,
]) {
  const attempt = Number(attemptArg);
  const dirs = linuxReleasePaths(version);
  const entry = await readLinuxReleaseAttempt(dirs.execution, version, attempt);
  const env = process.env;
  const cli = env.FENJUE_RELEASE_PUBLISHER_BIN;
  const hook = env.FENJUE_RELEASE_UPLOAD_SCRIPT;
  const node = env.FENJUE_RELEASE_UPLOAD_NODE;
  if (
    !entry ||
    entry.record.runId !== runId ||
    entry.record.channel !== channel ||
    entry.record.phase !== "preparing" ||
    entry.record.deadline !== Date.parse(env[deadlineEnv]) ||
    env.FENJUE_RELEASE_REQUIRE_P2P !== "1" ||
    !cli ||
    !hook ||
    !node
  ) {
    throw new Error("Linux publishing requires its admitted strict P2P supervisor");
  }
  const record = entry.record;
  const recordPath = join(dirs.execution, String(attempt), "record.json");
  const phase = async (name) => {
    record.phase = name;
    await writeRecord(recordPath, record);
  };
  const flags = [
    "-endpoint",
    endpoint,
    "-ca",
    join(certDir, "ca.pem"),
    "-cert",
    join(certDir, "rog9-upload.pem"),
    "-key",
    join(certDir, "rog9-upload.key"),
    "-state",
    dirs.state,
  ];
  const target = [platform, version];
  const verifyHead = async () => {
    if (
      (await command("git", ["rev-parse", "HEAD"], { capture: true })) !== record.head ||
      Date.now() >= record.deadline
    ) {
      throw new Error("Linux source HEAD or release deadline changed");
    }
  };
  await verifyHead();
  if (attempt === 1) {
    await prepare({ version, expected, updateKey, publicRoot }, dirs);
    await verifyHead();
    await phase("staging");
    const candidateId = await command(
      cli,
      [
        ...flags,
        "-release-key",
        join(certDir, "manifest-private.pem"),
        "stage",
        "-channel",
        channel,
        ...target,
        dirs.release,
      ],
      { capture: true },
    );
    const { candidate } = await signedState(dirs.stem, version, channel);
    if (candidateId !== candidate.id) throw new Error("Linux stage returned a different candidate");
    record.candidate = candidate;
  } else {
    const original = (await readLinuxReleaseAttempt(dirs.execution, version, 1)).record.candidate;
    const { candidate, files } = await signedState(dirs.stem, version, channel);
    if (candidate.id !== original.id || candidate.signature !== original.signature) {
      throw new Error("original signed Linux manifest changed");
    }
    await verifyFiles(dirs.release, files);
    // 服务端用原始签名验证候选。实际分片 offset 由 Go upload 重新读取。
    const progress = JSON.parse(
      await command(cli, [...flags, "progress", ...target], { capture: true }),
    );
    if (
      progress.ready !== true ||
      progress.platform !== platform ||
      progress.version !== version ||
      progress.filesTotal !== files.length
    ) {
      throw new Error("original Linux candidate is unavailable");
    }
    record.candidate = candidate;
  }
  await verifyHead();
  await phase("uploading");
  await command(node, [hook, ...flags, "upload", ...target, dirs.release]);
  await verifyHead();
  await phase("sealing");
  await command(cli, [...flags, "seal", ...target]);
  await phase("sealed");
  console.log(`[release] sealed ${platform} ${version} (${channel})`);
}

function linuxFilesDigest(version, files) {
  // 对齐 Go sealInventory。焚诀生产桶的 Prefix 为空，物理键直接从版本目录开始。
  const inventory = files.map(({ path, size, sha256 }) => ({
    path,
    key: `${version}/${platform}/${path}`,
    size,
    sha256,
  }));
  inventory.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const encoded = JSON.stringify(inventory).replace(
    /[<>&\u2028\u2029]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return digest(encoded);
}

export async function probeLinuxSeal(version, channel, base) {
  const { stem } = linuxReleasePaths(version);
  if (!(await readOptional(`${stem}.json`)))
    return { exists: false, sealed: false, reason: "no state", fileCount: 0 };
  try {
    const { candidate, files } = await signedState(stem, version, channel);
    const options = { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20_000) };
    const response = await fetch(new URL(".sealed.json", base), options);
    if (!response.ok) throw new Error(`Linux seal marker HTTP ${response.status}`);
    const marker = await response.json();
    if (
      marker.manifestId !== candidate.id ||
      marker.platform !== platform ||
      marker.version !== version ||
      (marker.product || "fenjue") !== "fenjue" ||
      marker.channel !== channel
    )
      throw new Error("Linux seal marker does not match signed state");
    if (marker.filesDigest !== linuxFilesDigest(version, files)) {
      throw new Error("Linux seal marker inventory digest does not match signed state");
    }
    for (const { path, size } of files) {
      const object = await fetch(new URL(encodeURIComponent(path), base), {
        ...options,
        headers: { Range: "bytes=0-0" },
      });
      await object.body?.cancel();
      if (object.status !== 206 || object.headers.get("content-range") !== `bytes 0-0/${size}`) {
        throw new Error(`Linux sealed object range/size mismatch: ${path}`);
      }
    }
    return { exists: true, sealed: true, reason: "", fileCount: files.length };
  } catch (error) {
    return { exists: true, sealed: false, reason: error.message, fileCount: 0 };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, ...args] = process.argv.slice(2);
  try {
    if (mode === "status")
      console.log(JSON.stringify(await linuxReleaseStatus(args[0], args[1], Number(args[2]))));
    else if (mode === "verify-seal") console.log(JSON.stringify(await probeLinuxSeal(...args)));
    else if (mode === "publish") await publish(args);
    else throw new Error("expected status, publish or verify-seal");
  } catch (error) {
    console.error(`[release-linux] ${error.message}`);
    process.exitCode = error.exitCode ?? 1;
  }
}
