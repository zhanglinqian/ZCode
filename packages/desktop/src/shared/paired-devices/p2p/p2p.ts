import { EventEmitter } from "node:events";
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { RTCPeerConnection, type RTCDataChannel } from "werift";
import type {
  PairedDeviceP2pByteStream,
  PairedDeviceP2pContract,
  PairedDeviceP2pEncryptedKind,
  PairedDeviceP2pEphemeralKeyPair,
  PairedDeviceP2pSignalCipher,
  PairedDeviceP2pSignalContext,
} from "./contract.js";

const MAX_SIGNAL_SEQUENCE = 64;
const MAX_DATA_CHANNEL_MESSAGE_BYTES = 16 * 1024;
const MAX_QUEUED_BYTES = 8 * 1024 * 1024;
const DATA_CHANNEL_HIGH_WATER_BYTES = 512 * 1024;
const DATA_CHANNEL_LOW_WATER_BYTES = 128 * 1024;
const SIGNAL_KEY_BYTES = 32;
const SIGNAL_NONCE_BYTES = 12;
const SIGNAL_TAG_BYTES = 16;

function decodeBase64(value: string, expectedBytes: number): Buffer {
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== expectedBytes || decoded.toString("base64") !== value)
    throw new Error("paired-device.p2p.invalidKeyMaterial");
  return decoded;
}

function signalNonce(sequence: number): Buffer {
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > MAX_SIGNAL_SEQUENCE)
    throw new Error("paired-device.p2p.signalSequenceInvalid");
  const nonce = Buffer.alloc(SIGNAL_NONCE_BYTES);
  nonce.writeUInt32BE(sequence, SIGNAL_NONCE_BYTES - 4);
  return nonce;
}

function signalAad(
  context: PairedDeviceP2pSignalContext,
  kind: PairedDeviceP2pEncryptedKind,
  sequence: number,
): Buffer {
  const initiator = context.role === "host" ? context.localDeviceId : context.peerDeviceId;
  const target = context.role === "host" ? context.peerDeviceId : context.localDeviceId;
  return Buffer.from([
    "zcode-paired-p2p-signal-aead/v1",
    context.productId,
    initiator,
    target,
    context.negotiationId,
    kind,
    String(sequence),
  ].join("\n"), "utf8");
}

function deriveSignalCipher(context: PairedDeviceP2pSignalContext): PairedDeviceP2pSignalCipher {
  const privateKey = createPrivateKey({
    key: Buffer.from(context.ephemeralPrivateKey, "base64"),
    format: "der",
    type: "pkcs8",
  });
  const peerPublicKey = createPublicKey({
    key: Buffer.from(context.peerEphemeralPublicKey, "base64"),
    format: "der",
    type: "spki",
  });
  const sharedSecret = diffieHellman({ privateKey, publicKey: peerPublicKey });
  const initiatorNonce = decodeBase64(context.initiatorNonce, 16);
  const responderNonce = decodeBase64(context.responderNonce, 16);
  const initiator = context.role === "host" ? context.localDeviceId : context.peerDeviceId;
  const target = context.role === "host" ? context.peerDeviceId : context.localDeviceId;
  const info = Buffer.from([
    "zcode-paired-p2p-signal-key/v1",
    context.productId,
    initiator,
    target,
    context.negotiationId,
    context.initiatorNonce,
    context.responderNonce,
  ].join("\n"), "utf8");
  const keyMaterial = Buffer.from(hkdfSync(
    "sha256",
    sharedSecret,
    Buffer.concat([initiatorNonce, responderNonce]),
    info,
    SIGNAL_KEY_BYTES * 2,
  ));
  const sendKey = context.role === "host"
    ? keyMaterial.subarray(0, SIGNAL_KEY_BYTES)
    : keyMaterial.subarray(SIGNAL_KEY_BYTES);
  const receiveKey = context.role === "host"
    ? keyMaterial.subarray(SIGNAL_KEY_BYTES)
    : keyMaterial.subarray(0, SIGNAL_KEY_BYTES);
  let sentSequence = 0;
  let receivedSequence = 0;

  return {
    seal(kind, plaintext) {
      const sequence = ++sentSequence;
      const nonce = signalNonce(sequence);
      const cipher = createCipheriv("aes-256-gcm", sendKey, nonce);
      cipher.setAAD(signalAad(context, kind, sequence));
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return {
        sequence,
        payload: Buffer.concat([ciphertext, cipher.getAuthTag()]).toString("base64"),
      };
    },
    open(kind, sequence, payload) {
      if (sequence !== receivedSequence + 1)
        throw new Error("paired-device.p2p.signalReplay");
      const encoded = Buffer.from(payload, "base64");
      if (encoded.length < SIGNAL_TAG_BYTES || encoded.toString("base64") !== payload)
        throw new Error("paired-device.p2p.signalMalformed");
      const nonce = signalNonce(sequence);
      const decipher = createDecipheriv("aes-256-gcm", receiveKey, nonce);
      decipher.setAAD(signalAad(context, kind, sequence));
      decipher.setAuthTag(encoded.subarray(-SIGNAL_TAG_BYTES));
      const plaintext = Buffer.concat([
        decipher.update(encoded.subarray(0, -SIGNAL_TAG_BYTES)),
        decipher.final(),
      ]);
      receivedSequence = sequence;
      return plaintext;
    },
  };
}

