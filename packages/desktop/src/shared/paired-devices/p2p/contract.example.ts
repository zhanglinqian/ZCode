import type { PairedDeviceP2pContract } from "./contract.js";

export function createExampleSignalCipher(
  p2p: PairedDeviceP2pContract,
  input: { negotiationId: string; localDeviceId: string; peerDeviceId: string; productId: string },
) {
  const local = p2p.createEphemeralKeyPair();
  return p2p.deriveSignalCipher({
    ...input,
    role: "host",
    ephemeralPrivateKey: local.privateKey,
    peerEphemeralPublicKey: "peer-key-from-signed-accept",
    initiatorNonce: local.nonce,
    responderNonce: "peer-nonce-from-signed-accept",
  });
}
