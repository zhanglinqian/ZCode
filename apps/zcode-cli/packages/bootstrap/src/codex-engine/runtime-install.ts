import type { Source } from "./engine-source.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { readLive } from "./model-catalog.js";
import { downloadCodexArchive } from "./runtime-archive.js";
import { publishSelection, readSelection, runtimeStore } from "./runtime-selection.js";
import { codexProcessEnv, resolveBundle } from "./runtime.js";

const run = promisify(execFile);
const tar =
  process.platform === "win32"
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "/usr/bin/tar";

export function validateArchiveList(list: string) {
  const seen = new Set<string>();
  let bytes = 0;
  for (const line of list.trimEnd().split(/\r?\n/u)) {
    // bsdtar 和 GNU tar 的所有者列不同。仅接受普通文件，拒绝链接和平台路径别名。
    const match =
      /^-[rwx-]{9}\s+([0-9]+\s+[0-9]+\s+[0-9]+|[0-9]+\/[0-9]+)\s+(\d+)\s+(?:[A-Za-z]{3}\s+\d+\s+[\d:]+|[\d-]+\s+[\d:]+)\s+(package\/[A-Za-z0-9_.+/-]+)$/u.exec(
        line,
      );
    if (!match) throw new Error("Invalid Codex archive entry");
    const path = match[3]!.toLowerCase();
    bytes += Number(match[2]);
    if (
      seen.has(path) ||
      seen.size >= 4096 ||
      bytes > 1024 ** 3 ||
      path
        .split("/")
        .some(
          (part) =>
            !part || part.endsWith(".") || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/u.test(part),
        )
    )
      throw new Error("Unsafe Codex archive");
    seen.add(path);
  }
}

async function inventory(root: string) {
  const files = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw new Error("Invalid Codex file");
    const path = join(entry.parentPath, entry.name);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    files.push({
      path: path.slice(root.length + 1).replaceAll("\\", "/"),
      sha256: hash.digest("hex"),
    });
  }
  return files;
}

async function unpack(archive: string, license: Buffer, version: string) {
  const stage = dirname(archive);
  const target = process.platform + "-" + process.arch;
  const options = {
    windowsHide: true,
    timeout: 90000,
    env: { ...process.env, LC_ALL: "C", TAR_OPTIONS: "" },
  };
  const { stdout } = await run(tar, ["--numeric-owner", "-tvzf", archive], options);
  validateArchiveList(stdout);
  const extracted = join(stage, "extracted");
  await mkdir(extracted);
  await run(
    tar,
    ["--no-same-owner", "--no-same-permissions", "-xzf", archive, "-C", extracted],
    options,
  );
  const pkg = join(extracted, "package");
  z.object({
    name: z.literal("@openai/codex"),
    version: z.literal(version + "-" + target),
    license: z.literal("Apache-2.0"),
  }).parse(JSON.parse(await readFile(join(pkg, "package.json"), "utf8")));
  const cpu = process.arch === "arm64" ? "aarch64" : "x86_64";
  const system =
    process.platform === "darwin"
      ? "apple-darwin"
      : process.platform === "win32"
        ? "pc-windows-msvc"
        : "unknown-linux-musl";
  const root = join(stage, "runtime");
  await rename(join(pkg, "vendor", cpu + "-" + system), root);
  await writeFile(join(root, "LICENSE"), license, { flag: "wx" });
  const entry = process.platform === "win32" ? "bin/codex.exe" : "bin/codex";
  if (process.platform !== "win32") {
    await chmod(join(root, entry), 0o755);
    await chmod(join(root, "codex-path", "rg"), 0o755);
  }
  const files = await inventory(root);
  await writeFile(
    join(root, "codex-runtime.json"),
    JSON.stringify({ schemaVersion: 1, version, target, entry, files }),
    { flag: "wx" },
  );
  await unlink(archive);
  await rm(extracted, { recursive: true });
  return root;
}

function desktopBundle() {
  const bundle = process.env.ZCODE_CODEX_BUNDLE_ROOT?.trim();
  if (
    (!bundle && !process.env.ZCODE_CODEX_LICENSE_PATH?.trim()) ||
    (!process.env.ZCODE_CODEX_LICENSE_PATH?.trim() && process.env.ZCODE_CODEX_BIN?.trim())
  )
    throw new Error("Desktop management required");
  return bundle;
}

async function probe(root: string, checkFiles = false) {
  const runtime = await resolveBundle(root);
  const manifest = z
    .object({
      version: z.string(),
      files: z.array(z.object({ path: z.string(), sha256: z.string() })),
    })
    .parse(JSON.parse(await readFile(join(root, "codex-runtime.json"), "utf8")));
  if (checkFiles) {
    const expected = new Map(manifest.files.map((file) => [file.path, file.sha256]));
    for (const file of await inventory(root)) {
      if (file.path === "codex-runtime.json") continue;
      if (expected.get(file.path) !== file.sha256)
        throw new Error("Codex runtime integrity mismatch");
      expected.delete(file.path);
    }
    if (expected.size) throw new Error("Codex runtime integrity mismatch");
  }
  const { stdout } = await run(runtime.executable, ["--version"], {
    env: codexProcessEnv(runtime),
    timeout: 5000,
    windowsHide: true,
  });

  if (
    stdout.trim().replace(/^codex(?:-cli)?\s+/iu, "") !== manifest.version ||
    !(await readLive(runtime, 15000, undefined))
  )
    throw new Error("Incompatible Codex runtime");
}

export async function installCodexRuntime(
  version: string,
  signal?: AbortSignal,
  expected?: number,
  receipt?: string,
  source?: Source,
) {
  const bundle = desktopBundle();
  const standalone = process.env.ZCODE_CODEX_LICENSE_PATH?.trim();
  if (!standalone) await resolveBundle(bundle!);
  const license = await readFile(standalone || join(bundle!, "LICENSE"));
  // npm 平台归档不含许可。只接受已逐版对照官方标签的独立许可文本。
  // 2026-12-28：0.180.0 官方 rust-v0.180.0/LICENSE 摘要与既有白名单一致，随检查更新放行。
  if (
    standalone &&
    (!["0.171.0-alpha.13.2", "0.178.0", "0.179.0", "0.180.0"].includes(version) ||
      createHash("sha256").update(license).digest("hex") !==
        "d17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc")
  )
    throw new Error("Unverified Codex license");
  const store = runtimeStore();
  await mkdir(store, { recursive: true, mode: 0o700 });
  const before = await readSelection(store);
  if (expected !== undefined && before.generation !== expected)
    throw new Error("Stale Codex selection");
  const archive = await downloadCodexArchive(version, store, { signal, source });
  const stage = dirname(archive);
  try {
    const root = await unpack(archive, license, version);
    signal?.throwIfAborted();
    await probe(root);
    signal?.throwIfAborted();
    await publishSelection(store, before, basename(stage), receipt);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

export async function rollbackCodexRuntime(expected?: number, receipt?: string) {
  const bundle = desktopBundle();
  const store = runtimeStore();
  const before = await readSelection(store);
  if (expected !== undefined && before.generation !== expected)
    throw new Error("Stale Codex selection");
  if (!before.generation || (!before.previous && !bundle))
    throw new Error("No previous Codex runtime");
  await probe(
    before.previous ? join(store, before.previous, "runtime") : bundle!,
    before.previous !== null,
  );
  await publishSelection(store, before, before.previous, receipt);
}
