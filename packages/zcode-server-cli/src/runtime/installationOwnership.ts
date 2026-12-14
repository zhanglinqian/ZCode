import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { ServerLayout } from "./paths.js";
import { SERVER_OWNERSHIP_PRODUCT } from "./product.js";

const SERVER_INSTALL_OWNERSHIP_SCHEMA_VERSION = 1;

/**
 * 已知的 ownership 产品标识。schema 接受全部已知值（读取时需要能识别别的产品的 marker），
 * 校验时再与本端产品比较：焚诀 CLI 对官方 root 执行 update/uninstall 会在这一步失败，
 * 而不是只靠调用方传对 `--server-root`。
 */
const serverInstallOwnershipSchema = z.object({
  product: z.enum(["zcode-server", "fenjue-server"]),
  schemaVersion: z.literal(SERVER_INSTALL_OWNERSHIP_SCHEMA_VERSION),
  canonicalServerRoot: z.string().min(1),
  installationId: z.string().uuid(),
  installedAt: z.number().int().nonnegative(),
}).strict();

export type ServerInstallOwnership = z.infer<typeof serverInstallOwnershipSchema>;

async function readOwnership(layout: ServerLayout): Promise<ServerInstallOwnership> {
  const markerStat = await lstat(layout.installFile).catch(() => null);
  if (!markerStat?.isFile()) {
    throw new Error(`ZCode Server ownership marker is missing or invalid: ${layout.installFile}`);
  }
  try {
    return serverInstallOwnershipSchema.parse(JSON.parse(await readFile(layout.installFile, "utf8")));
  } catch (error) {
    throw new Error(`ZCode Server ownership marker is invalid: ${layout.installFile}`, { cause: error });
  }
}

export async function ensureServerInstallOwnership(layout: ServerLayout): Promise<ServerInstallOwnership> {
  await mkdir(layout.serverRoot, { recursive: true, mode: 0o700 });
  const canonicalServerRoot = await realpath(layout.serverRoot);
  const ownership: ServerInstallOwnership = {
    product: SERVER_OWNERSHIP_PRODUCT,
    schemaVersion: SERVER_INSTALL_OWNERSHIP_SCHEMA_VERSION,
    canonicalServerRoot,
    installationId: randomUUID(),
    installedAt: Date.now(),
  };
  await mkdir(layout.runDir, { recursive: true, mode: 0o700 });
  const temporary = join(layout.runDir, `install-${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(ownership, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    try {
      // 直接 open install.json 后再写入会先暴露空文件，并发 ensure 可能把
      // 它判成损坏 marker。hard-link 只在临时文件完整落盘后原子发布且不会覆盖旧标记。
      await link(temporary, layout.installFile);
      return ownership;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      return await validateServerInstallOwnership(layout);
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function validateServerInstallOwnership(layout: ServerLayout): Promise<ServerInstallOwnership> {
  const [ownership, canonicalServerRoot] = await Promise.all([
    readOwnership(layout),
    realpath(layout.serverRoot).catch((error: unknown) => {
      throw new Error(`ZCode Server ownership root cannot be resolved: ${layout.serverRoot}`, { cause: error });
    }),
  ]);
  if (ownership.canonicalServerRoot !== canonicalServerRoot) {
    throw new Error(
      `ZCode Server ownership root mismatch: expected ${ownership.canonicalServerRoot}, received ${canonicalServerRoot}`,
    );
  }
  if (ownership.product !== SERVER_OWNERSHIP_PRODUCT) {
    throw new Error(
      `ZCode Server ownership product mismatch: expected ${SERVER_OWNERSHIP_PRODUCT}, received ${ownership.product}`,
    );
  }
  return ownership;
}
