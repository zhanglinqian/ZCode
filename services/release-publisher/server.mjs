import { handoff } from "./handoff.mjs";
import { rebuild } from "./delta.mjs";
import https from "node:https";
import { createHash } from "node:crypto";
import { mkdir, readFile, link, unlink, readdir, statfs, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { storeChunk, maxChunkSize } from "./chunks.mjs";

import { seal, switchRelease, recover } from "./release.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function body(req, limit) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw new Error("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function uploadServer(config, tls) {
  let writer = Promise.resolve();
  function serialize(action) {
    const result = writer.then(action);
    writer = result.catch(() => {});
    return result;
  }
  async function withCapacity(bytes, action) {
    return serialize(async () => {
      const reserve = config.reserveBytes ?? 2 ** 30;
      if (!Number.isSafeInteger(reserve) || reserve < 0) throw new Error("Invalid reserveBytes");
      const disk = await statfs(config.root, { bigint: true });
      // 所有大文件写入共用同一队列，防止并发请求重复使用同一份可用空间。
      if (disk.bavail * disk.bsize < BigInt(bytes) + BigInt(reserve)) {
        throw Object.assign(new Error("Insufficient release storage"), { code: "ENOSPC" });
      }
      return action();
    });
  }
  return https.createServer({ ...tls, requestCert: true, rejectUnauthorized: true }, async (req, res) => {
    const owner = req.socket.getPeerCertificate().fingerprint256;
    const platforms = config.identities[owner];
    try {
      
      let result;
      if (req.url.startsWith("/handoff/")) {
        result = await handoff(config,owner,req.method,req.url,req.method === "POST" ? JSON.parse(await body(req,2048)) : null);
      } else if (req.method === "POST" && ["/seal","/promote","/rollback"].includes(req.url)) {
        const input = JSON.parse(await body(req,8192));
        if (typeof input.id !== "string" || !/^[a-f0-9]{64}$/.test(input.id)) throw new Error("invalid id");
        const {owner: creator,candidate} = JSON.parse(await readFile(join(config.root,input.id,"stage.json")));
        if (req.url === "/seal") {
          if (creator !== owner || !platforms?.includes(candidate.platform)) throw new Error("forbidden");
          result = await withCapacity(candidate.files.reduce((n, f) => n + f.size, 0), () => seal(config,input.id));
        } else {
          const operation = req.url.slice(1);
          if (!config.operators?.[owner]?.[operation]?.includes(candidate.platform)) throw new Error("forbidden");
          result = await serialize(async () => {
            await recover(config);
            return switchRelease(config,{...input,operation,actor:owner});
          });
        }
      } else if (!Array.isArray(platforms)) throw new Error("unknown identity");
      else if (req.method === "POST" && req.url === "/stage") {
        const candidate = JSON.parse(await body(req, 1024 * 1024));
        if (!platforms.includes(candidate.platform) || !Array.isArray(candidate.files) ||
            !candidate.files.length || candidate.files.length > 128) throw new Error("invalid candidate");
        for (const f of candidate.files) {
          if (!Number.isSafeInteger(f.size) || f.size < 0 || f.size > 2 ** 32 ||
              typeof f.path !== "string" || !f.path.split("/").every(p => /^[a-zA-Z0-9][a-zA-Z0-9._ +()-]{0,200}$/.test(p)) ||
              !/^[a-f0-9]{64}$/.test(f.sha256) || !Array.isArray(f.chunks) ||
              f.chunks.length !== Math.ceil(f.size / maxChunkSize) ||
              !f.chunks.every(d => /^[a-f0-9]{64}$/.test(d))) throw new Error("invalid file");
        }
        const data = JSON.stringify({ owner, candidate });
        const id = hash(data);
        const dir = join(config.root, id);
        await withCapacity(Buffer.byteLength(data) + 16384, async () => {
          await mkdir(join(dir, "chunks"), { recursive: true, mode: 0o700 });
          const temp = join(dir, randomUUID());
          await writeFile(temp, data, { flag: "wx", mode: 0o600 });
          try { await link(temp, join(dir, "stage.json")); }
          catch (e) { if (e.code !== "EEXIST") throw e; }
          finally { await unlink(temp); }
        });
        result = { id };
      } else {
        const match = /^\/(status|upload|delta)\/([a-f0-9]{64})(?:\/([a-f0-9]{64}))?$/.exec(req.url);
        if (!match) throw new Error("unknown route");
        const dir = join(config.root, match[2]);
        const { owner: creator, candidate } = JSON.parse(await readFile(join(dir, "stage.json")));
        if (creator !== owner || !platforms.includes(candidate.platform)) throw new Error("forbidden");
        const chunks = new Set(candidate.files.flatMap(f => f.chunks));
        if (match[1] === "delta" && req.method === "POST" && !match[3]) {
          const input = JSON.parse(await body(req, 6 * 1024 * 1024));
          result = await withCapacity(maxChunkSize, () => rebuild(config,candidate,dir,input));
        } else if (match[1] === "status" && req.method === "GET" && !match[3]) {
          for (const digest of await readdir(join(dir, "chunks"))) chunks.delete(digest);
          result = { missing: [...chunks] };
        } else if (match[1] === "upload" && req.method === "PUT" && chunks.has(match[3])) {
          const bytes = await body(req, maxChunkSize);
          await withCapacity(bytes.length, () => storeChunk(join(dir, "chunks"), match[3], bytes));
          result = {};
        } else throw new Error("invalid operation");
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(error.code === "ENOSPC" ? 507 : 400).end("request rejected");
    }
  });
}

if (import.meta.main) {
  const config = JSON.parse(await readFile(process.argv[2]));
  if (!config.host || ["0.0.0.0", "::"].includes(config.host)) throw new Error("explicit tunnel address required");
  const tls = Object.fromEntries(await Promise.all(["ca","cert","key"].map(async k => [k, await readFile(config[k])])));
  await recover(config);
  uploadServer(config, tls).listen(config.port, config.host);
}
