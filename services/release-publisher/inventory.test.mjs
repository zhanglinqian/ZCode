import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inventory } from "./inventory.mjs";

test("preserves relative signature paths and rejects links", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "release-inventory-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "signatures"));
  await writeFile(join(dir, "signatures", "test.sig"), "abc");
  assert.deepEqual(await inventory(dir), [{
    path: "signatures/test.sig", size: 3,
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  }]);
  await symlink(dir, join(dir, "loop"), "dir");
  await assert.rejects(inventory(dir), /unsupported/i);
});
