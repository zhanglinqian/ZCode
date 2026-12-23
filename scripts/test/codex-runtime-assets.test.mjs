import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import {
  prepareCodexRuntime,
  verifyCodexBundle,
  CODEX_TARGETS,
} from "../prepare-codex-runtime.mjs";
const require = createRequire(new URL("../../packages/desktop/package.json", import.meta.url));
const tar = require("tar");
async function fixture(target = "darwin-arm64", withLicense = true) {
  const root = await mkdtemp(join(tmpdir(), "codex-assets-"));
  const platform = join(root, "platform", "package");
  const vendor = join(platform, "vendor", CODEX_TARGETS[target]);
  const exe = target.startsWith("win32-") ? "codex.exe" : "codex";
  await mkdir(join(vendor, "bin"), { recursive: true });
  await mkdir(join(vendor, "codex-path"), { recursive: true });
  await writeFile(join(vendor, "bin", exe), "synthetic binary");
  await writeFile(
    join(vendor, "codex-path", target.startsWith("win32-") ? "rg.exe" : "rg"),
    "synthetic helper",
  );
  const license = join(root, "license", "package");
  await mkdir(license, { recursive: true });
  await writeFile(join(license, withLicense ? "LICENSE" : "README"), "synthetic license");
  const payloads = {};
  for (const key of ["platform"]) {
    const file = join(root, key + ".tgz");
    await tar.c({ gzip: true, file, cwd: join(root, key) }, ["package"]);
    payloads[key] = await readFile(file);
  }
  const artifact = (key) => ({
    url: `https://registry.npmjs.org/@openai/codex/-/${key}.tgz`,
    integrity: "sha512-" + createHash("sha512").update(payloads[key]).digest("base64"),
  });
  const lock = {
    schemaVersion: 1,
    version: "test-pinned",
    license: "Apache-2.0",
    licenseSource: { sha256: createHash("sha256").update("synthetic license").digest("hex") },
    artifacts: { [target]: artifact("platform") },
  };
  let downloads = 0;
  return {
    root,
    lock,
    target,
    destination: join(root, "bundle"),
    licenseFile: join(license, "LICENSE"),
    cacheDir: join(root, "cache"),
    download: async (_url, file) => {
      downloads++;
      await writeFile(file, payloads.platform);
    },
    get downloads() {
      return downloads;
    },
  };
}
test("stages full platform helpers and license, verifies and reuses a pinned bundle", async () => {
  const f = await fixture();
  try {
    const options = { ...f, platform: "darwin", arch: "arm64" };
    const manifest = await prepareCodexRuntime(options);
    assert.equal(manifest.entry, "bin/codex");
    assert.ok(manifest.files.some((file) => file.path === "codex-path/rg"));
    // Windows 文件系统不向 stat 报告可执行位（chmod 为空操作），该断言只在类 Unix 宿主有意义；
    // Windows 包的入口是 .exe，由平台布局用例覆盖。
    if (process.platform !== "win32")
      assert.ok((await stat(join(f.destination, manifest.entry))).mode & 0o111);
    await verifyCodexBundle(f.destination, {
      version: f.lock.version,
      target: f.target,
    });
    await prepareCodexRuntime({
      ...options,
      download: () => {
        throw Error("cache must be offline");
      },
    });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
test("bad archive or missing license fails without replacing the last complete bundle", async () => {
  const f = await fixture();
  try {
    const options = { ...f, platform: "darwin", arch: "arm64" };
    await prepareCodexRuntime(options);
    const original = await readFile(join(f.destination, "codex-runtime.json"), "utf8");
    const changed = { ...f.lock, version: "next" };
    await assert.rejects(
      prepareCodexRuntime({
        ...options,
        lock: changed,
        cacheDir: join(f.root, "broken-cache"),
        download: async (_url, file) => writeFile(file, "corrupt"),
      }),
      /integrity mismatch/,
    );
    assert.equal(await readFile(join(f.destination, "codex-runtime.json"), "utf8"), original);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
  const absent = await fixture("darwin-arm64", false);
  try {
    await assert.rejects(
      prepareCodexRuntime({ ...absent, platform: "darwin", arch: "arm64" }),
      /ENOENT/,
    );
  } finally {
    await rm(absent.root, { recursive: true, force: true });
  }
});
test("Windows target preserves native exe layout; unsupported platforms fail closed", async () => {
  const f = await fixture("win32-x64");
  try {
    const manifest = await prepareCodexRuntime({
      ...f,
      platform: "win32",
      arch: "x64",
    });
    assert.equal(manifest.entry, "bin/codex.exe");
    assert.ok(manifest.files.some((file) => file.path === "codex-path/rg.exe"));
    await assert.rejects(
      prepareCodexRuntime({ ...f, platform: "freebsd", arch: "x64" }),
      /Unsupported/,
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("仅焚诀候选构建排除内置 Codex",async()=>{
 const {shouldBundleCodex}=await import("../../packages/desktop/scripts/desktop-product-identity.mjs");
 for(const flavor of ["preview","production","fenjue"]){
   assert.equal(shouldBundleCodex(flavor,{}),true);
   assert.equal(shouldBundleCodex(flavor,{ZCODE_FENJUE_EXTERNAL_ENGINES:"1"}),flavor!=="fenjue");
 }
});

test("Codex 许可检出和打包必须保持锁定字节", async () => {
  const license = await readFile(new URL("../licenses/codex-LICENSE", import.meta.url));
  const lock = require("../../scripts/codex-runtime-lock.json");
  assert.equal(createHash("sha256").update(license).digest("hex"), lock.licenseSource.sha256);
  const attributes = await readFile(new URL("../../.gitattributes", import.meta.url), "utf8");
  assert.match(attributes, /^scripts\/licenses\/codex-LICENSE -text$/mu);
});
