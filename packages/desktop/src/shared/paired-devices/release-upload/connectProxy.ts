import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { Socket } from "node:net";
import type { Duplex } from "node:stream";

export const RELEASE_PUBLISHER_AUTHORITY = "10.9.0.6:8443";
const CONNECT_TIMEOUT_MS = 10_000;
const MAX_PENDING_CLIENTS = 8;

export type ReleaseUploadFailure = "connectivity" | "terminal";

export interface ReleaseUploadProxyOptions {
  runId: string;
  capability: string;
  isLeaseCurrent(): boolean;
  signal: AbortSignal;
  openTunnel(signal: AbortSignal): Promise<(socket: Duplex, head: Buffer) => void>;
  classifyFailure(error: unknown): ReleaseUploadFailure;
}

export interface ReleaseUploadProxy {
  endpoint: string;
  close(): void;
  reportFailure(error: unknown): void;
}

function authorized(headers: IncomingHttpHeaders, capability: string): boolean {
  const header = headers["proxy-authorization"];
  if (typeof header !== "string") return false;
  const supplied = Buffer.from(header, "utf8");
  const expected = Buffer.from(`Bearer ${capability}`, "utf8");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export async function createReleaseUploadProxy(
  options: ReleaseUploadProxyOptions,
): Promise<ReleaseUploadProxy> {
  options.signal.throwIfAborted();
  const sockets = new Set<Duplex>();
  let attempted = false;
  let closed = false;
  let failure: ReleaseUploadFailure | undefined;
  const server = createServer(
    { maxHeaderSize: 4096, insecureHTTPParser: false },
    (request, response) => {
      if (
        request.method !== "GET" ||
        request.url !== `/release-upload/${options.runId}/status` ||
        !authorized(request.headers, options.capability) ||
        !options.isLeaseCurrent()
      ) {
        response.writeHead(403, { Connection: "close" }).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      response.end(JSON.stringify({ failure: failure ?? null }));
    },
  );
  server.maxConnections = MAX_PENDING_CLIENTS;
  server.headersTimeout = CONNECT_TIMEOUT_MS;
  server.requestTimeout = CONNECT_TIMEOUT_MS;

  function close(): void {
    if (closed) return;
    closed = true;
    failure = "terminal";
    options.signal.removeEventListener("abort", close);
    server.close();
    for (const socket of sockets) socket.destroy();
  }

  function reportFailure(error: unknown): void {
    if (failure === "terminal") return;
    failure = options.isLeaseCurrent() ? options.classifyFailure(error) : "terminal";
  }

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("connect", (request, socket, head) => {
    if (
      closed ||
      attempted ||
      request.url !== RELEASE_PUBLISHER_AUTHORITY ||
      !authorized(request.headers, options.capability) ||
      !options.isLeaseCurrent()
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    attempted = true;
    socket.pause();
    const requestAbort = new AbortController();
    const abort = () => requestAbort.abort();
    const timeout = setTimeout(abort, CONNECT_TIMEOUT_MS);
    let established = false;
    socket.once("close", abort);
    void options
      .openTunnel(AbortSignal.any([options.signal, requestAbort.signal]))
      .then((attach) => {
        if (closed || !options.isLeaseCurrent() || requestAbort.signal.aborted) {
          throw new Error("release-upload.connectCancelled");
        }
        if (socket instanceof Socket) socket.setTimeout(0);
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        established = true;
        attach(socket, head);
      })
      .catch((error: unknown) => {
        reportFailure(error);
        if (established) socket.destroy();
        else if (!socket.destroyed)
          socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      })
      .finally(() => clearTimeout(timeout));
  });

  options.signal.addEventListener("abort", close, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    options.signal.throwIfAborted();
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("release-upload.listenerUnavailable");
    return { endpoint: `http://127.0.0.1:${address.port}`, close, reportFailure };
  } catch (error) {
    close();
    throw error;
  }
}
