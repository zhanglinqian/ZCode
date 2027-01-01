import type {
  PairedDeviceId,
  PairedDeviceProductId,
  PairedDeviceP2PSignalSigningFields,
  RelayErrorCode,
  RelayServerMessage,
  ReleaseUploadSignal,
} from "@zcode/shared/paired-devices";
import type { PairedDeviceP2pByteStream } from "./byteStream.js";
import type { RTCDataChannel, RTCPeerConnection } from "werift";

export type PairedDeviceP2pSignalMessage = Extract<RelayServerMessage, { type: "p2p-signal" }>;
export type PairedDeviceP2pOutboundSignalFields = Omit<
  PairedDeviceP2PSignalSigningFields,
  "productId" | "role"
>;

export interface PairedDeviceP2pPeerRecord {
  publicKey: string;
  productId?: PairedDeviceProductId;
}

export interface PairedDeviceP2pConnection {
  stream: PairedDeviceP2pByteStream;
  /** Keep the fixed init deadline until the existing signed device hello succeeds. */
  markAuthenticated(): void;
}

export interface PairedDeviceP2pReleaseAdapter {
  resolveSourceIPv4(): Promise<string>;
  authorizeInit(message: ReleaseUploadSignal): boolean;
  verifySignal(message: ReleaseUploadSignal, peer: PairedDeviceP2pPeerRecord): boolean;
  createStream(
    channel: RTCDataChannel,
    peerConnection: RTCPeerConnection,
    onClose: () => void,
  ): PairedDeviceP2pByteStream;
}

export interface PairedDeviceP2pServiceDependencies {
  release?: PairedDeviceP2pReleaseAdapter;
  role: "host" | "main";
  pairedDeviceProductId: PairedDeviceProductId;
  relayProductId: string;
  getLocalDeviceId(): Promise<PairedDeviceId>;
  resolvePeer(deviceId: PairedDeviceId): Promise<PairedDeviceP2pPeerRecord | undefined>;
  verifyPeerSignature(publicKey: string, payload: string, signature: string): boolean;
  getStunUrls(): Promise<readonly string[]>;
  sendSignal(
    targetDeviceId: PairedDeviceId,
    fields: PairedDeviceP2pOutboundSignalFields,
  ): Promise<void>;
  onIncomingStream(
    stream: PairedDeviceP2pByteStream,
    sourceDeviceId: PairedDeviceId,
    markAuthenticated: () => void,
  ): void;
}

export interface PairedDeviceP2pService {
  /** Host only: create one P2P attempt; connectivity failure is retryable, authentication failure is terminal. */
  connect(
    peerDeviceId: PairedDeviceId,
    peerPublicKey: string,
    signal?: AbortSignal,
  ): Promise<PairedDeviceP2pConnection>;
  /** Queue a relay signal into the single owner for this negotiation generation. */
  handleSignal(message: PairedDeviceP2pSignalMessage | ReleaseUploadSignal): void;
  /** Close only the current association owned by this instance for the revoked peer. */
  closePeer(peerDeviceId: PairedDeviceId): void;
  /** Wake the matching attempt when relay rejects an unsupported or invalid signal. */
  handleError(negotiationId: string, code: RelayErrorCode): void;
  /** Close all in-flight and established peer connections; idempotent. */
  dispose(): void;
}
