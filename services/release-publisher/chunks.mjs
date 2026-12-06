import { createHash, randomUUID } from "node:crypto";
import { link, open, unlink } from "node:fs/promises";
import { join } from "node:path";

export const maxChunkSize = 4 * 1024 * 1024;

// root 由服务端选取，位于候选的私有暂存目录。
export async function storeChunk(root, digest, bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > maxChunkSize || !bytes.length) {
    throw new Error("Invalid chunk size");
  }
  if (createHash("sha256").update(bytes).digest("hex") !== digest) {
    throw new Error("Invalid chunk digest");
  }
  const temporary = join(root, randomUUID());
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(temporary, join(root, digest));
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const directory = await open(root, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(temporary);
  }
}
