import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { p2pSignalSigningPayload } from "@zcode/shared/paired-devices";
import {
  createPairedDeviceP2pService,
  pairedDeviceP2p,
  type PairedDeviceP2pByteStream,
  type PairedDeviceP2pConnection,
  type PairedDeviceP2pOutboundSignalFields,
  type PairedDeviceP2pService,
} from "../src/shared/paired-devices/p2p/index.js";
import type { PairedDeviceId } from "@zcode/shared/paired-devices";
import type { RTCDataChannel } from "werift";

function createSignalCiphers() {
  const host = pairedDeviceP2p.createEphemeralKeyPair();
  const main = pairedDeviceP2p.createEphemeralKeyPair();
  const common = {
    negotiationId: "123e4567-e89b-42d3-a456-426614174000",
    productId: "zcode",
    initiatorNonce: host.nonce,
    responderNonce: main.nonce,
  };
  return {
    host: pairedDeviceP2p.deriveSignalCipher({
      ...common,
      role: "host",
      localDeviceId: "host-device",
      peerDeviceId: "main-device",
      ephemeralPrivateKey: host.privateKey,
      peerEphemeralPublicKey: main.publicKey,
    }),
    main: pairedDeviceP2p.deriveSignalCipher({
      ...common,
      role: "main",
      localDeviceId: "main-device",
      peerDeviceId: "host-device",
      ephemeralPrivateKey: main.privateKey,
      peerEphemeralPublicKey: host.publicKey,
    }),
  };
}

