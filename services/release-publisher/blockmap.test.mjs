import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { verifyBlockMap } from "./blockmap.mjs";

test("rejects damaged block maps before promotion", async () => {
  const file = { name: "file", offset: 0, sizes: [7], checksums: ["A".repeat(24)] };
  const pack = entry => gzipSync(JSON.stringify({version: "2", files: [entry]}));
  await verifyBlockMap(pack(file), 7);
  await assert.rejects(verifyBlockMap(Buffer.from("broken"), 7));
  await assert.rejects(verifyBlockMap(pack(file), 8));
  await assert.rejects(verifyBlockMap(pack({...file, checksums: []}), 7));
});