class DataChannelByteStream extends EventEmitter implements PairedDeviceP2pByteStream {
  private closed = false;
  private queuedBytes = 0;
  private readonly queue: Buffer[] = [];
  private pumpTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly onMessageSubscription: { unSubscribe: () => void };
  private readonly onStateSubscription: { unSubscribe: () => void };

  constructor(
    private readonly channel: RTCDataChannel,
    private readonly onClosed: () => void,
  ) {
    super();
    channel.bufferedAmountLowThreshold = DATA_CHANNEL_LOW_WATER_BYTES;
    channel.onbufferedamountlow = () => this.pump();
    this.onMessageSubscription = channel.onMessage.subscribe((message) => {
      if (this.closed) return;
      if (typeof message === "string") {
        this.destroy(new Error("paired-device.p2p.textFrameRejected"));
        return;
      }
      this.emit("data", Buffer.from(message));
    });
    this.onStateSubscription = channel.stateChange.subscribe((state) => {
      if (state === "open") this.pump();
      if (state === "closed") this.finish();
    });
    if (channel.readyState === "closed") this.finish();
  }

  get destroyed(): boolean {
    return this.closed;
  }

  write(chunk: Buffer): void {
    if (this.closed || chunk.length === 0) return;
    if (this.queuedBytes + chunk.length > MAX_QUEUED_BYTES) {
      this.destroy(new Error("paired-device.p2p.sendQueueOverflow"));
      return;
    }
    for (let offset = 0; offset < chunk.length; offset += MAX_DATA_CHANNEL_MESSAGE_BYTES) {
      const piece = Buffer.from(chunk.subarray(offset, offset + MAX_DATA_CHANNEL_MESSAGE_BYTES));
      this.queue.push(piece);
      this.queuedBytes += piece.length;
    }
    this.pump();
  }

  setNoDelay(): void {}

  end(): void {
    this.destroy();
  }

  destroy(error?: Error): void {
    if (this.closed) return;
    this.finish(error);
    try {
      this.channel.close();
    } catch {
      // 连接可能已经由远端关闭。
    }
  }

  private finish(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.pumpTimer);
    this.pumpTimer = undefined;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.onMessageSubscription.unSubscribe();
    this.onStateSubscription.unSubscribe();
    this.channel.onbufferedamountlow = undefined;
    try {
      this.onClosed();
    } catch {
      // 清理回调不能阻止关闭事件传播。
    }
    if (error && this.listenerCount("error") > 0) this.emit("error", error);
    this.emit("close");
  }

  private pump(): void {
    if (this.closed || this.channel.readyState !== "open") return;
    clearTimeout(this.pumpTimer);
    this.pumpTimer = undefined;
    while (this.queue.length > 0 && this.channel.bufferedAmount < DATA_CHANNEL_HIGH_WATER_BYTES) {
      const next = this.queue.shift();
      if (!next) break;
      try {
        this.channel.send(next);
        this.queuedBytes -= next.length;
      } catch {
        this.destroy(new Error("paired-device.p2p.dataChannelWriteFailed"));
        return;
      }
    }
    if (this.queue.length > 0) {
      this.pumpTimer = setTimeout(() => this.pump(), 20);
      this.pumpTimer.unref?.();
    }
  }
}

// 自托管 STUN 端口：部署约定（2026-12-28 起线上 relay 监听 3480），端口本身无协议要求，
// 必须与 relay `RELAY_STUN_LISTEN`、Android `_stunUrl` 保持一致，改端口需三端同步。
export const SELF_HOSTED_STUN_PORT = 3480;

export function createSelfHostedStunUrl(relayUrl: string): string | undefined {
  try {
    const relay = new URL(relayUrl);
    if (relay.protocol !== "ws:" && relay.protocol !== "wss:") return undefined;
    return `stun:${relay.hostname}:${SELF_HOSTED_STUN_PORT}`;
  } catch {
    return undefined;
  }
}

export const pairedDeviceP2p: PairedDeviceP2pContract = {
  createEphemeralKeyPair(): PairedDeviceP2pEphemeralKeyPair {
    const keys = generateKeyPairSync("x25519");
    return {
      privateKey: keys.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
      publicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      nonce: randomBytes(16).toString("base64"),
    };
  },
  deriveSignalCipher,
  createPeerConnection(stunUrls, localIPv4) {
    if (stunUrls.length > 4 || stunUrls.some((url) => !/^stun:[^\s]+$/i.test(url)))
      throw new Error("paired-device.p2p.invalidStunServer");
    return new RTCPeerConnection({
      iceServers: stunUrls.map((urls) => ({ urls })),
      iceTransportPolicy: "all",
      // 行渊跨网接收接口不能直连 STUN 时，werift 默认 STUN gather 5s 与协商超时 5s 同值，
      // setLocalDescription 会被协商超时抢先关闭。收紧 STUN 等待，让本地 host candidate 在超时内完成。
      iceStunGatherTimeout: 2,
      ...(localIPv4 && {
        iceInterfaceAddresses: { udp4: localIPv4 },
        iceUseIpv6: false,
        iceUseTcp: false,
        iceUseDefaultStunServer: false,
      }),
    });
  },
  createByteStream(channel, onClosed) {
    return new DataChannelByteStream(channel, onClosed);
  },
};
