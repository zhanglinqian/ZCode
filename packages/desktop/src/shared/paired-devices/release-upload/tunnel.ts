import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  RELEASE_UPLOAD_CREDIT_WINDOW_BYTES,
  type ReleaseUploadCreditStream,
} from "./creditStream.js";

const SOCKET_QUEUE_LIMIT = 256 * 1024;
const IDLE_TIMEOUT_MS = 60_000;

export function openReleasePublisherSocket(signal: AbortSignal): Promise<Socket> {
  signal.throwIfAborted();
  const socket = connect({ host: "127.0.0.1", port: 8443, signal });
  if (
    socket.readableHighWaterMark > SOCKET_QUEUE_LIMIT ||
    socket.writableHighWaterMark > SOCKET_QUEUE_LIMIT
  ) {
    socket.destroy();
    throw new Error("release-upload.socketQueueExceeded");
  }
  socket.pause();
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("release-upload.upstreamClosed")));
  });
}

export function attachReleaseUploadTunnel(
  socket: Duplex,
  stream: ReleaseUploadCreditStream,
  head: Buffer,
  onFailure: (error: Error) => void,
): void {
  let pending: Buffer | undefined;
  const incoming: Buffer[] = [];
  let incomingBytes = 0;
  let consumed = 0;
  let closed = false;
  const idle = setTimeout(() => close(new Error("release-upload.tunnelIdle")), IDLE_TIMEOUT_MS);
  idle.unref();

  function close(error?: Error): void {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    socket.off("data", send);
    socket.off("drain", drain);
    stream.off("credit", flush);
    stream.off("data", receive);
    if (error) onFailure(error);
    socket.destroy();
    stream.destroy();
  }

  function grant(): void {
    if (closed || socket.writableNeedDrain || consumed === 0) return;
    const bytes = consumed;
    consumed = 0;
    stream.consume(bytes);
    idle.refresh();
  }

  function writeIncoming(): void {
    while (!closed && !socket.writableNeedDrain && incoming.length) {
      const data = incoming[0]!;
      if (socket.writableLength + data.length > SOCKET_QUEUE_LIMIT) return;
      incoming.shift();
      incomingBytes -= data.length;
      socket.write(data, (error?: Error | null) => {
        if (closed) return;
        if (error) {
          close(error);
          return;
        }
        consumed += data.length;
        grant();
        writeIncoming();
      });
    }
  }

  function receive(data: Buffer): void {
    if (closed) return;
    if (incomingBytes + data.length > RELEASE_UPLOAD_CREDIT_WINDOW_BYTES) {
      close(new Error("release-upload.socketQueueExceeded"));
      return;
    }
    incoming.push(data);
    incomingBytes += data.length;
    writeIncoming();
  }

  function drain(): void {
    grant();
    writeIncoming();
  }

  function flush(): void {
    if (closed || !pending) return;
    if (!stream.tryWrite(pending)) return;
    pending = undefined;
    idle.refresh();
    socket.resume();
  }

  function send(data: Buffer): void {
    if (closed) return;
    if (pending || data.length > SOCKET_QUEUE_LIMIT) {
      close(new Error("release-upload.socketReadOverflow"));
      return;
    }
    if (stream.tryWrite(data)) {
      idle.refresh();
      return;
    }
    pending = data;
    socket.pause();
  }

  stream.setManualConsumption();
  socket.on("drain", drain);
  socket.once("error", close);
  socket.once("close", () => close(new Error("release-upload.tunnelClosed")));
  stream.once("error", close);
  stream.once("close", () => close(new Error("release-upload.dataChannelClosed")));
  stream.on("credit", flush);
  stream.on("data", receive);
  if (head.length) send(head);
  if (!closed) socket.on("data", send);
  if (!closed && !pending) socket.resume();
}
