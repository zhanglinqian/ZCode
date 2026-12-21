import { join } from "node:path";
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolveZCodeDataRootDir } from "@zcode/shared/node";
import { z } from "zod";

const id = z
  .string()
  .regex(/^codex-[A-Za-z0-9]{6}$/u)
  .nullable();
const selection = z.object({ current: id, previous: id }).strict();

export function runtimeStore(
  env = process.env,
  platform = process.platform,
  arch: string = process.arch,
) {
  return join(resolveZCodeDataRootDir(env), "codex-runtimes", platform + "-" + arch);
}

export async function readSelection(root: string) {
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
  return { generation, ...selection.parse(JSON.parse(record)) };
}

export async function publishSelection(
  root: string,
  before: Awaited<ReturnType<typeof readSelection>>,
  current: string | null,
  receipt?: string,
) {
  const record = selection.parse({ current, previous: before.current });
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

export async function hasReceipt(root: string, generation: number, key: string) {
  if ((await readSelection(root)).generation !== generation + 1) return false;
  try {
    return (await readFile(join(root, "selection-" + (generation + 1), "receipt"), "utf8")) === key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
