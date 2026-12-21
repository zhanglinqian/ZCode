import { readSelection, runtimeStore } from "./runtime-selection.js";
import { access, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { z } from "zod";

const bundleSchema = z
  .object({
    schemaVersion: z.literal(1),
    version: z.string().min(1),
    target: z.string().min(1),
    entry: z.string().min(1),
    files: z.array(
      z.object({ path: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(),
    ),
  })
  .strict();

/** Desktop 注入内置目录后仅允许它或已激活的独立版本，缺资源不能无声回落到另一个系统版本。 */
export async function resolveCodexRuntime(
  input: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    arch?: string;
  } = {},
): Promise<{
  executable: string;
  additionalPath?: string;
  managed?: boolean;
  external?: boolean;
  generation?: number;
}> {
  const env = input.env ?? process.env;
  const override = env.ZCODE_CODEX_BIN?.trim();
  if (override) return { executable: override };
  const root = env.ZCODE_CODEX_BUNDLE_ROOT?.trim();
  // 焚诀移除内置包后仍由桌面管理，不能误用系统中的同名程序。
  if (!root && !env.ZCODE_CODEX_LICENSE_PATH?.trim()) return { executable: "codex" };
  const platform = input.platform ?? process.platform;
  const arch = input.arch ?? process.arch;
  const store = runtimeStore(env, platform, arch);
  const { current, generation, external } = await readSelection(store);
  if (external) {
    const {entry} = await (await import("./external-runtime.js")).verifyExternal("codex",external);
    return { executable:entry, external:true, additionalPath:resolve(entry,"../../codex-path") };
  }
  if (!current && !root) throw new Error("Codex not installed");
  if (!current) return { ...(await resolveBundle(root!, platform, arch)), generation };
  return {
    ...(await resolveBundle(join(store, current, "runtime"), platform, arch)),
    managed: true,
    generation,
  };
}

export async function resolveBundle(
  root: string,
  platform = process.platform,
  arch: string = process.arch,
) {
  const manifest = bundleSchema.parse(
    JSON.parse(await readFile(join(root, "codex-runtime.json"), "utf8")),
  );
  const entry = platform === "win32" ? "bin/codex.exe" : "bin/codex";
  if (
    manifest.target !== `${platform}-${arch}` ||
    manifest.entry !== entry ||
    !manifest.files.some((file) => file.path === "LICENSE")
  )
    throw new Error("Bundled Codex runtime manifest does not match this platform");
  const executable = resolve(root, ...entry.split("/"));
  const additionalPath = resolve(root, "codex-path");
  if (!(await stat(executable)).isFile() || !(await stat(additionalPath)).isDirectory())
    throw new Error("Bundled Codex runtime is incomplete");
  await access(executable, platform === "win32" ? constants.F_OK : constants.X_OK);
  await access(join(root, "LICENSE"));
  await access(join(additionalPath, platform === "win32" ? "rg.exe" : "rg"));
  return { executable, additionalPath };
}
export function codexProcessEnv(runtime: { additionalPath?: string }): NodeJS.ProcessEnv {
  if (!runtime.additionalPath) return process.env;
  // Windows PATH 键不区分大小写，不能同时保留 Path 和 PATH 两个不同值。
  const env = { ...process.env };
  const key = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env[key] = [runtime.additionalPath, env[key]].filter(Boolean).join(delimiter);
  return env;
}
