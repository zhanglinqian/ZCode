import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, open, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { storeChunk, maxChunkSize } from "./chunks.mjs";

const sha = data => createHash("sha256").update(data).digest("hex");
async function transform(base,input,limit,decompress) {
  const dir = await mkdtemp(join(tmpdir(),"release-delta-"));
  try {
    const dictionary = join(dir,"dictionary");
    const source = join(dir,"input");
    await writeFile(dictionary,base);
    await writeFile(source,input);
    const args = ["-q","-c","--memory=32MB","--patch-from="+dictionary];
    if (decompress) args.push("-d");
    const { stdout } = await promisify(execFile)("zstd",[...args,source],{encoding:"buffer",maxBuffer:limit,timeout:30000});
    return stdout;
  } finally { await rm(dir,{recursive:true,force:true}); }
}
export const encode = (base,input) => transform(base,input,maxChunkSize+65536,false);
export const decode = (base,input,limit) => transform(base,input,limit,true);

export async function dictionary(path,index) {
  const file = await open(path,"r");
  try {
    const data = Buffer.alloc(maxChunkSize);
    const { bytesRead } = await file.read(data,0,data.length,index*maxChunkSize);
    return data.subarray(0,bytesRead);
  } finally { await file.close(); }
}

export async function rebuild(config,candidate,dir,input,persist = storeChunk) {
  if (!/^[a-f0-9]{64}$/.test(input.baseId)) throw new Error("Invalid baseline ID");
  const target = candidate.files.find(f => f.sha256 === input.sha256 && f.size === input.size);
  const index = input.index;
  if (!target || !Number.isSafeInteger(index) || index < 0 || index >= target.chunks.length) throw new Error("Invalid target");
  const baseDir = join(config.root,input.baseId);
  let sealed;
  try { sealed = JSON.parse(await readFile(join(baseDir,"sealed.json"))); }
  catch(error) { if(error.code === "ENOENT") return { full:true }; throw error; }
  if (sealed.platform !== candidate.platform) throw new Error("Wrong platform");
  const stage = JSON.parse(await readFile(join(baseDir,"stage.json")));
  const base = stage.candidate.files.find(f => f.path === input.path && f.sha256 === input.oldSha256);
  if (!base) throw new Error("Baseline digest mismatch");
  if (!base.chunks[index]) return { full:true };
  const bytes = await dictionary(join(config.webRoot,sealed.version,sealed.platform,base.path),index);
  if (sha(bytes) !== base.chunks[index]) throw new Error("Corrupt sealed baseline");
  const size = Math.min(maxChunkSize,target.size-index*maxChunkSize);
  const output = await decode(bytes,Buffer.from(input.patch,"base64"),size);
  if (output.length !== size) throw new Error("Wrong target length");
  await persist(join(dir,"chunks"),target.chunks[index],output);
  return { full:false };
}
