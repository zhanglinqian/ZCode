import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { compatibleNode, releaseFiles } from "./dsh-release.js";
import {
  boundedBody,
  mirror,
  readSource,
  sourceFetch,
  withSource,
  type Source,
} from "./engine-source.js";

const run = promisify(execFile);
export const dshVersion = "0.3.0-rc.4";
type File = ReturnType<typeof releaseFiles>[number];
async function fetchArchive(file: File, source: Source, root: string, signal: AbortSignal) {
  const { name, version, integrity } = file;
  const filename = name.split("/").at(-1) + "-" + version + ".tgz";
  return withSource(source, async (base) => {
    signal.throwIfAborted();
    const cdn =
      base === mirror && source.mode !== "custom"
        ? "https://cdn.npmmirror.com/packages/" +
          name.replace("@", "%40") +
          "/" +
          version +
          "/" +
          filename
        : undefined;
    const response = await sourceFetch(
      base + name + "/-/" + filename,
      { signal: AbortSignal.any([signal, AbortSignal.timeout(240000)]) },
      cdn,
    );
    const archive = join(await mkdtemp(join(root, "download-")), "package.tgz");
    const hash = createHash("sha512");
    async function* bytes() {
      for await (const chunk of boundedBody(response, 256 * 1024 * 1024)) {
        hash.update(chunk);
        yield chunk;
      }
    }
    await pipeline(bytes(), createWriteStream(archive, { flags: "wx", mode: 0o600 }), { signal });
    if ("sha512-" + hash.digest("base64") !== integrity)
      throw Error("DSH integrity mismatch: " + name);
    return archive;
  });
}

// 只准备候选。未通过平台验收前不发布选择，不运行任意依赖的安装脚本。
export async function stageDsh(node: string, parent: string, signal?: AbortSignal) {
  if (!isAbsolute(node) || !isAbsolute(parent)) throw Error("Absolute paths required");
  const files = releaseFiles(process.platform + "-" + process.arch);
  const source = await readSource();
  const root = await mkdtemp(join(parent, "dsh-"));
  const temp = await mkdtemp(join(parent, ".dsh-"));
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const env = {
    HOME: temp,
    USERPROFILE: temp,
    DSH_HOME: join(temp, "home"),
    SystemRoot: process.env.SystemRoot,
    PATH:
      process.platform === "win32"
        ? join(process.env.SystemRoot ?? "C:\\Windows", "System32")
        : "/usr/bin:/bin",
  };
  const options = { cwd: temp, env, signal: active, windowsHide: true, timeout: 60000 };
  const tar = process.platform === "win32" ? join(env.PATH, "tar.exe") : "/usr/bin/tar";
  try {
    const nodeVersion = (await run(node, ["--version"], options)).stdout.trim();
    if (!compatibleNode(nodeVersion)) throw Error("Unsupported Node version");
    const archives = new Map<string, Promise<string>>();
    const queue = [...files];
    const ready = new Map<string, string>();
    async function worker() {
      try {
        while (queue.length) {
          const file = queue.shift()!;
          const archive = archives.get(file.integrity) ?? fetchArchive(file, source, temp, active);
          archives.set(file.integrity, archive);
          const path = await archive;
          const dest = await mkdtemp(join(temp, "extract-"));
          await run(
            tar,
            [
              "--no-same-owner",
              "--no-same-permissions",
              "--strip-components=1",
              "-xzf",
              path,
              "-C",
              dest,
            ],
            options,
          );
          const pkg = JSON.parse(await readFile(join(dest, "package.json"), "utf8"));
          if (pkg.name !== file.name || pkg.version !== file.version)
            throw Error("DSH package mismatch");
          ready.set(file.path, dest);
        }
      } catch (error) {
        stop.abort(error);
        throw error;
      }
    }
    await Promise.allSettled(Array.from({ length: 6 }, worker));
    active.throwIfAborted();
    for (const file of files.sort((a, b) => a.path.length - b.path.length)) {
      const path = join(root, file.path);
      await mkdir(join(path, ".."), { recursive: true });
      await rename(ready.get(file.path)!, path);
    }
    const entry = join(root, "node_modules/@deepseek-ai/dsh/lib/bin.js");
    if (process.platform !== "win32")
      await run(
        node,
        [
          join(
            root,
            "node_modules/@deepseek-ai/dsh-subprocess-local/scripts/ensure-spawn-helper.mjs",
          ),
        ],
        options,
      );
    const { stdout } = await run(node, [entry, "--version"], options);
    if (!stdout.trim().split(/\s+/u).includes(dshVersion)) throw Error("Unexpected DSH version");
    return { root, entry, version: dshVersion, nodeVersion };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
