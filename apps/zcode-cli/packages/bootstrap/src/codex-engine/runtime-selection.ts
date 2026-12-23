import { dirname, isAbsolute, join } from "node:path";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolveZCodeDataRootDir } from "@zcode/shared/node";
import { z } from "zod";

function selection(engine: "codex" | "dsh") {
  const id = z
    .string()
    .regex(engine === "dsh" ? /^dsh-[A-Za-z0-9]{6}$/u : /^codex-[A-Za-z0-9]{6}$/u)
    .nullable();
  // 4.2.7-a.5 的外部路径只做旧格式校验，不再用于选择或执行。
  return z.object({
    current: id, previous: id,
    external: z.object({
      directory: z.string(), entry: z.string(), version: z.string(),
      digest: z.string().regex(/^[a-f0-9]{64}$/u),
    }).strict().optional(),
  }).strict().transform(({ current, previous }) => ({ current, previous }));
}

export function runtimeStore(
  env = process.env,
  platform = process.platform,
  arch: string = process.arch,
  engine: "codex" | "dsh" = "codex",
) {
  const tools = env.ZCODE_FENJUE_TOOLS_ROOT;
  const target = platform + "-" + arch;
  if (platform === "darwin" && tools && env.ZCODE_CODEX_LICENSE_PATH?.trim()) {
    if (!isAbsolute(tools)) throw Error("Invalid Fen Jue Tools directory");
    return join(tools, engine === "codex" ? "codex" : "deepseek-harness", target);
  }
  return join(resolveZCodeDataRootDir(env), engine + "-runtimes", target);
}

type Engine = "codex" | "dsh";

async function migrateStore(root: string, engine: Engine, tools: string) {
  for (const dir of [tools, dirname(root), root]) {
    const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info && (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022)))
      throw Error("Unsafe Fen Jue Tools directory");
  }
  const existing = await loadSelection(root, engine);
  if (existing.generation) return existing;
  const legacy = join(resolveZCodeDataRootDir(process.env), engine + "-runtimes", "darwin-" + process.arch);
  const before = await loadSelection(legacy, engine);
  if (!before.generation) return existing;
  await mkdir(dirname(root), { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(dirname(root), ".migration-"));
  try {
    for (const name of new Set([before.current, before.previous, "selection-" + before.generation])) {
      if (!name) continue;
      const source = join(legacy, name);
      if (!(await lstat(source)).isDirectory()) throw Error("Invalid legacy runtime");
      await cp(source, join(stage, name), { recursive: true, verbatimSymlinks: true });
    }
    // 同一台机器多个窗口可能同时迁移，只接受已完整发布的选择。
    await rename(stage, root).catch(async (error: NodeJS.ErrnoException) => {
      if (!["EEXIST", "ENOTEMPTY"].includes(error.code ?? "") ||
          !(await loadSelection(root, engine)).generation) throw error;
    });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function readSelection(root: string, engine: Engine = "codex") {
  const tools = process.env.ZCODE_FENJUE_TOOLS_ROOT;
  if (tools && process.platform === "darwin" && process.env.ZCODE_CODEX_LICENSE_PATH?.trim() &&
      root === runtimeStore(process.env, process.platform, process.arch, engine)) {
    const existing = await migrateStore(root, engine, tools);
    if (existing) return existing;
  }
  return loadSelection(root, engine);
}

async function loadSelection(root: string, engine: Engine) {
  let generation = 0;
  try {
    for (const name of await readdir(root)) {
      if (/^selection-[1-9]\d*$/u.test(name))
        generation = Math.max(generation, Number(name.slice(10)));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!generation) return { generation, current: null, previous: null };
  const record = await readFile(join(root, "selection-" + generation, "state.json"), "utf8");
  return { generation, ...selection(engine).parse(JSON.parse(record)) };
}

export async function publishSelection(
  root: string,
  before: Awaited<ReturnType<typeof readSelection>>,
  current: string | null,
  receipt?: string,
  engine: "codex" | "dsh" = "codex",
) {
  const record = selection(engine).parse({ current, previous: before.current });
  const stage = await mkdtemp(join(root, ".selection-"));
  try {
    await writeFile(join(stage, "state.json"), JSON.stringify(record), { flag: "wx", mode: 0o600 });
    if (receipt) await writeFile(join(stage, "receipt"), receipt, { flag: "wx", mode: 0o600 });
    // 同代写入竞争同一个非空目录，rename 不会覆盖先完成的记录，也无需回收进程锁。
    await rename(stage, join(root, "selection-" + (before.generation + 1)));
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

export async function hasReceipt(
  root: string,
  generation: number,
  key: string,
  engine: "codex" | "dsh" = "codex",
) {
  if ((await readSelection(root, engine)).generation !== generation + 1) return false;
  try {
    return (await readFile(join(root, "selection-" + (generation + 1), "receipt"), "utf8")) === key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
