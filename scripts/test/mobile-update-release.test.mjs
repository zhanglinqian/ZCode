import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, verify, createHash } from "node:crypto";
import {
  indexApk,
  createManifest,
  signManifest,
} from "../../apps/fenjue-mobile/tool/mobile_update_release.mjs";

test("content-defined chunks survive byte shifts and signed manifest covers exact original bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fenjue-update-"));
  try {
    let seed = 12345;
    const old = Buffer.alloc(2 * 1024 * 1024);
    for (let n = 0; n < old.length; n++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      old[n] = seed >>> 24;
    }
    const next = Buffer.concat([Buffer.alloc(127, 71), old]);
    const a = join(dir, "old.apk"),
      b = join(dir, "next.apk");
    await writeFile(a, old);
    await writeFile(b, next);
    const oldChunks = await indexApk(a),
      m = await createManifest(
        b,
        { packageName: "dev.test", version: "1.1", versionCode: 2 },
        "https://example.test/next.apk",
      );
    const keys = new Set(oldChunks.map((c) => c.sha256 + ":" + c.size));
    assert.ok(
      m.chunks
        .filter((c) => keys.has(c.sha256 + ":" + c.size))
        .reduce((n, c) => n + c.size, 0) >
        old.length * 0.8,
    );
    let offset = 0;
    for (const c of m.chunks) {
      assert.equal(c.offset, offset);
      assert.equal(
        c.sha256,
        createHash("sha256")
          .update(next.subarray(offset, offset + c.size))
          .digest("hex"),
      );
      offset += c.size;
    }
    assert.equal(offset, next.length);
    const pair = generateKeyPairSync("ed25519"),
      signed = signManifest(m, pair.privateKey);
    assert.equal(
      verify(
        null,
        signed.bytes,
        pair.publicKey,
        Buffer.from(signed.signature, "base64"),
      ),
      true,
    );
    const corrupt = Buffer.from(signed.bytes);
    corrupt[10] ^= 1;
    assert.equal(
      verify(
        null,
        corrupt,
        pair.publicKey,
        Buffer.from(signed.signature, "base64"),
      ),
      false,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
