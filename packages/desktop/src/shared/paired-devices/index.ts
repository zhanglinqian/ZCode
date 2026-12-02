/**
 * 配对设备的进程无关部分：设备身份、端到端会话、帧编解码、已配对设备目录。
 * Main 与 Host 两个进程都需要（目标端 acceptor 在 Main，控制端连接在 Host），因此不放在任一进程目录下。
 */
export type { PairedDeviceIdentity, PairedDevicePeerSession } from "./contract.js";
export {
  getOrCreateDeviceIdentity,
  signDeviceMessage,
  verifyDeviceMessage,
} from "./deviceIdentity.js";
export {
  createMobileDeviceSessionHandshake,
  completeMobileDeviceSession,
  createDeviceSessionHandshake,
  completeDeviceSession,
} from "./deviceSessionCrypto.js";
export { createFrameDecoder, encodeFrame } from "./frameCodec.js";
export {
  createIsolatedPairedDeviceStore,
  createPairedDeviceStore,
  type PairedDeviceStore,
} from "./pairedDeviceStore.js";

export {
  handleIncomingRevoke,
  parsePairingCodeInput,
  renamePairedDevice,
  requestPairedDevicePairing,
  revokePairedDevice,
  type ParsedPairingCode,
} from "./pairingClient.js";
export type { PairedDeviceRecord, PairingRequest } from "@zcode/shared/paired-devices";
export {
  createRelayClient,
  RelayStream,
  type ByteStream,
  type RelayClient,
  type RelayClientOptions,
} from "./relayClient.js";
export {
  DEFAULT_PAIRED_DEVICE_RELAY_URL,
  getPairedDeviceRelayUrl,
  normalizeRelayUrl,
  setPairedDeviceRelayUrl,
} from "./relayConfig.js";
