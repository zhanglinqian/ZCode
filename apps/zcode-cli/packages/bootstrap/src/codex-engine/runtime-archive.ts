import { createHash, verify } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";

const registry = "https://registry.npmjs.org/@openai/codex";
// 固定 registry.npmjs.org/-/npm/v1/keys 的公钥，不能从同一次下载动态接受新信任根。
const keyId = "SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U";
const key = Buffer.from(
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+HOKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g==",
  "base64",
);

function platformVersion(version: string, platform: string, arch: string) {
  if (
    !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u.test(version) ||
    !["darwin", "linux", "win32"].includes(platform) ||
    !["arm64", "x64"].includes(arch)
  )
    throw new Error("Invalid Codex release target");
  return `${version}-${platform}-${arch}`;
}

export function verifyCodexArchiveMetadata(
  value: unknown,
  version: string,
  platform: string,
  arch: string,
) {
  const target = platformVersion(version, platform, arch);
  const { dist } = z
    .object({
      name: z.literal("@openai/codex"),
      version: z.literal(target),
      os: z.tuple([z.literal(platform)]),
      cpu: z.tuple([z.literal(arch)]),
      dist: z.object({
        tarball: z.literal(`${registry}/-/codex-${target}.tgz`),
        integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/u),
        signatures: z.array(z.object({ keyid: z.string(), sig: z.string() })),
      }),
    })
    .parse(value);
  const message = Buffer.from(`@openai/codex@${target}:${dist.integrity}`);
  if (
    !dist.signatures.some(
      ({ keyid, sig }) =>
        keyid === keyId &&
        verify("sha256", message, { key, format: "der", type: "spki" }, Buffer.from(sig, "base64")),
    )
  )
    throw new Error("Invalid Codex registry signature");
  return dist;
}

async function* boundedBody(response: Response, limit: number) {
  if (!response.ok || !response.body) throw new Error("Codex download failed");
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      size += chunk.value.length;
      if (size > limit) throw new Error("Codex download too large");
      yield chunk.value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function downloadCodexArchive(
  version: string,
  parent: string,
  {
    platform = process.platform,
    arch = process.arch,
    signal,
  }: { platform?: NodeJS.Platform; arch?: string; signal?: AbortSignal } = {},
) {
  const target = platformVersion(version, platform, arch);
  const timeout = AbortSignal.timeout(180000);
  const options = {
    redirect: "error",
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  } as const;
  const metadata = await fetch(`${registry}/${target}`, options);
  const chunks: Uint8Array[] = [];
  for await (const chunk of boundedBody(metadata, 1024 * 1024)) chunks.push(chunk);
  const dist = verifyCodexArchiveMetadata(
    JSON.parse(Buffer.concat(chunks).toString("utf8")),
    version,
    platform,
    arch,
  );
  const directory = await mkdtemp(join(parent, "codex-"));
  const partial = join(directory, "archive.part");
  const archive = join(directory, "archive.tgz");
  try {
    const response = await fetch(dist.tarball, options);
    const hash = createHash("sha512");
    async function* body() {
      for await (const chunk of boundedBody(response, 512 * 1024 * 1024)) {
        hash.update(chunk);
        yield chunk;
      }
    }
    await pipeline(body(), createWriteStream(partial, { flags: "wx", mode: 0o600 }), {
      signal: options.signal,
    });
    if (`sha512-${hash.digest("base64")}` !== dist.integrity)
      throw new Error("Codex archive integrity mismatch");
    options.signal.throwIfAborted();
    await rename(partial, archive);
    options.signal.throwIfAborted();
    return archive;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
