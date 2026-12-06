import { promisify } from "node:util";
import { gunzip } from "node:zlib";

const decompress = promisify(gunzip);

export async function verifyBlockMap(bytes, artifactSize) {
  const map = JSON.parse(await decompress(bytes, { maxOutputLength: 32 * 1024 * 1024 }));
  if (map.version !== "2" || !Array.isArray(map.files) || !map.files.length) {
    throw new Error("Unsupported block map");
  }
  let offset = 0;
  for (const file of map.files) {
    if (file.offset !== offset || typeof file.name !== "string" ||
        !Array.isArray(file.sizes) || !Array.isArray(file.checksums) ||
        file.sizes.length !== file.checksums.length) {
      throw new Error("Invalid block map file");
    }
    for (const [index, size] of file.sizes.entries()) {
      if (!Number.isSafeInteger(size) || size <= 0 ||
          !/^[A-Za-z0-9+/]{24}$/.test(file.checksums[index])) {
        throw new Error("Invalid block map chunk");
      }
      offset += size;
    }
  }
  if (offset !== artifactSize) throw new Error("Block map length mismatch");
}
