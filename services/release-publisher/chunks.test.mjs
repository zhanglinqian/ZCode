import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeChunk } from "./chunks.mjs";

test("concurrent retries persist one verified chunk", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "publisher-chunks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = Buffer.from("release");
  const digest = createHash("sha256").update(data).digest("hex");
  await Promise.all([storeChunk(root, digest, data), storeChunk(root, digest, data)]);
  assert.deepEqual(await readFile(join(root, digest)), data);
  await assert.rejects(storeChunk(root, digest, Buffer.from("other")), /digest/);
  await assert.rejects(storeChunk(root, "../outside", data), /digest/);
});
