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

/** 隧道终态字节快照：两字段分别对应发送端与接收端的上传口径。 */
export interface ReleaseUploadTunnelStats {
  /** 本地 socket/head 成功提交到 credit stream 的字节数（发送端上传口径）。 */
  submittedBytes: number;
  /** 从 credit stream 接收并成功写入 upstream socket 的字节数（接收端上传口径）。 */
  writtenBytes: number;
}

export function attachReleaseUploadTunnel(
  socket: Duplex,
  stream: ReleaseUploadCreditStream,
  head: Buffer,
  onFailure: (error: Error) => void,
  onClose?: (stats: ReleaseUploadTunnelStats) => void,
): void {
  let pending: Buffer | undefined;
  const incoming: Buffer[] = [];
  let incomingBytes = 0;
  let consumed = 0;
  let submittedBytes = 0;
  let writtenBytes = 0;
  let closed = false;
  let notified = false;
  const idle = setTimeout(() => close(new Error("release-upload.tunnelIdle")), IDLE_TIMEOUT_MS);
  idle.unref();

  function notifyTerminal(): void {
    if (notified) return;
    notified = true;
    try {
      onClose?.({ submittedBytes, writtenBytes });
    } catch {
      // 遥测回调异常不能阻断隧道资源回收。
    }
  }

  function close(error?: Error): void {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    socket.off("data", send);
    socket.off("drain", drain);
    stream.off("credit", flush);
    stream.off("data", receive);
    try {
      if (error) onFailure(error);
    } finally {
      // 先触发 stream/socket 关闭（含 association 收尾），再在终态快照上通知一次。
      socket.destroy();
      stream.destroy();
      notifyTerminal();
    }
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
        writtenBytes += data.length;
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
    submittedBytes += pending.length;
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
    const accepted = stream.tryWrite(data);
    if (closed) return;
    if (accepted) {
      submittedBytes += data.length;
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
  if (stream.destroyed) {
    close(new Error("release-upload.dataChannelClosed"));
    return;
  }
  if (socket.destroyed) {
    close(new Error("release-upload.tunnelClosed"));
    return;
  }
  if (head.length) send(head);
  if (!closed) socket.on("data", send);
  if (!closed && !pending) socket.resume();
}
