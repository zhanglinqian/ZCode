import { EventEmitter } from "node:events";
import type { RTCDataChannel } from "werift";
import type { PairedDeviceP2pByteStream } from "../p2p/contract.js";

export const RELEASE_UPLOAD_CREDIT_WINDOW_BYTES = 1024 * 1024;
export const RELEASE_UPLOAD_MAX_FRAME_BYTES = 16 * 1024;

const MAX_DATA_BYTES = RELEASE_UPLOAD_MAX_FRAME_BYTES - 1;
const MAX_RAW_BUFFERED_BYTES = 2 * RELEASE_UPLOAD_CREDIT_WINDOW_BYTES;
const DATA_FRAME = 0;
const CREDIT_FRAME = 1;
const CREDIT_FRAME_BYTES = 9;

// 窗口初值由两端隐式授予。每条二进制消息是 type + payload，或 type + uint64 BE 累计授权字节数。
type CreditChannel = Pick<
  RTCDataChannel,
  | "ordered"
  | "maxRetransmits"
  | "maxPacketLifeTime"
  | "readyState"
  | "bufferedAmount"
  | "onMessage"
  | "stateChange"
  | "send"
  | "close"
>;

export interface ReleaseUploadCreditStream extends PairedDeviceP2pByteStream {
  readonly writableCredit: number;
  /** 每次最多提交一个窗口。额度不足时返回 false，等待 `credit` 后重试同一块。 */
  tryWrite(chunk: Buffer): boolean;
  /** 在安装 TCP data listener 前切换。默认握手模式在同步 data 交付后返还额度。 */
  setManualConsumption(): void;
  /** TCP write callback 完成且无需等待 drain 后，每个已交付字节只返还一次。 */
  consume(bytes: number): void;
}

export class ReleaseUploadCreditError extends Error {
  constructor(
    reason: string,
    readonly terminal: boolean,
  ) {
    super(`paired-device.release-upload.${reason}`);
    this.name = "ReleaseUploadCreditError";
  }
}

class CreditStream extends EventEmitter implements ReleaseUploadCreditStream {
  private closed = false;
  private manualConsumption = false;
  // sent - (peerGranted - window) 和 received - consumed 各不超过 window，双向最多 2 MiB。
  private sentBytes = 0;
  private peerGrantedBytes = RELEASE_UPLOAD_CREDIT_WINDOW_BYTES;
  private grantedBytes = RELEASE_UPLOAD_CREDIT_WINDOW_BYTES;
  private receivedBytes = 0;
  private deliveredBytes = 0;
  private consumedBytes = 0;
  private pendingData: Buffer | undefined;
  private pendingBytes = 0;
  private readonly unsubscribe: Array<() => void>;

  constructor(
    private readonly channel: CreditChannel,
    private readonly onClosed?: (error?: Error) => void,
  ) {
    super();
    this.unsubscribe = [
      channel.onMessage.subscribe((message) => this.receive(message)).unSubscribe,
      channel.stateChange.subscribe((state) => {
        if (state === "closing" || state === "closed") this.destroy();
      }).unSubscribe,
    ];
    this.on("newListener", this.onNewListener);
  }

  get destroyed(): boolean {
    return this.closed;
  }

  get writableCredit(): number {
    return this.closed ? 0 : this.peerGrantedBytes - this.sentBytes;
  }

  setNoDelay(): void {}

  write(chunk: Buffer): void {
    if (!this.tryWrite(chunk) && !this.closed) this.fail("handshakeCreditExhausted", false);
  }

  tryWrite(chunk: Buffer): boolean {
    if (this.closed || chunk.length > this.writableCredit) return false;
    for (let offset = 0; offset < chunk.length; offset += MAX_DATA_BYTES) {
      const bytes = Math.min(MAX_DATA_BYTES, chunk.length - offset);
      const frame = Buffer.allocUnsafe(bytes + 1);
      frame[0] = DATA_FRAME;
      chunk.copy(frame, 1, offset, offset + bytes);
      this.sentBytes += bytes;
      if (!this.sendFrame(frame)) return false;
    }
    return true;
  }

  setManualConsumption(): void {
    this.manualConsumption = true;
  }

  consume(bytes: number): void {
    if (this.closed) return;
    if (!this.manualConsumption) {
      this.fail("manualConsumptionRequired", true);
      return;
    }
    this.returnCredit(bytes);
  }

  end(): void {
    this.destroy();
  }

  destroy(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.off("newListener", this.onNewListener);
    this.pendingData = undefined;
    this.pendingBytes = 0;
    try {
      if (this.channel.readyState === "open") this.channel.close();
    } catch {
      // PeerConnection 仍由 onClosed 回收。
    }
    try {
      this.onClosed?.(error);
    } catch {
      // 上层清理异常不能阻止 ByteStream 关闭通知。
    }
    try {
      if (error && this.listenerCount("error") > 0) this.emit("error", error);
    } finally {
      this.emit("close");
    }
  }

