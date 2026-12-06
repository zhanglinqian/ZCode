import { createHash, verify, sign } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");

export async function handoff(config, actor, method, path, payload) {
  const match = /^\/handoff\/([a-f0-9]{64})\/(record|signature|[a-f0-9]{64})$/.exec(path);
  if (!match) throw new Error("Invalid handoff task");
  const [, id, operation] = match;
  const root = join(config.root, id);
  const {owner, candidate} = JSON.parse(await readFile(join(root, "stage.json")));
  const file = candidate.files[0];
  if (candidate.platform !== "windows-x64" || candidate.files.length !== 1 ||
      !file.path.endsWith(".exe") || !file.size || file.size > 1024 ** 3) throw new Error("Expected one Windows installer");
  const signer = config.signers?.includes(actor);
  const signaturePath = join(root, "installer.sig");
  if (operation === "signature" && method === "GET" && owner === actor && config.identities[actor]?.includes("windows-x64")) {
    return {signature: await readFile(signaturePath,"utf8"), sha256:file.sha256};
  }
  if (!signer || actor === owner) throw new Error("Signer authorization required");
  if (method === "GET" && operation === "record") return {file,version:candidate.version};
  if (method === "GET" && file.chunks.includes(operation)) {
    const bytes = await readFile(join(root,"chunks",operation));
    if (hash(bytes) !== operation) throw new Error("Corrupt chunk");
    return {chunk:bytes.toString("base64")};
  }
  if (method !== "POST" || operation !== "signature" || payload.sha256 !== file.sha256) throw new Error("Invalid signature submission");
  const chunks = [];
  let size = 0;
  for (const digest of file.chunks) {
    const bytes = await readFile(join(root,"chunks",digest));
    size += bytes.length;
    if (size > file.size || hash(bytes) !== digest) throw new Error("Corrupt installer");
    chunks.push(bytes);
  }
  const bytes = Buffer.concat(chunks);
  if (size !== file.size || hash(bytes) !== file.sha256 || !verify(null,bytes,await readFile(config.publicKey),Buffer.from(payload.signature,"base64"))) throw new Error("Invalid signature");
  try { await writeFile(signaturePath,payload.signature,{flag:"wx",mode:0o600,flush:true}); }
  catch(error) { if(error.code !== "EEXIST" || await readFile(signaturePath,"utf8") !== payload.signature) throw error; }
  return {sha256:file.sha256};
}

export async function signTask(request,id,approved,keyPath) {
  const path = "/handoff/"+id+"/";
  const {file,version} = await request("GET",path+"record");
  if (approved.id !== id || approved.version !== version || approved.sha256 !== file.sha256 || approved.filename !== file.path || approved.size !== file.size) throw new Error("Build approval mismatch");
  const chunks = [];
  let size = 0;
  for (const digest of file.chunks) {
    const bytes = Buffer.from((await request("GET",path+digest)).chunk,"base64");
    size += bytes.length;
    if(size > approved.size || hash(bytes) !== digest) throw new Error("Download mismatch");
    chunks.push(bytes);
  }
  const bytes = Buffer.concat(chunks);
  if(size !== approved.size || hash(bytes) !== approved.sha256) throw new Error("Installer mismatch");
  const pem = (await readFile(keyPath,"utf8")).match(/-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/)?.[0];
  if(!pem) throw new Error("Missing signing key");
  return request("POST",path+"signature",JSON.stringify({sha256:file.sha256,signature:sign(null,bytes,pem).toString("base64")}));
}
