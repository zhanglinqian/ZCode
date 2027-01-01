import type { RTCDataChannel, RTCPeerConnection } from "werift";
import type { PairedDeviceP2pByteStream } from "./byteStream.js";
export type { PairedDeviceP2pByteStream } from "./byteStream.js";

export interface PairedDeviceP2pEphemeralKeyPair {
  privateKey: string;
  publicKey: string;
  nonce: string;
}

export interface PairedDeviceP2pSignalContext {
  negotiationId: string;
  localDeviceId: string;
  peerDeviceId: string;
  productId: string;
  role: "host" | "main";
  ephemeralPrivateKey: string;
  peerEphemeralPublicKey: string;
  initiatorNonce: string;
  responderNonce: string;
}

export type PairedDeviceP2pEncryptedKind = "data" | "cancel";

export interface PairedDeviceP2pEncryptedSignal {
  sequence: number;
  payload: string;
}

export interface PairedDeviceP2pSignalCipher {
  /** 单向严格递增；返回的 sequence 与 payload 必须一起签名发送。 */
  seal(kind: PairedDeviceP2pEncryptedKind, plaintext: Uint8Array): PairedDeviceP2pEncryptedSignal;
  /** 只接受下一个 sequence；认证失败或乱序时抛错，调用方必须终止协商。 */
  open(kind: PairedDeviceP2pEncryptedKind, sequence: number, payload: string): Buffer;
}

export interface PairedDeviceP2pContract {
  /** 生成一次性 X25519 私钥、公钥与 128-bit nonce；私钥只留在当前进程内存。 */
  createEphemeralKeyPair(): PairedDeviceP2pEphemeralKeyPair;
  /** 根据完整协商上下文派生方向隔离的 AES-256-GCM 信令密钥。 */
  deriveSignalCipher(context: PairedDeviceP2pSignalContext): PairedDeviceP2pSignalCipher;
  /** 创建只配置自托管 STUN URL 的 PeerConnection；调用方拥有并负责 close。 */
  createPeerConnection(stunUrls: readonly string[], localIPv4?: string): RTCPeerConnection;
  /** 将可靠有序 DataChannel 适配为有界、分片的字节流；close 时调用 onClosed 幂等回收 PeerConnection。 */
  createByteStream(channel: RTCDataChannel, onClosed: () => void): PairedDeviceP2pByteStream;
}

