/** 字节流上的帧边界：4 字节大端长度 + UTF-8 JSON。中继与 LAN 直连共用，避免两套拆包逻辑。 */
const LENGTH_PREFIX_BYTES = 4;
/** 单帧上限对应 deviceSessionDataFrame 的 ciphertext 上限（18 MiB base64）。 */
const MAX_FRAME_BYTES = 25 * 1024 * 1024;

export function encodeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length > MAX_FRAME_BYTES) throw new Error("paired-device.frame.tooLarge");
  const header = Buffer.alloc(LENGTH_PREFIX_BYTES);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function createFrameDecoder(onFrame: (value: unknown) => void): {
  push(chunk: Buffer): void;
} {
  let pending: Buffer<ArrayBuffer> = Buffer.alloc(0);
  return {
    push(chunk) {
      // Buffer.from 做一次拷贝，得到自持内存的 Buffer<ArrayBuffer>，避免外部内存视图跨 chunk 复用。
      pending = Buffer.from(pending.length ? Buffer.concat([pending, chunk]) : chunk);
      for (;;) {
        if (pending.length < LENGTH_PREFIX_BYTES) return;
        const length = pending.readUInt32BE(0);
        if (length > MAX_FRAME_BYTES) throw new Error("paired-device.frame.tooLarge");
        if (pending.length < LENGTH_PREFIX_BYTES + length) return;
        const body = pending.subarray(LENGTH_PREFIX_BYTES, LENGTH_PREFIX_BYTES + length);
        pending = pending.subarray(LENGTH_PREFIX_BYTES + length);
        onFrame(JSON.parse(body.toString("utf8")) as unknown);
      }
    },
  };
}
