import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { latestSource, official, readSource, registries, type Source } from "./engine-source.js";

const run = promisify(execFile);
const installFlights = new Map<string, { version: string; promise: Promise<void> }>();

export interface ManagedNpmCandidate {
  version?: string;
  mirrorOnly?: boolean;
}

export interface ManagedNpmInstallOptions {
  packageName: string;
  version: string;
  prefix: string;
  /** Relative `bin` target from the package metadata, e.g. `cli.js`. */
  binEntry: string;
  node: string;
  env?: NodeJS.ProcessEnv;
  npmOverride?: string;
}

export interface NpmCommand {
  command: string;
  args: string[];
}

/**
 * Registry order follows `engine-source` exactly: auto = mirror then official, so a mirror
 * that lacks the package falls back to the official registry like every other engine download.
 */
function packageRegistries(source: Source): string[] {
  return registries(source);
}

/** Query the current engine source for a package's latest version. */
export async function managedNpmCandidate(packageName: string): Promise<ManagedNpmCandidate> {
  const source = await readSource();
  const { value, mirrorOnly } = await latestSource(source, packageName);
  const version =
    value && typeof value === "object" && "version" in value ? value.version : undefined;
  return { version: typeof version === "string" ? version : undefined, mirrorOnly };
}

/** Resolve npm associated with the selected Node; an explicit per-engine override takes precedence. */
export function resolveNpmCommand(
  node: string,
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
): NpmCommand | undefined {
  if (!isAbsolute(node)) return undefined;
  const nodeDir = dirname(node);
  const candidates = [
    ...(override?.trim() ? [override.trim()] : []),
    join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    join(nodeDir, "..", "node_modules", "npm", "bin", "npm-cli.js"),
    ...(process.platform === "win32" ? [] : [join(nodeDir, "npm")]),
    ...(process.platform === "win32"
      ? []
      : (env.PATH ?? "").split(delimiter).map((dir) => join(dir, "npm"))),
  ];
  for (const path of candidates) {
    if (!path || !existsSync(path)) continue;
    if (path.endsWith(".js")) return { command: node, args: [path] };
    if (process.platform === "win32" && /\.cmd$/iu.test(path)) continue;
    return { command: path, args: [] };
  }
  return undefined;
}

export async function managedNpmRuntimeReady(
  node: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { npmOverride?: string; satisfies?: (version: string) => boolean } = {},
): Promise<boolean> {
  const npm = resolveNpmCommand(node, env, options.npmOverride);
  if (!npm) return false;
  try {
    const { stdout: nodeVersion } = await run(node, ["--version"], {
      env,
      timeout: 10_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    const normalizedNodeVersion = nodeVersion.trim();
    if (
      !/^v?\d+\.\d+\.\d+/u.test(normalizedNodeVersion) ||
      (options.satisfies && !options.satisfies(normalizedNodeVersion))
    )
      return false;
    const { stdout: npmVersion } = await run(npm.command, [...npm.args, "--version"], {
      env,
      timeout: 10_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return /^\d+\.\d+\.\d+/u.test(npmVersion.trim());
  } catch {
    return false;
  }
}

export function managedNpmBinPath(prefix: string, packageName: string, binEntry: string): string {
  const parts = binEntry.split(/[\\/]/u);
  if (
    !isAbsolute(prefix) ||
    parts.length === 0 ||
    parts.some((part) => !part || part === "." || part === "..")
  )
    throw Error("Invalid managed npm bin path");
  // npm 全局前缀布局：POSIX 落在 <prefix>/lib/node_modules，Windows 落在 <prefix>/node_modules。
  const modulesRoot =
    process.platform === "win32"
      ? join(prefix, "node_modules")
      : join(prefix, "lib", "node_modules");
  return join(modulesRoot, ...packageName.split("/"), ...parts);
}

/**
 * Install one npm package under an engine-owned prefix and verify the package entry with its selected Node.
 * The per-package/prefix flight map makes same-target clicks idempotent and serializes version changes.
 */
export function installManagedNpmPackage(options: ManagedNpmInstallOptions): Promise<void> {
  const key = `${options.packageName}\0${options.prefix}`;
  const previous = installFlights.get(key);
  if (previous?.version === options.version) return previous.promise;
  const promise = (previous?.promise.catch(() => undefined) ?? Promise.resolve()).then(() =>
    performInstall(options),
  );
  installFlights.set(key, { version: options.version, promise });
  const clear = () => {
    if (installFlights.get(key)?.promise === promise) installFlights.delete(key);
  };
  void promise.then(clear, clear);
  return promise;
}

async function performInstall(options: ManagedNpmInstallOptions): Promise<void> {
  if (
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\w.-]+)?(?:\+[\w.-]+)?$/u.test(
      options.version,
    )
  )
    throw Error(`Invalid npm package version: ${options.version}`);
  if (!isAbsolute(options.prefix)) throw Error("Managed npm prefix must be absolute");
  const env = options.env ?? process.env;
  const npm = resolveNpmCommand(options.node, env, options.npmOverride);
  if (!npm) throw Error("Managed npm install requires npm from the selected Node runtime");
  const source = await readSource();
  const { stdout: npmVersion } = await run(npm.command, [...npm.args, "--version"], {
    env,
    timeout: 15_000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  if (!/^\d+\.\d+\.\d+/u.test(npmVersion.trim())) throw Error("Could not verify npm runtime");
  await mkdir(dirname(options.prefix), { recursive: true });
  const staging = await mkdtemp(join(dirname(options.prefix), ".managed-npm-install-"));
  const backup = staging + ".previous";
  try {
    // npm 的失败不区分「镜像缺包」与「网络不通」，所以 auto 模式只在镜像整体失败时按
    // engine-source 的顺序换官方源再试一次；镜像成功即止，不做多余请求。
    const registriesToTry = packageRegistries(source);
    let installed = false;
    let lastError: unknown;
    for (const registry of registriesToTry) {
      await rm(staging, { recursive: true, force: true });
      await mkdir(staging, { recursive: true });
      try {
        await run(
          npm.command,
          [
            ...npm.args,
            "install",
            "--global",
            "--prefix",
            staging,
            `${options.packageName}@${options.version}`,
            "--registry",
            registry,
            "--no-fund",
            "--no-audit",
            "--loglevel",
            "warn",
          ],
          {
            env: { ...env, npm_config_update_notifier: "false" },
            timeout: 1_200_000,
            windowsHide: true,
            maxBuffer: 16 * 1024 * 1024,
          },
        );
        installed = true;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!installed) throw lastError ?? Error("npm install failed");
    const entry = managedNpmBinPath(staging, options.packageName, options.binEntry);
    if (!existsSync(entry)) throw Error("npm install did not produce the managed package entry");
    const { stdout } = await run(options.node, [entry, "--version"], {
      env,
      timeout: 30_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    if (!stdout.split(/\s+/u).includes(options.version))
      throw Error("installed npm package version mismatch");

    const hadPrevious = existsSync(options.prefix);
    if (hadPrevious) await rename(options.prefix, backup);
    try {
      await rename(staging, options.prefix);
    } catch (error) {
      if (hadPrevious) {
        try {
          await rename(backup, options.prefix);
        } catch (restoreError) {
          throw new AggregateError(
            [error, restoreError],
            "Managed npm publish failed and the previous prefix could not be restored",
          );
        }
      }
      throw error;
    }
    if (hadPrevious) await rm(backup, { recursive: true, force: true });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
