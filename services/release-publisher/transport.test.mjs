import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { uploadServer } from "./server.mjs";
import { run } from "./cli.mjs";

test("mTLS stage, upload and resume against persisted chunks", async t => {
  const root = await mkdtemp(join(tmpdir(), "release-tls-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ssl = (...args) => execFileSync("openssl", args, { cwd: root, stdio: "pipe" });
  ssl("req","-x509","-newkey","rsa:2048","-nodes","-keyout","ca.key","-out","ca.pem","-subj","/CN=Test CA","-days","1");
  for (const name of ["server","client"]) {
    ssl("req","-new","-newkey","rsa:2048","-nodes","-keyout",name+".key","-out",name+".csr","-subj","/CN="+name);
    await writeFile(join(root,"extensions"),name === "server" ? "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n" : "extendedKeyUsage=clientAuth\n");
    ssl("x509","-req","-in",name+".csr","-CA","ca.pem","-CAkey","ca.key","-set_serial",name==="server"?"2":"3","-days","1","-extfile","extensions","-out",name+".pem");
  }
  const load = name => readFile(join(root,name));
  const owner = new X509Certificate(await load("client.pem")).fingerprint256;
  const config = {root, identities:{[owner]:["android-arm64"]}};
  const server = uploadServer(config,{ca:await load("ca.pem"),cert:await load("server.pem"),key:await load("server.key")});
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = {endpoint:"https://127.0.0.1:"+server.address().port,ca:join(root,"ca.pem"),cert:join(root,"client.pem"),key:join(root,"client.key")};
  const dir = join(root,"fixture");
  await mkdir(dir);
  await writeFile(join(dir,"test.apk"),Buffer.alloc(4*1024*1024+1,42));
  const args = ["android-arm64","test",dir];
  config.reserveBytes = Number.MAX_SAFE_INTEGER;
  await assert.rejects(run(client,"stage",...args), /HTTP 507/);
  delete config.reserveBytes;
  const stage = await run(client,"stage",...args);
  assert.equal(stage.missing.length,2);
  assert.deepEqual(await run(client,"upload",...args),{id:stage.id,missing:[]});
  await rm(join(root,stage.id,"chunks",stage.missing[1]));
  assert.deepEqual(await run(client,"status",stage.id),{missing:[stage.missing[1]]});
  assert.deepEqual(await run(client,"upload",...args),{id:stage.id,missing:[]});
  assert.deepEqual(await run(client,"status",stage.id),{missing:[]});
  await assert.rejects(run(client,"stage","windows-x64","test",dir),/HTTP 400/);
});
