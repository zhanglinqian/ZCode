import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { dshVersion } from "./dsh-install.js";
import { publishSelection, readSelection } from "./runtime-selection.js";

type Engine = "codex" | "dsh";
type Binding = NonNullable<Awaited<ReturnType<typeof readSelection>>["external"]>;

async function locate(engine: Engine, directory: string) {
  if (!isAbsolute(directory)) throw Error("Absolute package directory required");
  const name = engine === "dsh" ? "@deepseek-ai/dsh" : "@openai/codex";
  for (const path of [directory, join(directory, "node_modules", name), join(directory, name)]) {
    try {
      const pkg = await realpath(path);
      const manifest = JSON.parse(await readFile(join(pkg, "package.json"), "utf8"));
      if (manifest.name === name && typeof manifest.version === "string")
        return { directory: pkg, version: manifest.version as string };
    } catch {
      /* npm 前缀和包目录层级不同。 */
    }
  }
  throw Error("Package unavailable");
}

export async function discoverExternal(engine: Engine) {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    try {
      const entry = await realpath(join(dir, engine));
      return await locate(engine, dirname(dirname(entry)));
    } catch {
      /* 跳过 shim 和非 npm 入口，发现时不执行程序。 */
    }
  }
  return undefined;
}

async function inspect(engine: Engine, directory: string) {
  const pkg = await locate(engine, directory);
  let path = join(pkg.directory, "lib/bin.js");
  if (engine === "codex") {
    if (!["0.178.0", "0.179.0"].includes(pkg.version)) throw Error("Unsupported Codex");
    const target = process.platform + "-" + process.arch;
    const cpu = process.arch === "arm64" ? "aarch64" : "x86_64";
    const system =
      process.platform === "darwin"
        ? "apple-darwin"
        : process.platform === "win32"
          ? "pc-windows-msvc"
          : "unknown-linux-musl";
    const vendor = await locateVendor(pkg.directory, target, pkg.version);
    path = join(
      vendor,
      "vendor",
      cpu + "-" + system,
      "bin",
      process.platform === "win32" ? "codex.exe" : "codex",
    );
  } else if (pkg.version !== dshVersion) throw Error("Unsupported DSH");
  const entry = await realpath(path);
  if (!(await stat(entry)).isFile()) throw Error("Invalid entry");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(entry)) hash.update(chunk);
  return { ...pkg, entry, digest: hash.digest("hex") };
}

async function locateVendor(pkg: string, target: string, version: string) {
  for (const base of [join(pkg, "node_modules/@openai"), dirname(pkg)]) {
    const path = join(base, "codex-" + target);
    const raw = await readFile(join(path, "package.json"), "utf8").catch(() => undefined);
    if (!raw) continue;
    const manifest = JSON.parse(raw);
    if (manifest.name === "@openai/codex" && manifest.version === version + "-" + target)
      return path;
  }
  throw Error("Platform package unavailable");
}

export async function verifyExternal(engine: Engine, binding: Binding) {
  const actual = await inspect(engine, binding.directory);
  if (
    actual.entry !== binding.entry ||
    actual.digest !== binding.digest ||
    actual.version !== binding.version
  )
    throw Error("External runtime changed");
  return actual;
}

export async function bindExternal(
  root: string,
  engine: Engine,
  expected: number,
  directory: string | null,
  node?: string,
) {
  const before = await readSelection(root, engine);
  if (before.generation !== expected) throw Error("Stale generation");
  const binding = directory === null ? null : await inspect(engine, directory.trim());
  await mkdir(root, { recursive: true });
  if (binding) {
    const home = join(root, "external-probe");
    await mkdir(home, { recursive: true, mode: 0o700 });
    if (engine === "dsh" && !node) throw Error("Node required");
    const { stdout } = await promisify(execFile)(
      engine === "dsh" ? node! : binding.entry,
      engine === "dsh" ? [binding.entry, "--version"] : ["--version"],
      {
        cwd: home,
        timeout: 15000,
        windowsHide: true,
        maxBuffer: 4096,
        env: {
          HOME: home,
          USERPROFILE: home,
          DSH_HOME: join(home, ".dsh"),
          CODEX_HOME: join(home, ".codex"),
          SystemRoot: process.env.SystemRoot,
          PATH:
            process.platform === "win32"
              ? join(process.env.SystemRoot ?? "C:/Windows", "System32")
              : "/usr/bin:/bin",
        },
      },
    );
    if (!stdout.trim().split(/\s+/u).includes(binding.version))
      throw Error("External version mismatch");
    await verifyExternal(engine, binding);
  }
  await publishSelection(root, before, before.current, undefined, engine, binding);
}
