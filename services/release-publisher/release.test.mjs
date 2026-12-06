import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {seal,switchRelease,recover} from "./release.mjs";

test("recovers a pending switch and refuses a stale expected digest",async t=>{
  const root=await mkdtemp(join(tmpdir(),"release-switch-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const config={root,webRoot:join(root,"www")};
  const id="a".repeat(64), platform="windows-x64", version="1", entry="latest.yml";
  const sha256=createHash("sha256").update("manifest").digest("hex");
  const receipt={id,platform,version,entry,sha256};
  await mkdir(join(root,id));
  await writeFile(join(root,id,"sealed.json"),JSON.stringify(receipt));
  const target=join(config.webRoot,version,platform);
  await mkdir(target,{recursive:true});
  await writeFile(join(target,entry),"manifest");
  await mkdir(join(root,"journal"));
  const intent={id,key:randomUUID(),expected:null,operation:"promote"};
  await writeFile(join(root,"journal",intent.key),JSON.stringify(intent));
  await recover(config);
  assert.equal(await readFile(join(config.webRoot,"current",platform,entry),"utf8"),"manifest");
  assert.deepEqual(await switchRelease(config,intent),receipt);
  await assert.rejects(switchRelease(config,{...intent,key:randomUUID()}));
});

test("failed seal attempts preserve uploaded data and release snapshot space", async t => {
  const root = await mkdtemp(join(tmpdir(), "release-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = "a".repeat(64);
  const dir = join(root, id);
  await mkdir(dir);
  const candidate = {platform: "macos-arm64", version: "1", files: []};
  await writeFile(join(dir, "stage.json"), JSON.stringify({candidate}));
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(seal({root}, id), {code: "ENOENT"});
    assert.deepEqual(await readdir(dir), ["stage.json"]);
  }
});

test("replaying a completed promotion after rollback preserves the restored entry", async t => {
  const root = await mkdtemp(join(tmpdir(), "release-rollback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = { root, webRoot: join(root, "www") };
  const platform = "windows-x64";
  const entry = "latest.yml";
  async function fixture(version) {
    const sha256 = createHash("sha256").update(version).digest("hex");
    const id = randomUUID().replaceAll("-", "").repeat(2);
    const receipt = { id, platform, version, entry, sha256 };
    const target = join(config.webRoot, version, platform);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, entry), version);
    await mkdir(join(root, id));
    await writeFile(join(root, id, "sealed.json"), JSON.stringify(receipt));
    return receipt;
  }
  const first = await fixture("1.0.0");
  const second = await fixture("2.0.0");
  const promote = { operation: "promote", id: second.id, expected: first.sha256, key: randomUUID() };
  await switchRelease(config, { operation: "promote", id: first.id, expected: null, key: randomUUID() });
  await switchRelease(config, promote);
  await switchRelease(config, { operation: "rollback", id: first.id, expected: second.sha256, key: randomUUID() });
  assert.deepEqual(await switchRelease(config, promote), second);
  await recover(config);
  assert.equal(await readFile(join(config.webRoot, "current", platform, entry), "utf8"), first.version);
  assert.equal(await readFile(join(config.webRoot, second.version, platform, entry), "utf8"), second.version);
});
