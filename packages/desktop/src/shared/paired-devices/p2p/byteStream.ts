import type { EventEmitter } from "node:events";

/** 与桌面 relay ByteStream 结构兼容，DataChannel 消息边界不会泄漏给会话层。 */
export interface PairedDeviceP2pByteStream extends EventEmitter {
  readonly destroyed: boolean;
  write(chunk: Buffer): void;
  setNoDelay(): void;
  end(): void;
  destroy(error?: Error): void;
}
