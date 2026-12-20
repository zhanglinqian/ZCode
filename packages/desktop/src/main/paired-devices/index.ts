export type * from "./contract.js";
export {
  createLanDiscovery,
  type DiscoveredPairedDevice,
  type LanDiscovery,
} from "./lanDiscovery.js";
export { startInboundPairedDeviceAcceptor } from "./inboundAcceptor.js";
export {
  createPairedDeviceService,
  type PairedDeviceService,
  type PairedDeviceServiceDependencies,
} from "./pairedDeviceService.js";
export {
  createPairedDeviceStore,
  createRelayClient,
  getPairedDeviceRelayUrl,
  setPairedDeviceRelayUrl,
  getOrCreateDeviceIdentity,
  renamePairedDevice,
  requestPairedDevicePairing,
  revokePairedDevice,
} from "../../shared/paired-devices/index.js";
export type { RelayClient } from "../../shared/paired-devices/index.js";
