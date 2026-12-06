import test from "node:test";
import assert from "node:assert/strict";
import { encode, decode } from "./delta.mjs";

test("zstd reconstructs the exact chunk and bounds output", async () => {
  const base = Buffer.from("old data".repeat(10000));
  const target = Buffer.concat([base, Buffer.from("new")]);
  const patch = await encode(base,target);
  assert.deepEqual(await decode(base,patch,target.length),target);
  await assert.rejects(decode(base,patch,100));
});

import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rebuild } from "./delta.mjs";

test("missing baseline falls back, wrong baseline fails, disk exhaustion propagates", async t => {
  const root = await mkdtemp(join(tmpdir(),"release-base-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  const hash = data => createHash("sha256").update(data).digest("hex");
  const base = Buffer.from("release".repeat(2000));
  const target = Buffer.concat([base,Buffer.from("updated")]);
  const platform = "windows-x64";
  const file = {size:target.length,sha256:hash(target),chunks:[hash(target)]};
  const candidate = {platform,files:[file]};
  const config = {root,webRoot:join(root,"web")};
  const input = {baseId:"a".repeat(64),path:"old.exe",oldSha256:hash(base),sha256:file.sha256,size:file.size,index:0,patch:(await encode(base,target)).toString("base64")};
  assert.deepEqual(await rebuild(config,candidate,root,input),{full:true});
  const receipt = join(root,input.baseId);
  const published = join(config.webRoot,"1",platform);
  await mkdir(receipt);
  await mkdir(published,{recursive:true});
  await mkdir(join(root,"chunks"));
  await writeFile(join(published,input.path),base);
  await writeFile(join(receipt,"sealed.json"),JSON.stringify({platform,version:"1"}));
  await writeFile(join(receipt,"stage.json"),JSON.stringify({candidate:{files:[{path:input.path,sha256:hash(base),chunks:[hash(base)]}]}}));
  await assert.rejects(rebuild(config,candidate,root,{...input,oldSha256:"0".repeat(64)}),/Baseline digest mismatch/);
  const full = Object.assign(new Error("disk full"),{code:"ENOSPC"});
  await assert.rejects(rebuild(config,candidate,root,input,async()=>{throw full}),{code:"ENOSPC"});
  await assert.rejects(readFile(join(root,"chunks",file.sha256)),{code:"ENOENT"});
  assert.deepEqual(await rebuild(config,candidate,root,input),{full:false});
  assert.deepEqual(await readFile(join(root,"chunks",file.sha256)),target);
});