describe("paired-device P2P adapters", () => {
  it("derives direction-separated keys and rejects replay or ciphertext tampering", () => {
    const { host, main } = createSignalCiphers();
    const outbound = host.seal("data", Buffer.from("offer"));
    expect(main.open("data", outbound.sequence, outbound.payload).toString()).toBe("offer");
    expect(() => main.open("data", outbound.sequence, outbound.payload)).toThrow(
      "paired-device.p2p.signalReplay",
    );

    const reply = main.seal("data", Buffer.from("answer"));
    expect(host.open("data", reply.sequence, reply.payload).toString()).toBe("answer");
    const tampered = host.seal("data", Buffer.from("candidate"));
    expect(() => main.open("data", tampered.sequence, `${tampered.payload.slice(0, -4)}AAAA`))
      .toThrow();
    expect(main.open("data", tampered.sequence, tampered.payload).toString()).toBe("candidate");
  });

  it("adapts binary DataChannel chunks to a bounded byte stream", () => {
    let receiveMessage: ((message: Buffer | string) => void) | undefined;
    const sent: Buffer[] = [];
    const closeChannel = vi.fn();
    const channel = {
      readyState: "open",
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      onbufferedamountlow: undefined as (() => void) | undefined,
      onMessage: {
        subscribe(listener: (message: Buffer | string) => void) {
          receiveMessage = listener;
          return { unSubscribe: vi.fn() };
        },
      },
      stateChange: { subscribe: () => ({ unSubscribe: vi.fn() }) },
      send: (message: Buffer) => sent.push(Buffer.from(message)),
      close: closeChannel,
    } as unknown as RTCDataChannel;
    const onClosed = vi.fn();
    const stream = pairedDeviceP2p.createByteStream(channel, onClosed);
    const input = Buffer.alloc(20 * 1024, 7);
    stream.write(input);
    expect(sent.map((part) => part.length)).toEqual([16 * 1024, 4 * 1024]);

    const received = vi.fn();
    stream.on("data", received);
    receiveMessage?.(Buffer.from("payload"));
    expect(received).toHaveBeenCalledWith(Buffer.from("payload"));
    stream.destroy();
    stream.destroy();
    expect(closeChannel).toHaveBeenCalledTimes(1);
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it("accepts only STUN servers and rejects relay/TURN URLs", () => {
    expect(() => pairedDeviceP2p.createPeerConnection(["turn:example.invalid:3478"]))
      .toThrow("paired-device.p2p.invalidStunServer");
    const peer = pairedDeviceP2p.createPeerConnection(["stun:example.invalid:3478"]);
    expect(peer.iceGatheringState).toBe("new");
    peer.close();
  });

  it("negotiates a signed P2P DataChannel and exposes ordered bytes on both peers", async () => {
    const hostId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as PairedDeviceId;
    const mainId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as PairedDeviceId;
    const hostKeys = generateKeyPairSync("ed25519");
    const mainKeys = generateKeyPairSync("ed25519");
    const hostPublicKey = hostKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
    const mainPublicKey = mainKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
    const verifyPeer = (publicKey: string, payload: string, signature: string) =>
      verify(
        null,
        Buffer.from(payload),
        createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }),
        Buffer.from(signature, "base64"),
      );
    let hostService: PairedDeviceP2pService;
    let mainService: PairedDeviceP2pService;
    let resolveIncoming!: (connection: PairedDeviceP2pConnection) => void;
    const incoming = new Promise<PairedDeviceP2pConnection>((resolve) => {
      resolveIncoming = resolve;
    });
    const forward = (
      service: PairedDeviceP2pService,
      sourceId: PairedDeviceId,
      targetId: PairedDeviceId,
      role: "host" | "main",
      privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
      fields: PairedDeviceP2pOutboundSignalFields,
    ) => {
      const signed = {
        ...fields,
        productId: "zcode",
        role,
      };
      const signature = sign(
        null,
        Buffer.from(p2pSignalSigningPayload(sourceId, targetId, signed)),
        privateKey,
      ).toString("base64");
      service.handleSignal({
        type: "p2p-signal",
        sourceDeviceId: sourceId,
        targetDeviceId: targetId,
        ...fields,
        signature,
      });
    };
    hostService = createPairedDeviceP2pService({
      role: "host",
      pairedDeviceProductId: "zcode",
      relayProductId: "zcode",
      getLocalDeviceId: async () => hostId,
      resolvePeer: async (deviceId) =>
        deviceId === mainId ? { publicKey: mainPublicKey, productId: "zcode" } : undefined,
      verifyPeerSignature: verifyPeer,
      getStunUrls: async () => [],
      sendSignal: async (targetId, fields) => forward(
        mainService, hostId, targetId, "host", hostKeys.privateKey, fields,
      ),
      onIncomingStream: () => {
        throw new Error("host must not accept inbound P2P streams");
      },
    });
    mainService = createPairedDeviceP2pService({
      role: "main",
      pairedDeviceProductId: "zcode",
      relayProductId: "zcode",
      getLocalDeviceId: async () => mainId,
      resolvePeer: async (deviceId) =>
        deviceId === hostId ? { publicKey: hostPublicKey, productId: "zcode" } : undefined,
      verifyPeerSignature: verifyPeer,
      getStunUrls: async () => [],
      sendSignal: async (targetId, fields) => forward(
        hostService, mainId, targetId, "main", mainKeys.privateKey, fields,
      ),
      onIncomingStream: (stream, _sourceDeviceId, markAuthenticated) =>
        resolveIncoming({ stream, markAuthenticated }),
    });

    try {
      const [hostConnection, mainConnection] = await Promise.all([
        hostService.connect(mainId, mainPublicKey),
        incoming,
      ]);
      hostConnection.markAuthenticated();
      mainConnection.markAuthenticated();
      const received = new Promise<Buffer>((resolve) =>
        mainConnection.stream.once("data", resolve),
      );
      hostConnection.stream.write(Buffer.from("ordered-p2p-bytes"));
      expect((await received).toString()).toBe("ordered-p2p-bytes");
      hostConnection.stream.destroy();
      mainConnection.stream.destroy();
    } finally {
      hostService.dispose();
      mainService.dispose();
    }
  }, 10_000);
});
