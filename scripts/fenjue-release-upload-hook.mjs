import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOOK_URL = "FENJUE_RELEASE_UPLOAD_HOOK_URL";
const HOOK_TOKEN = "FENJUE_RELEASE_UPLOAD_HOOK_TOKEN";
const SCRIPT = fileURLToPath(import.meta.url);
const MAX_REQUEST_BYTES = 32_768;
const VALUE_FLAGS = new Set([
  "-endpoint",
  "-ca",
  "-cert",
  "-key",
  "-release-key",
  "-state",
  "-product",
]);

function isUpload(args) {
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) return false;
  let index = 0;
  while (VALUE_FLAGS.has(args[index]) && index + 1 < args.length) index += 2;
  return args[index] === "upload" && args.length === index + 4;
}

// wrapper 保留 stage 和 seal。仅向 supervisor 委托一次 upload，并原样收回退出码。
export async function openUploadHook(upload) {
  const token = randomBytes(32).toString("hex");
  let active;
  let exitCode;
  let uploadError;
  const server = createServer(async (req, res) => {
    if (
      req.method !== "POST" ||
      req.url !== "/upload" ||
      req.headers.authorization !== `Bearer ${token}`
    ) {
      res.writeHead(404).end();
      return;
    }
    const size = Number(req.headers["content-length"]);
    if (!Number.isInteger(size) || size < 1 || size > MAX_REQUEST_BYTES) {
      res.writeHead(400).end();
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const submission = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const { args, cwd } = submission;
      if (active || !isUpload(args) || typeof cwd !== "string" || !isAbsolute(cwd)) {
        res.writeHead(400).end();
        return;
      }
      active = upload(args, cwd).catch((error) => {
        uploadError = error;
        throw error;
      });
      exitCode = await active;
      res.end(String(exitCode));
    } catch {
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    env: {
      [HOOK_URL]: `http://127.0.0.1:${server.address().port}/upload`,
      [HOOK_TOKEN]: token,
      FENJUE_RELEASE_UPLOAD_NODE: process.execPath,
      FENJUE_RELEASE_UPLOAD_SCRIPT: SCRIPT,
    },
    get exitCode() {
      if (uploadError) throw uploadError;
      return exitCode;
    },
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      await active?.catch(() => {});
    },
  };
}

async function forwardUpload(args) {
  const body = JSON.stringify({ args, cwd: process.cwd() });
  return new Promise((resolve, reject) => {
    const req = request(process.env[HOOK_URL], {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env[HOOK_TOKEN]}`,
        "Content-Length": Buffer.byteLength(body),
      },
    });
    req.once("error", reject);
    req.once("response", async (response) => {
      try {
        let text = "";
        for await (const chunk of response) text += chunk;
        if (response.statusCode !== 200 || !/^\d{1,3}$/.test(text)) {
          throw new Error("upload supervisor rejected the request");
        }
        resolve(Number(text));
      } catch (error) {
        reject(error);
      }
    });
    req.end(body);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await forwardUpload(process.argv.slice(2));
  } catch {
    console.error("[release-upload-hook] upload supervisor unavailable or rejected the request");
    process.exitCode = 1;
  }
}
