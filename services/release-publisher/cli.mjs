import { signTask } from "./handoff.mjs";
import { encode, dictionary } from "./delta.mjs";
import { createReadStream } from "node:fs";
import https from "node:https";
import { createHash } from "node:crypto";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inventory } from "./inventory.mjs";
import { maxChunkSize } from "./chunks.mjs";

async function* blocks(path) {
  const file = await open(path);
  try {
    for (;;) {
      const bytes = Buffer.allocUnsafe(maxChunkSize);
      let size = 0;
      while (size < bytes.length) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size) yield bytes.subarray(0, size);
      if (size < bytes.length) break;
    }
  } finally {
    await file.close();
  }
}

export async function run(config, action, platform, version, dir) {
  const agent = new https.Agent(Object.fromEntries(await Promise.all(["ca","cert","key"].map(async k => [k, await readFile(config[k])]))));
  function request(method, path, data) {
    return new Promise((resolve, reject) => {
      const req = https.request(new URL(path, config.endpoint), { agent, method }, res => {
        let text = "";
        res.setEncoding("utf8").on("data", part => text += part).on("error", reject).on("end", () => {
          try {
            if (res.statusCode !== 200) throw new Error("HTTP " + res.statusCode);
            resolve(JSON.parse(text));
          } catch (error) { reject(error); }
        });
      });
      req.on("error", reject).end(data);
    });
  }
  try {
    if (action === "sign-task") return await signTask(request,platform,JSON.parse(await readFile(version)),config.signingKey);
    if (action === "collect-signature") {
      const result = await request("GET","/handoff/"+platform+"/signature");
      const bytes = await readFile(version);
      if (createHash("sha256").update(bytes).digest("hex") !== result.sha256) throw new Error("Local installer mismatch");
      await writeFile(version+".sig",result.signature,{flag:"wx"});
      return {sha256:result.sha256};
    }
    if (action === "seal") return await request("POST","/seal",JSON.stringify({id:platform}));
    if (["promote","rollback"].includes(action)) return await request("POST","/"+action,JSON.stringify({id:platform,expected:version === "null" ? null : version,key:dir}));
    if (action === "status") return await request("GET", "/status/" + platform);
    if (!["stage","upload"].includes(action)) throw new Error("expected stage/upload/status");
    const files = await inventory(dir);
    for (const f of files) {
      f.chunks = [];
      for await (const bytes of blocks(join(dir, f.path))) f.chunks.push(createHash("sha256").update(bytes).digest("hex"));
    }
    const { id } = await request("POST", "/stage", JSON.stringify({ platform, version, files }));
    if (action === "upload") {
      const missing = new Set((await request("GET", "/status/" + id)).missing);
      for (const f of files) {
        if (!f.chunks.some(d => missing.has(d))) continue;
        const base = config.deltaBase?.target === f.path ? config.deltaBase : null;
        let oldSha256;
        if (base) {
          const hash = createHash("sha256");
          for await (const part of createReadStream(base.local)) hash.update(part);
          oldSha256 = hash.digest("hex");
        }
        let index = 0;
        for await (const bytes of blocks(join(dir, f.path))) {
          const digest = f.chunks[index++];
          if (!missing.delete(digest)) continue;
          if (oldSha256) {
            const dict = await dictionary(base.local,index-1);
            if (dict.length) {
              const patch = await encode(dict,bytes);
              if (patch.length * 4 / 3 < bytes.length) {
                const response = await request("POST","/delta/"+id,JSON.stringify({baseId:base.id,path:base.path,oldSha256,index:index-1,size:f.size,sha256:f.sha256,patch:patch.toString("base64")}));
                if (!response.full) continue;
                oldSha256 = null;
              }
            }
          }
          await request("PUT", "/upload/" + id + "/" + digest, bytes);
        }
      }
    }
    return { id, ...await request("GET", "/status/" + id) };
  } finally { agent.destroy(); }
}

if (import.meta.main) {
  const [config, ...args] = process.argv.slice(2);
  console.log(JSON.stringify(await run(JSON.parse(await readFile(config)), ...args)));
}
