import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export async function inventory(root) {
  const files = [];
  async function visit(relative) {
    const absolute = join(root, relative);
    const stat = await lstat(absolute);
    if (stat.isDirectory()) {
      for (const name of (await readdir(absolute)).sort()) {
        await visit(relative ? relative + "/" + name : name);
      }
      return;
    }
    if (!stat.isFile() || !relative) throw new Error("Unsupported release entry: " + relative);
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of createReadStream(absolute)) {
      size += chunk.length;
      hash.update(chunk);
    }
    files.push({ path: relative, size, sha256: hash.digest("hex") });
  }
  await visit("");
  return files;
}

if (import.meta.main) {
  if (!process.argv[2]) throw new Error("Usage: node inventory.mjs <platform-directory>");
  process.stdout.write(JSON.stringify(await inventory(process.argv[2]), null, 2) + "\n");
}
