import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveZCodeDataRootDir } from "@zcode/shared/node";
import { z } from "zod";

export const official = "https://registry.npmjs.org/";
export const mirror = "https://registry.npmmirror.com/";
const config = z.union([
  z.object({ mode: z.enum(["auto", "official", "mirror"]) }).strict(),
  z
    .object({
      mode: z.literal("custom"),
      url: z
        .string()
        .url()
        .refine((value) => {
          if (!URL.canParse(value)) return false;
          const url = new URL(value);
          return (
            url.protocol === "https:" && !url.username && !url.password && !/[?#\\\s]/u.test(value)
          );
        }),
    })
    .strict(),
]);
export type Source = z.infer<typeof config>;
const directory = () => join(resolveZCodeDataRootDir(process.env), "engine-sources");
export async function readSource(root = directory()): Promise<Source & { generation: number }> {
  let generation = 0;
  try {
    for (const name of await readdir(root))
      if (/^source-[1-9]\d*$/u.test(name)) generation = Math.max(generation, Number(name.slice(7)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!generation) return { mode: "auto", generation };
  return {
    ...config.parse(
      JSON.parse(await readFile(join(root, "source-" + generation, "config.json"), "utf8")),
    ),
    generation,
  };
}
export async function saveSource(input: unknown, expected: number, root = directory()) {
  const value = config.parse(input);
  if ((await readSource(root)).generation !== expected) throw Error("Source changed");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(root, ".source-"));
  try {
    await writeFile(join(stage, "config.json"), JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(stage, join(root, "source-" + (expected + 1)));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
export function registries(source: Source) {
  if (source.mode === "custom") {
    config.parse({ mode: "custom", url: source.url });
    const url = new URL(source.url);
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    return [url.href];
  }
  return source.mode === "auto"
    ? [mirror, official]
    : [source.mode === "mirror" ? mirror : official];
}
class Unavailable extends Error {}
export async function withSource<T>(source: Source, run: (base: string) => Promise<T>) {
  const [first, second] = registries(source);
  try {
    return await run(first!);
  } catch (error) {
    if (!second || !(error instanceof Unavailable)) throw error;
    return run(second);
  }
}
export async function sourceFetch(
  url: string,
  options: RequestInit,
  cdn?: string,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { ...options, redirect: "manual" });
  } catch (error) {
    if (options.signal?.aborted && options.signal.reason?.name !== "TimeoutError") throw error;
    throw new Unavailable("Registry unreachable");
  }
  if (response.ok) return response;
  await response.body?.cancel();
  if (response.status >= 300 && response.status < 400) {
    if (cdn && response.headers.get("location") === cdn) return sourceFetch(cdn, options);
    throw Error("Unexpected registry redirect");
  }
  if ([404, 408, 429].includes(response.status) || response.status >= 500)
    throw new Unavailable("Registry HTTP " + response.status);
  throw Error("Registry HTTP " + response.status);
}
export async function* boundedBody(response: Response, limit: number) {
  if (!response.ok || !response.body) throw new Error("Codex download failed");
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read().catch((error: unknown) => {
        if (error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError"))
          throw new Unavailable("Registry stream interrupted");
        throw error;
      });
      if (chunk.done) return;
      size += chunk.value.length;
      if (size > limit) throw new Error("Codex download too large");
      yield chunk.value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function readMetadata(response: Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of boundedBody(response, 1024 * 1024)) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
export async function latestSource(source: Source, name: string) {
  const load = async (base: string) => ({
    value: await readMetadata(
      await sourceFetch(base + name + "/latest", { signal: AbortSignal.timeout(10000) }),
    ),
    mirrorOnly: source.mode === "auto" && base === mirror,
  });
  if (source.mode !== "auto") return load(registries(source)[0]!);
  try {
    return await load(official);
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    return load(mirror);
  }
}
