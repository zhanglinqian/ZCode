import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isAbsolute, join } from "node:path";
import { pairedDeviceIdSchema } from "@zcode/shared/paired-devices";
import type { ReleaseUploadEndpoint } from "./endpoint.js";
import { verifyWindowsPrivateDirectoryAcl } from "./windowsAcl.js";

const MAX_CONTROL_BODY_BYTES = 1024;
const RUN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

function respond(response: ServerResponse, status: number, result?: object): void {
  response.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
  response.end(JSON.stringify(result ?? {}));
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_CONTROL_BODY_BYTES) throw new Error("release-upload.controlBodyTooLarge");
    chunks.push(bytes);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("release-upload.invalidControlRequest");
  return value as Record<string, unknown>;
}

export async function startReleaseUploadControl(input: {
  createEndpoint(): Promise<ReleaseUploadEndpoint>;
  privateDirectory: string;
}): Promise<() => Promise<void>> {
  const { privateDirectory } = input;
  if (!isAbsolute(privateDirectory)) throw new Error("release-upload.controlDirectoryUnverified");
  await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
  const directory = await lstat(privateDirectory);
  if (
    !directory.isDirectory() ||
    (process.platform !== "win32" &&
      ((directory.mode & 0o077) !== 0 || directory.uid !== process.getuid?.()))
  ) {
    throw new Error("release-upload.controlDirectoryUnverified");
  }
  // control.json 内含 bearer capability，同机其它账户可读即等于拿到上传通道；Windows 的继承
  // ACL 可能把目录开放给 Users/Authenticated Users，必须在写文件前实测 DACL 而不是假定。
  await verifyWindowsPrivateDirectoryAcl(privateDirectory);

  const capability = randomBytes(32).toString("hex");
  const authorization = Buffer.from(`Bearer ${capability}`);
  const path = join(privateDirectory, "control.json");
  const file = await open(path, "wx", 0o600);
  let endpoint: ReleaseUploadEndpoint;
  let published: string | undefined;
  const server = createServer(
    { headersTimeout: 3_000, requestTimeout: 5_000, maxHeaderSize: 4096 },
    (request, response) => {
      const actual = Buffer.from(request.headers.authorization ?? "");
      if (actual.length !== authorization.length || !timingSafeEqual(actual, authorization)) {
        respond(response, 403);
        return;
      }
      void handle(request, response).catch(() => respond(response, 409));
    },
  );
  server.maxConnections = 8;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST" || !["/prepare", "/renew", "/stop"].includes(request.url ?? "")) {
      respond(response, 404);
      return;
    }
    const { runId, peerDeviceId, expiresAt } = await readBody(request);
    if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
      respond(response, 400);
      return;
    }
    if (request.url === "/prepare") {
      const peer = pairedDeviceIdSchema.safeParse(peerDeviceId);
      if (!peer.success || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) {
        respond(response, 400);
        return;
      }
      const descriptorPath = await endpoint.prepare({
        runId,
        peerDeviceId: peer.data,
        expiresAt,
        privateDirectory,
      });
      respond(response, 200, { descriptorPath });
      return;
    }
    if (request.url === "/renew") await endpoint.renew(runId);
    else await endpoint.stop(runId);
    respond(response, 200);
  }

  try {
    endpoint = await input.createEndpoint();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("release-upload.controlListenerUnavailable");
    const contents = JSON.stringify({ endpoint: `http://127.0.0.1:${address.port}`, capability });
    await file.writeFile(contents, "utf8");
    published = contents;
    await file.close();
  } catch (error) {
    server.close();
    await file.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw error;
  }

  return async () => {
    server.close();
    server.closeAllConnections();
    try {
      await endpoint.dispose();
    } finally {
      if (published && (await readFile(path, "utf8").catch(() => undefined)) === published)
        await unlink(path);
    }
  };
}