  private readonly onNewListener = (event: string | symbol): void => {
    if (event === "data" && this.pendingBytes > 0) queueMicrotask(() => this.flushPending());
  };

  private receive(message: string | Buffer): void {
    if (this.closed) return;
    if (
      !Buffer.isBuffer(message) ||
      message.length < 2 ||
      message.length > RELEASE_UPLOAD_MAX_FRAME_BYTES
    ) {
      this.fail("invalidFrame", true);
      return;
    }
    if (message[0] === CREDIT_FRAME && message.length === CREDIT_FRAME_BYTES) {
      const grantedBytes = Number(message.readBigUInt64BE(1));
      if (
        !Number.isSafeInteger(grantedBytes) ||
        grantedBytes <= this.peerGrantedBytes ||
        grantedBytes - RELEASE_UPLOAD_CREDIT_WINDOW_BYTES > this.sentBytes
      ) {
        this.fail("invalidPeerCredit", true);
        return;
      }
      this.peerGrantedBytes = grantedBytes;
      this.emit("credit", this.writableCredit);
      return;
    }
    if (message[0] !== DATA_FRAME) {
      this.fail("invalidFrame", true);
      return;
    }
    const data = message.subarray(1);
    if (data.length > this.grantedBytes - this.receivedBytes) {
      this.fail("receiveCreditExceeded", true);
      return;
    }
    this.receivedBytes += data.length;
    if (this.pendingBytes === 0 && this.listenerCount("data") > 0) {
      this.deliver(data);
      return;
    }
    // 等待握手/转发监听器接管时只保存一个窗口。合并小帧，避免按帧持有队列对象。
    this.pendingData ??= Buffer.allocUnsafe(RELEASE_UPLOAD_CREDIT_WINDOW_BYTES);
    data.copy(this.pendingData, this.pendingBytes);
    this.pendingBytes += data.length;
    this.flushPending();
  }

  private flushPending(): void {
    if (!this.pendingData || this.listenerCount("data") === 0) return;
    const data = this.pendingData.subarray(0, this.pendingBytes);
    this.pendingData = undefined;
    this.pendingBytes = 0;
    this.deliver(data);
  }

  private deliver(data: Buffer): void {
    const manualConsumption = this.manualConsumption;
    if (manualConsumption) this.deliveredBytes += data.length;
    try {
      this.emit("data", data);
    } catch {
      this.fail("dataConsumerFailed", true);
      return;
    }
    if (this.closed || manualConsumption) return;
    this.deliveredBytes += data.length;
    this.returnCredit(data.length);
  }

  private returnCredit(bytes: number): void {
    if (
      !Number.isSafeInteger(bytes) ||
      bytes <= 0 ||
      bytes > this.deliveredBytes - this.consumedBytes ||
      !Number.isSafeInteger(this.grantedBytes + bytes)
    ) {
      this.fail("invalidConsumption", true);
      return;
    }
    this.consumedBytes += bytes;
    this.grantedBytes += bytes;
    const frame = Buffer.allocUnsafe(CREDIT_FRAME_BYTES);
    frame[0] = CREDIT_FRAME;
    frame.writeBigUInt64BE(BigInt(this.grantedBytes), 1);
    this.sendFrame(frame);
  }

  private sendFrame(frame: Buffer): boolean {
    if (this.channel.readyState !== "open") {
      this.fail("dataChannelClosed", false);
      return false;
    }
    // bufferedAmount 只用于本地排队上限。对端累计授权是发送额度的唯一来源。
    if (this.channel.bufferedAmount + frame.length > MAX_RAW_BUFFERED_BYTES) {
      this.fail("rawSendQueueExceeded", true);
      return false;
    }
    try {
      this.channel.send(frame);
    } catch {
      this.fail("dataChannelWriteFailed", false);
    }
    return !this.closed;
  }

  private fail(reason: string, terminal: boolean): void {
    this.destroy(new ReleaseUploadCreditError(reason, terminal));
  }
}

/** 只接管已打开、独占的可靠有序 bulk channel。onClosed 由 association owner 用来回收 PeerConnection。 */
export function createReleaseUploadCreditStream(
  channel: CreditChannel,
  onClosed?: (error?: Error) => void,
): ReleaseUploadCreditStream {
  if (!channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null) {
    throw new ReleaseUploadCreditError("unreliableDataChannel", true);
  }
  if (channel.readyState !== "open") throw new ReleaseUploadCreditError("dataChannelClosed", false);
  return new CreditStream(channel, onClosed);
}
