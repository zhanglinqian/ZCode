import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { p2pSignalSigningPayload } from "@zcode/shared/paired-devices";
import {
  createPairedDeviceP2pService,
  createSelfHostedStunUrl,
  PairedDeviceP2pError,
  pairedDeviceP2p,
  type PairedDeviceP2pByteStream,
  type PairedDeviceP2pConnection,
  type PairedDeviceP2pOutboundSignalFields,
  type PairedDeviceP2pService,
} from "../src/shared/paired-devices/p2p/index.js";
import type { PairedDeviceId } from "@zcode/shared/paired-devices";
import { validateP2PDescription } from "../src/shared/paired-devices/p2p/service.js";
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

  it("binds upload ICE to one IPv4 interface without changing default P2P", async () => {
    const upload = pairedDeviceP2p.createPeerConnection([], "192.0.2.12");
    const regular = pairedDeviceP2p.createPeerConnection([]);
    try {
      expect(upload.config).toMatchObject({
        iceInterfaceAddresses: { udp4: "192.0.2.12" },
        iceUseIpv6: false,
        iceUseTcp: false,
        iceUseDefaultStunServer: false,
      });
      expect(regular.config.iceInterfaceAddresses).toBeUndefined();
    } finally {
      await Promise.all([upload.close(), regular.close()]);
    }
  });

  it("derives the self-hosted STUN URL from the relay host on port 3480", () => {
    // 端口漂移会让客户端与 relay 监听的 STUN 端口不一致，公网打洞会静默失败
    expect(createSelfHostedStunUrl("ws://relay.example:80/paired-relay/v1/ws")).toBe("stun:relay.example:3480");
    expect(createSelfHostedStunUrl("wss://[2001:db8::1]:443/paired-relay/v1/ws")).toBe("stun:[2001:db8::1]:3480");
    expect(createSelfHostedStunUrl("http://relay.example/paired-relay/v1/ws")).toBeUndefined();
    expect(createSelfHostedStunUrl("not a url")).toBeUndefined();
  });

  it("keeps multi-interface SDP within the candidate budget and treats budget exhaustion as retryable", () => {
    const makeSdp = (candidateCount: number) => [
      "v=0",
      "o=- 1 1 IN IP4 0.0.0.0",
      "s=-",
      "t=0 0",
      ...Array.from({ length: candidateCount }, (_, index) =>
        `a=candidate:${index + 1} 1 udp 2122260223 192.0.2.${index + 1} ${40000 + index} typ host`),
    ].join("\r\n");

    for (const candidateCount of [9, 64, 128]) {
      const sdp = makeSdp(candidateCount);
      expect(validateP2PDescription({ type: "offer", sdp }, "offer").sdp).toBe(sdp);
    }
    expect(validateP2PDescription({ type: "offer", sdp: "x".repeat(64 * 1024) }, "offer").sdp)
      .toHaveLength(64 * 1024);

    for (const [value, expectedMessage] of [
      [{ type: "offer", sdp: makeSdp(129) }, "paired-device.p2p.candidateLimitExceeded"],
      [{ type: "offer", sdp: `v=0\r\n${"x".repeat(64 * 1024)}` }, "paired-device.p2p.sdpTooLarge"],
    ] as const) {
      let error: unknown;
      try {
        validateP2PDescription(value, "offer");
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(PairedDeviceP2pError);
      expect((error as PairedDeviceP2pError).message).toBe(expectedMessage);
      expect((error as PairedDeviceP2pError).terminal).toBe(false);
    }

    let malformedError: unknown;
    try {
      validateP2PDescription({ type: "answer", sdp: makeSdp(0) }, "offer");
    } catch (caught) {
      malformedError = caught;
    }
    expect(malformedError).toBeInstanceOf(PairedDeviceP2pError);
    expect((malformedError as PairedDeviceP2pError).terminal).toBe(true);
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

  it.each(["invalid ciphertext", "revocation during STUN lookup"])("cleans up responder negotiation after %s", async (scenario) => {
    // 响应方（main）从不 await 协商结果 Promise；修复前信令/ICE 失败时 rejectResult 会让
    // main 进程报 unhandledRejection（2026-12-28 两端生产日志均出现）。这里用无法解密的
    // data 信号把 responder 逼进 terminal 失败分支，断言失败已清理且不泄漏未处理拒绝。
    const hostId = "cccccccccccccccccccccccccccccccc" as PairedDeviceId;
    const mainId = "dddddddddddddddddddddddddddddddd" as PairedDeviceId;
    const hostKeys = generateKeyPairSync("ed25519");
    const hostPublicKey = hostKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
    const negotiationId = "999e4567-e89b-42d3-a456-426614174000";
    let rejections = 0;
    const onRejection = () => {
      rejections += 1;
    };
    process.on("unhandledRejection", onRejection);
    let resolveAccept!: () => void;
    const acceptSent = new Promise<void>((resolve) => {
      resolveAccept = resolve;
    });
    const stunLookup = Promise.withResolvers<void>();
    const stunResult = Promise.withResolvers<string[]>();
    const getStunUrls = vi.fn(async () => {
      stunLookup.resolve();
      return scenario === "revocation during STUN lookup" ? stunResult.promise : [];
    });
    const createPeerConnection = vi.spyOn(pairedDeviceP2p, "createPeerConnection");
    const onIncomingStream = vi.fn(() => {});
    const mainService = createPairedDeviceP2pService({
      role: "main",
      pairedDeviceProductId: "zcode",
      relayProductId: "zcode",
      getLocalDeviceId: async () => mainId,
      resolvePeer: async (deviceId) =>
        deviceId === hostId ? { publicKey: hostPublicKey, productId: "zcode" } : undefined,
      verifyPeerSignature: (publicKey, payload, signature) =>
        verify(
          null,
          Buffer.from(payload),
          createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }),
          Buffer.from(signature, "base64"),
        ),
      getStunUrls,
      sendSignal: async () => {
        resolveAccept();
      },
      onIncomingStream,
    });
    const signed = (fields: PairedDeviceP2pOutboundSignalFields) => {
      const signature = sign(
        null,
        Buffer.from(p2pSignalSigningPayload(
          hostId, mainId, { ...fields, productId: "zcode", role: "host" },
        )),
        hostKeys.privateKey,
      ).toString("base64");
      return {
        type: "p2p-signal" as const,
        sourceDeviceId: hostId,
        targetDeviceId: mainId,
        ...fields,
        signature,
      };
    };
    const ephemeral = pairedDeviceP2p.createEphemeralKeyPair();
    try {
      const issuedAt = Date.now();
      mainService.handleSignal(signed({
        negotiationId,
        sequence: 0,
        issuedAt,
        expiresAt: issuedAt + 10_000,
        kind: "init",
        payload: Buffer.from(JSON.stringify({
          version: 1,
          nonce: ephemeral.nonce,
          ephemeralPublicKey: ephemeral.publicKey,
        })).toString("base64"),
      }));
      if (scenario === "revocation during STUN lookup") {
        await stunLookup.promise;
        mainService.closePeer(hostId);
        // 无效 URL 保证旧代码触发分配调用时不会创建实际 socket。
        stunResult.resolve(["invalid-stun-url"]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(createPeerConnection).not.toHaveBeenCalled();
        expect(onIncomingStream).not.toHaveBeenCalled();
        expect(rejections).toBe(0);
        return;
      }
      await acceptSent;
      mainService.handleSignal(signed({
        negotiationId,
        sequence: 1,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 10_000,
        kind: "data",
        payload: Buffer.from("not-a-valid-ciphertext").toString("base64"),
      }));
      // unhandledRejection 在当前 tick 的 microtask 检查点触发，留出一小段时间再断言。
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(getStunUrls).toHaveBeenCalled();
      expect(onIncomingStream).not.toHaveBeenCalled();
      expect(rejections).toBe(0);
    } finally {
      process.off("unhandledRejection", onRejection);
      createPeerConnection.mockRestore();
      mainService.dispose();
    }
  });
});
