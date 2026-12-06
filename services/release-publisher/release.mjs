import { createHash, randomUUID, verify } from "node:crypto";
import { readFile, mkdir, open, rename, link, chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { verifyBlockMap } from "./blockmap.mjs";
import { parse } from "yaml";
const digest = (bytes, algorithm = "sha256", encoding = "hex") => createHash(algorithm).update(bytes).digest(encoding);
const entries = new Map([["macos-arm64","latest-mac.yml"],["windows-x64","latest.yml"],["android-arm64","latest.json"]]);
async function durable(path, bytes, mode) {
  const file = await open(path, "wx", mode);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
}
async function syncDir(path) {
  const dir = await open(path, "r");
  try { await dir.sync(); } finally { await dir.close(); }
}
async function replace(path, bytes, mode = 0o600) {
  const tmp = join(dirname(path), ".tmp-"+randomUUID());
  await durable(tmp, bytes, mode);
  await rename(tmp,path);
  await syncDir(dirname(path));
}
async function optional(path) {
  try { return await readFile(path); } catch(e) { if(e.code !== "ENOENT") throw e; return null; }
}
function requireValue(ok) { if(!ok) throw new Error("Release verification failed"); }

export async function seal(config,id) {
  const dir = join(config.root,id);
  const {candidate} = JSON.parse(await readFile(join(dir,"stage.json")));
  const {platform,version,files} = candidate;
  requireValue(entries.has(platform) && typeof version === "string" && /^[0-9][0-9A-Za-z.-]{0,63}$/.test(version));
  const snapshot = await mkdtemp(join(dir,"snapshot-"));
  try {
    for(const f of files) {
      const path = join(snapshot,f.path);
      await mkdir(dirname(path),{recursive:true});
      const file = await open(path,"wx");
      const hash = createHash("sha256");
      let size = 0;
      try {
        for(const chunk of f.chunks) {
          const bytes = await readFile(join(dir,"chunks",chunk));
          requireValue(digest(bytes) === chunk);
          size += bytes.length;
          requireValue(size <= f.size);
          hash.update(bytes);
          await file.writeFile(bytes);
        }
        await file.sync();
      } finally { await file.close(); }
      requireValue(size === f.size && hash.digest("hex") === f.sha256);
      await syncDir(dirname(path));
    }
    const entry = entries.get(platform);
    const manifest = await readFile(join(snapshot,entry));
    const key = await readFile(config.publicKey);
    const base = new URL(version+"/"+platform+"/",config.downloadBase);
    const allowed = new Set([entry]);
    function artifact(url) {
      const name = decodeURIComponent(new URL(url).pathname.split("/").pop());
      requireValue(name === basename(name) && new URL(encodeURIComponent(name),base).href === new URL(url).href);
      allowed.add(name);
      return name;
    }
    if(platform === "android-arm64") {
      const m = JSON.parse(manifest);
      const signature = "signatures/"+digest(manifest)+".sig";
      allowed.add(signature);
      const sig = await readFile(join(snapshot,signature),"utf8");
      requireValue(verify(null,manifest,key,Buffer.from(sig,"base64")));
      const name = artifact(m.url);
      const apk = await readFile(join(snapshot,name));
      requireValue(name.endsWith(".apk") && m.size === apk.length && digest(apk) === m.sha256);
      let offset = 0;
      for(const chunk of m.chunks) {
        requireValue(chunk.offset === offset && Number.isSafeInteger(chunk.size) && chunk.size > 0);
        offset += chunk.size;
        requireValue(offset <= apk.length && digest(apk.subarray(chunk.offset,offset)) === chunk.sha256);
      }
      requireValue(offset === apk.length);
      const {execFile} = await import("node:child_process");
      const {promisify} = await import("node:util");
      const {stdout} = await promisify(execFile)(config.apksigner,["verify","--print-certs",join(snapshot,name)]);
      requireValue(/^[a-f0-9]{64}$/.test(config.apkCertSha256) && stdout.split(/\r?\n/).includes("Signer #1 certificate SHA-256 digest: "+config.apkCertSha256));
      allowed.add("latest.json.sig"); allowed.add(name+".sha256");
    } else {
      // YAML 解析器接收文本，入口摘要仍按原始字节计算。
      const m = parse(manifest.toString("utf8"));
      requireValue(m.version === version && m.files?.length && m.files.some(f=>f.url===m.path && f.sha512===m.sha512));
      for(const f of m.files) {
        const name = artifact(f.url);
        const bytes = await readFile(join(snapshot,name));
        requireValue(f.size === bytes.length && digest(bytes,"sha512","base64") === f.sha512);
        requireValue(verify(null,bytes,key,Buffer.from(await readFile(join(snapshot,name+".sig"),"utf8"),"base64")));
        // 非空文件也可能损坏，封存前检查分块结构与包长度。
        await verifyBlockMap(await readFile(join(snapshot,name+".blockmap")), bytes.length);
        allowed.add(name+".sig"); allowed.add(name+".blockmap");
      }
      allowed.add("SHA512SUMS");
    }
    requireValue(files.every(f=>allowed.has(f.path)));
    const parent = join(config.webRoot,version);
    await mkdir(parent,{recursive:true});
    const target = join(parent,platform);
    const receipt = join(dir,"sealed.json");
    const details = JSON.stringify({platform,version,id,entry,sha256:digest(manifest)});
    await replace(join(snapshot,".release-receipt"),details);
    await chmod(snapshot,0o755);
    try { await rename(snapshot,target); }
    catch(e) { if(!["EEXIST","ENOTEMPTY"].includes(e.code) || String(await optional(join(target,".release-receipt"))) !== details) throw e; }
    await syncDir(parent);
    await replace(receipt,details);
    return JSON.parse(details);
  } finally {
    // 验签失败或重复封存会留下完整快照，仅回收本次创建的临时目录。
    await rm(snapshot, { recursive: true, force: true });
  }
}

export async function switchRelease(config,intent) {
  const {id,expected,operation,key} = intent;
  requireValue(/^[a-f0-9]{64}$/.test(id) && /^[a-f0-9-]{36}$/.test(key) && ["promote","rollback"].includes(operation));
  const sealed = JSON.parse(await readFile(join(config.root,id,"sealed.json")));
  const {platform,version,entry,sha256} = sealed;
  const current = join(config.webRoot,"current",platform);
  await mkdir(current,{recursive:true});
  const source = join(config.webRoot,version,platform);
  const bytes = await readFile(join(source,entry));
  requireValue(digest(bytes) === sha256);
  const journal = join(config.root,"journal");
  await mkdir(journal,{recursive:true});
  const path = join(journal,key);
  const old = await optional(path);
  const data = JSON.stringify(intent);
  if(old) requireValue(String(old) === data);
  const done = await optional(path+".done");
  if(done) return JSON.parse(done);
  const previous = await optional(join(current,entry));
  const actual = previous ? digest(previous) : null;
  requireValue(actual === expected || (old && actual === sha256));
  if(!old) await replace(path,data);
  if(platform === "android-arm64") {
    const sig = "signatures/"+sha256+".sig";
    await mkdir(join(current,"signatures"),{recursive:true});
    try { await link(join(source,sig),join(current,sig)); }
    catch(e) { if(e.code !== "EEXIST" || !(await readFile(join(source,sig))).equals(await readFile(join(current,sig)))) throw e; }
    await syncDir(join(current,"signatures"));
  }
  await replace(join(current,entry),bytes,0o644);
  await replace(path+".done",JSON.stringify(sealed));
  return sealed;
}

export async function recover(config) {
  const journal = join(config.root,"journal");
  await mkdir(journal,{recursive:true});
  for(const key of await readdir(journal)) {
    if(/^[a-f0-9-]{36}$/.test(key) && !(await optional(join(journal,key+".done")))) {
      await switchRelease(config,JSON.parse(await readFile(join(journal,key))));
    }
  }
}
