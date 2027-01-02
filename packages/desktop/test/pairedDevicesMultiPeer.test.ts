import { EventEmitter } from "node:events";
import { createHash, generateKeyPairSync } from "node:crypto";
import type { UtilityProcess } from "electron";
import { WebSocketServer } from "ws";
import { describe, expect, it, vi } from "vitest";
import {
  releaseUploadCapabilitySigningPayload,
  releaseUploadSignalSigningPayload,
  type PairedDeviceId,
  type PairedDeviceRecord,
  type RelayClientMessage,
  type ReleaseUploadCapability,
  type ReleaseUploadSignal,
} from "@zcode/shared/paired-devices";

class FakeMessagePort extends EventEmitter {
  public peer?: FakeMessagePort;
  public closed = false;
  private started = false;
  private queued: unknown[] = [];

  public start(): void {
    this.started = true;
    for (const data of this.queued.splice(0)) {
      this.emit("message", { data });
    }
  }

  public postMessage(data: unknown): void {
    if (this.closed || !this.peer || this.peer.closed) return;
    if (this.peer.started) {
      this.peer.emit("message", { data });
    } else {
      this.peer.queued.push(data);
    }
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
    if (this.peer && !this.peer.closed) {
      this.peer.closed = true;
      this.peer.emit("close");
    }
  }
}

vi.mock("electron", () => ({
  MessageChannelMain: class {
    public readonly port1 = new FakeMessagePort();
    public readonly port2 = new FakeMessagePort();
    public constructor() {
      this.port1.peer = this.port2;
      this.port2.peer = this.port1;
    }
  },
}));

import { startInboundPairedDeviceAcceptor } from "../src/main/paired-devices/inboundAcceptor.js";
import {
  completeDeviceSession,
  completeMobileDeviceSession,
  createDeviceSessionHandshake,
  createFrameDecoder,
  createMobileDeviceSessionHandshake,
  createRelayClient,
  encodeFrame,
  verifyDeviceMessage,
  type ByteStream,
  type PairedDeviceIdentity,
  type PairedDevicePeerSession,
} from "../src/shared/paired-devices/index.js";

function makeTestIdentity(displayName: string): PairedDeviceIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  return {
    deviceId: createHash("sha256")
      .update(publicKeyDer)
      .digest("hex")
      .slice(0, 32) as PairedDeviceId,
    publicKey: publicKeyDer.toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    displayName,
    platform: "darwin",
    appVersion: "4.0.36-a",
  };
}

function toRecord(identity: PairedDeviceIdentity): PairedDeviceRecord {
  return {
    deviceId: identity.deviceId,
    displayName: identity.displayName,
    platform: identity.platform,
    appVersion: identity.appVersion,
    publicKey: identity.publicKey,
    pairedAt: Date.now(),
  };
}

class MemoryByteStream extends EventEmitter implements ByteStream {
  public peer?: MemoryByteStream;
  public destroyed = false;

  public write(chunk: Buffer): void {
    if (this.destroyed || !this.peer || this.peer.destroyed) return;
    const copy = Buffer.from(chunk);
    queueMicrotask(() => {
      if (!this.peer?.destroyed) {
        this.peer?.emit("data", copy);
      }
    });
  }

  public setNoDelay(): void {}

  public end(): void {
    this.destroy();
  }

  public destroy(error?: Error): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (error && this.listenerCount("error") > 0) this.emit("error", error);
    this.emit("close");
    if (this.peer && !this.peer.destroyed) {
      const other = this.peer;
      queueMicrotask(() => {
        if (!other.destroyed) {
          other.destroyed = true;
          other.emit("close");
        }
      });
    }
  }
}

function createByteStreamPair(): [MemoryByteStream, MemoryByteStream] {
  const a = new MemoryByteStream();
  const b = new MemoryByteStream();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

interface ConnectedTestPeer {
  stream: MemoryByteStream;
  session: PairedDevicePeerSession;
  receivedFromHost: string[];
  sendToHost: (text: string) => void;
}

async function connectDesktopPeer(params: {
  waitForHost?: boolean;
  acceptor: ReturnType<typeof startInboundPairedDeviceAcceptor>;
  clientIdentity: PairedDeviceIdentity;
  targetIdentity: PairedDeviceIdentity;
}): Promise<ConnectedTestPeer> {
  const [clientStream, serverStream] = createByteStreamPair();
  params.acceptor.handleRelayStream(serverStream);

  const own = createDeviceSessionHandshake({
    identity: params.clientIdentity,
    peerDeviceId: params.targetIdentity.deviceId,
  });
  let session: PairedDevicePeerSession | undefined;
  const receivedFromHost: string[] = [];

  let resolveHandshake!: () => void;
  let rejectHandshake!: (err: Error) => void;
  const handshakeDone = new Promise<void>((resolve, reject) => {
    resolveHandshake = resolve;
    rejectHandshake = reject;
  });

  const decoder = createFrameDecoder((raw) => {
    const frame = raw as { type: string; hello?: unknown; payload?: string };
    if (!session) {
      // 目标端在握手阶段明确拒绝时先回 hello-reject 再关流（docs/paired-devices §7.3）：
      // 带着原因失败，而不是等成「握手前断开」。
      if (frame.type === "hello-reject") {
        rejectHandshake(
          new Error(`handshake-rejected:${String((frame as { reason?: unknown }).reason)}`),
        );
        return;
      }
      if (frame.type !== "hello") {
        rejectHandshake(new Error(`unexpected frame ${frame.type}`));
        return;
      }
      session = completeDeviceSession({
        identity: params.clientIdentity,
        peer: {
          deviceId: params.targetIdentity.deviceId,
          publicKey: params.targetIdentity.publicKey,
        },
        own,
        peerHello: frame.hello,
      });
      resolveHandshake();
      return;
    }
    if (frame.type === "data" && frame.payload) {
      receivedFromHost.push(session.open(frame.payload).toString("utf8"));
    }
  });
  clientStream.on("data", (chunk: Buffer) => decoder.push(chunk));
  clientStream.once("close", () => {
    if (!session) rejectHandshake(new Error("closed-before-handshake"));
  });
  clientStream.write(encodeFrame({ type: "hello", hello: own.hello, waitForHost: params.waitForHost }));
  await handshakeDone;

  return {
    stream: clientStream,
    session: session!,
    receivedFromHost,
    sendToHost(text: string) {
      clientStream.write(
        encodeFrame({
          type: "data",
          payload: session!.seal(Buffer.from(text, "utf8")),
        }),
      );
    },
  };
}

/** 手机 v2 控制端：握手用手机协议（protocolVersion=2），接入后不占桌面 Host 端口。 */
async function connectMobilePeer(params: {
  acceptor: ReturnType<typeof startInboundPairedDeviceAcceptor>;
  clientIdentity: PairedDeviceIdentity;
  targetIdentity: PairedDeviceIdentity;
}): Promise<ConnectedTestPeer> {
  const [clientStream, serverStream] = createByteStreamPair();
  params.acceptor.handleRelayStream(serverStream);

  const own = createMobileDeviceSessionHandshake({
    identity: params.clientIdentity,
    peerDeviceId: params.targetIdentity.deviceId,
  });
  let session: PairedDevicePeerSession | undefined;
  let resolveHandshake!: () => void;
  let rejectHandshake!: (err: Error) => void;
  const handshakeDone = new Promise<void>((resolve, reject) => {
    resolveHandshake = resolve;
    rejectHandshake = reject;
  });
  const decoder = createFrameDecoder((raw) => {
    const frame = raw as { type: string; hello?: unknown; payload?: string };
    if (!session) {
      // 目标端在握手阶段明确拒绝时先回 hello-reject 再关流（docs/paired-devices §7.3）：
      // 带着原因失败，而不是等成「握手前断开」。
      if (frame.type === "hello-reject") {
        rejectHandshake(
          new Error(`handshake-rejected:${String((frame as { reason?: unknown }).reason)}`),
        );
        return;
      }
      if (frame.type !== "hello") {
        rejectHandshake(new Error(`unexpected frame ${frame.type}`));
        return;
      }
      session = completeMobileDeviceSession({
        identity: params.clientIdentity,
        peer: {
          deviceId: params.targetIdentity.deviceId,
          publicKey: params.targetIdentity.publicKey,
        },
        own,
        peerHello: frame.hello,
      });
      resolveHandshake();
    }
  });
  clientStream.on("data", (chunk: Buffer) => decoder.push(chunk));
  clientStream.once("close", () => {
    if (!session) rejectHandshake(new Error("closed-before-handshake"));
  });
  clientStream.write(encodeFrame({ type: "hello", hello: own.hello }));
  await handshakeDone;

  return {
    stream: clientStream,
    session: session!,
    receivedFromHost: [],
    sendToHost(text: string) {
      clientStream.write(
        encodeFrame({
          type: "data",
          payload: session!.seal(Buffer.from(text, "utf8")),
        }),
      );
    },
  };
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("配对设备多端并发互联", () => {
  it("允许 4 台不同桌面设备并发接入，互不 superseded 且消息双向严格隔离", async () => {
    const target = makeTestIdentity("ROG-9");
    const clients = [
      makeTestIdentity("MacBook"),
      makeTestIdentity("550w"),
      makeTestIdentity("Xingyuan"),
      makeTestIdentity("OfficePC"),
    ];
    const records = new Map(clients.map((c) => [c.deviceId, toRecord(c)]));

    const attachedPorts = new Map<string, FakeMessagePort[]>();
    const hostReceived = new Map<string, string[]>();
    const logs: string[] = [];

    const hostProcess = {
      postMessage(msg: { scope?: { deviceId?: string } }, ports?: FakeMessagePort[]) {
        const deviceId = msg.scope?.deviceId ?? "unknown";
        const port = ports?.[0];
        if (!port) return;
        port.start();
        const list = attachedPorts.get(deviceId) ?? [];
        list.push(port);
        attachedPorts.set(deviceId, list);
        const inbox = hostReceived.get(deviceId) ?? [];
        hostReceived.set(deviceId, inbox);
        port.on("message", (event: { data: unknown }) => {
          if (event.data instanceof Uint8Array) {
            inbox.push(Buffer.from(event.data).toString("utf8"));
          }
        });
      },
    } as unknown as UtilityProcess;

    const acceptor = startInboundPairedDeviceAcceptor({
      identity: async () => target,
      resolvePeerRecord: async (id) => records.get(id),
      isPairingTokenValid: async () => false,
      getPrimaryHostProcess: () => hostProcess,
      logger: {
        info: (...args) => logs.push(args.join(" ")),
        warn: (...args) => logs.push(args.join(" ")),
      },
    });

    try {
      const connected = await Promise.all(
        clients.map((clientIdentity) =>
          connectDesktopPeer({ acceptor, clientIdentity, targetIdentity: target }),
        ),
      );

      // 全部 4 台同时在线，没有任何一台被 superseded
      expect(logs.some((line) => line.includes("reason=superseded"))).toBe(false);
      for (const peer of connected) {
        expect(peer.stream.destroyed).toBe(false);
      }

      // 双向收发各自独立，不串线
      clients.forEach((client, idx) => {
        connected[idx]!.sendToHost(`from-${client.displayName}`);
        const port = attachedPorts.get(client.deviceId)?.[0];
        expect(port).toBeDefined();
        port!.postMessage(Uint8Array.from(Buffer.from(`to-${client.displayName}`, "utf8")));
      });

      await waitFor(() =>
        clients.every(
          (c, idx) =>
            (hostReceived.get(c.deviceId)?.includes(`from-${c.displayName}`) ?? false) &&
            connected[idx]!.receivedFromHost.includes(`to-${c.displayName}`),
        ),
      );

      for (let i = 0; i < clients.length; i++) {
        expect(hostReceived.get(clients[i]!.deviceId)).toEqual([`from-${clients[i]!.displayName}`]);
        expect(connected[i]!.receivedFromHost).toEqual([`to-${clients[i]!.displayName}`]);
      }

      // 关闭其中一台不影响其他 3 台
      connected[0]!.stream.destroy();
      await waitFor(() => attachedPorts.get(clients[0]!.deviceId)?.[0]?.closed === true);
      for (let i = 1; i < clients.length; i++) {
        expect(connected[i]!.stream.destroyed).toBe(false);
        expect(attachedPorts.get(clients[i]!.deviceId)?.[0]?.closed).toBe(false);
      }
    } finally {
      await acceptor.stop();
    }
  });

  it("同一设备重连仅替换该设备自身旧连接，单设备撤销只断开目标设备且拦截在途竞态", async () => {
    const target = makeTestIdentity("ROG-9");
    const devA = makeTestIdentity("MacBook");
    const devB = makeTestIdentity("550w");
    const records = new Map([
      [devA.deviceId, toRecord(devA)],
      [devB.deviceId, toRecord(devB)],
    ]);

    const portsByDevice = new Map<string, FakeMessagePort[]>();
    const hostProcess = {
      postMessage(msg: { scope?: { deviceId?: string } }, ports?: FakeMessagePort[]) {
        const deviceId = msg.scope?.deviceId ?? "unknown";
        const port = ports?.[0];
        if (!port) return;
        port.start();
        const list = portsByDevice.get(deviceId) ?? [];
        list.push(port);
        portsByDevice.set(deviceId, list);
      },
    } as unknown as UtilityProcess;

    let gateResolveA: (() => void) | undefined;
    let holdNextResolveForA = false;

    const acceptor = startInboundPairedDeviceAcceptor({
      identity: async () => target,
      resolvePeerRecord: async (id) => {
        if (id === devA.deviceId && holdNextResolveForA) {
          holdNextResolveForA = false;
          await new Promise<void>((resolve) => {
            gateResolveA = resolve;
          });
        }
        return records.get(id);
      },
      isPairingTokenValid: async () => false,
      getPrimaryHostProcess: () => hostProcess,
      logger: { info: () => {}, warn: () => {} },
    });

    try {
      const peerA1 = await connectDesktopPeer({
        acceptor,
        clientIdentity: devA,
        targetIdentity: target,
      });
      const peerB = await connectDesktopPeer({
        acceptor,
        clientIdentity: devB,
        targetIdentity: target,
      });

      // 候选端口在 Host 初始化之前关闭，不应打断 A1。
      const failed = connectDesktopPeer({
        acceptor, clientIdentity: devA, targetIdentity: target, waitForHost: true,
      });
      const rejected = expect(failed).rejects.toThrow();
      await waitFor(() => portsByDevice.get(devA.deviceId)?.length === 2);
      portsByDevice.get(devA.deviceId)![1]!.close();
      await rejected;
      expect(peerA1.stream.destroyed).toBe(false);
      portsByDevice.get(devA.deviceId)!.pop();

      // A 重连：仅 A1 被替换关闭，A2 与 B 保持在线
      const peerA2 = await connectDesktopPeer({
        acceptor,
        clientIdentity: devA,
        targetIdentity: target,
      });
      await waitFor(() => peerA1.stream.destroyed);
      expect(peerA2.stream.destroyed).toBe(false);
      expect(peerB.stream.destroyed).toBe(false);
      expect(portsByDevice.get(devA.deviceId)?.[0]?.closed).toBe(true);
      expect(portsByDevice.get(devA.deviceId)?.[1]?.closed).toBe(false);
      expect(portsByDevice.get(devB.deviceId)?.[0]?.closed).toBe(false);

      // 撤销 A：A2 断开，B 不受影响
      acceptor.disconnectDevice(devA.deviceId);
      await waitFor(() => peerA2.stream.destroyed);
      expect(peerB.stream.destroyed).toBe(false);
      expect(portsByDevice.get(devB.deviceId)?.[0]?.closed).toBe(false);

      // 撤销竞态：A 正在握手 await resolvePeerRecord 期间被 disconnectDevice，最终应被拒绝且不影响 B
      holdNextResolveForA = true;
      const inFlightConnect = connectDesktopPeer({
        acceptor,
        clientIdentity: devA,
        targetIdentity: target,
      });
      await waitFor(() => gateResolveA !== undefined);
      acceptor.disconnectDevice(devA.deviceId);
      gateResolveA!();
      // 撤销竞态下目标端现在回传拒绝原因（handshake.revoked），发起端带原因失败
      await expect(inFlightConnect).rejects.toThrow("handshake-rejected:revoked");
      expect(peerB.stream.destroyed).toBe(false);
    } finally {
      await acceptor.stop();
    }
  });

  it("主动切换候选等目标 Host 首帧才发布，等待期间保留旧连接；撤销会清理候选", async () => {
    const target = makeTestIdentity("ROG-9");
    const devA = makeTestIdentity("MacBook");
    const records = new Map([[devA.deviceId, toRecord(devA)]]);
    const portsByDevice = new Map<string, FakeMessagePort[]>();
    const hostProcess = {
      postMessage(msg: { scope?: { deviceId?: string } }, ports?: FakeMessagePort[]) {
        const deviceId = msg.scope?.deviceId ?? "unknown";
        const port = ports?.[0];
        if (!port) return;
        port.start();
        const list = portsByDevice.get(deviceId) ?? [];
        list.push(port);
        portsByDevice.set(deviceId, list);
      },
    } as unknown as UtilityProcess;
    const acceptor = startInboundPairedDeviceAcceptor({
      identity: async () => target,
      resolvePeerRecord: async (id) => records.get(id),
      isPairingTokenValid: async () => false,
      getPrimaryHostProcess: () => hostProcess,
      logger: { info: () => {}, warn: () => {} },
    });

    try {
      const peer1 = await connectDesktopPeer({ acceptor, clientIdentity: devA, targetIdentity: target });
      let candidateSettled = false;
      const candidatePromise = connectDesktopPeer({
        acceptor, clientIdentity: devA, targetIdentity: target, waitForHost: true,
      }).finally(() => { candidateSettled = true; });
      await waitFor(() => portsByDevice.get(devA.deviceId)?.length === 2);
      await new Promise((r) => setTimeout(r, 20));
      expect(candidateSettled).toBe(false);
      expect(peer1.stream.destroyed).toBe(false);

      const ports = portsByDevice.get(devA.deviceId)!;
      ports[1]!.postMessage(Uint8Array.from(Buffer.from("host-init", "utf8")));
      const peer2 = await candidatePromise;
      await waitFor(() => peer1.stream.destroyed);
      expect(peer2.stream.destroyed).toBe(false);
      expect(peer2.receivedFromHost).toContain("host-init");
      expect(ports[0]?.closed).toBe(true);
      expect(ports[1]?.closed).toBe(false);

      const revokedCandidate = connectDesktopPeer({
        acceptor, clientIdentity: devA, targetIdentity: target, waitForHost: true,
      });
      const rejected = expect(revokedCandidate).rejects.toThrow("closed-before-handshake");
      await waitFor(() => portsByDevice.get(devA.deviceId)?.length === 3);
      acceptor.disconnectDevice(devA.deviceId);
      await rejected;
      await waitFor(() => peer2.stream.destroyed && ports[2]!.closed);
    } finally {
      await acceptor.stop();
    }
  });

  it("relayClient 收到单设备 revoked 仅关闭该对端的流，不影响其他在线设备的流", async () => {
    const selfIdentity = makeTestIdentity("ROG-9");
    const devA = makeTestIdentity("MacBook");
    const devB = makeTestIdentity("550w");

    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const address = wss.address();
    const port = typeof address === "object" && address ? address.port : 0;

    let serverWs: import("ws").WebSocket | undefined;
    wss.on("connection", (ws) => {
      serverWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type: string; deviceId?: string };
        if (msg.type === "auth") {
          ws.send(
            JSON.stringify({
              type: "auth_ack",
              deviceId: msg.deviceId,
              serverTs: Date.now(),
            }),
          );
        }
      });
    });

    const revokedBy: string[] = [];
    const client = createRelayClient({
      url: `ws://127.0.0.1:${port}`,
      role: "host",
      identity: async () => selfIdentity,
      onRevoked: (byDeviceId) => revokedBy.push(byDeviceId),
      logger: { info: () => {}, warn: () => {} },
    });

    try {
      client.start();
      await client.whenOnline();

      const streamA = client.openStream(devA.deviceId);
      const streamB = client.openStream(devB.deviceId);
      const receivedOnB: string[] = [];
      streamB.on("data", (chunk) => receivedOnB.push(chunk.toString("utf8")));

      // 服务端发来 devA 的撤销通知
      serverWs!.send(JSON.stringify({ type: "revoked", byDeviceId: devA.deviceId }));
      await waitFor(() => streamA.destroyed && revokedBy.includes(devA.deviceId));

      // devB 的流保持打开并继续接收数据
      expect(streamB.destroyed).toBe(false);
      serverWs!.send(
        JSON.stringify({
          type: "stream-frame",
          streamId: streamB.streamId,
          data: Buffer.from("still-alive", "utf8").toString("base64"),
        }),
      );
      await waitFor(() => receivedOnB.includes("still-alive"));
      expect(receivedOnB).toEqual(["still-alive"]);
    } finally {
      client.stop();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});

describe("relayClient release-upload 复用既有中继连接", () => {
  const releaseNonce = "BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ=";
  const requestId = "87f0c157-7274-4610-a0cd-8202cacd7506";
  const negotiationId = "123e4567-e89b-42d3-a456-426614174000";

  async function startFakeRelay() {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const address = wss.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const received: RelayClientMessage[] = [];
    const sockets: import("ws").WebSocket[] = [];
    wss.on("connection", (ws) => {
      sockets.push(ws);
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type?: string; deviceId?: string };
        if (msg.type === "auth") {
          ws.send(
            JSON.stringify({
              type: "auth_ack",
              deviceId: msg.deviceId,
              serverTs: Date.now(),
            }),
          );
          return;
        }
        if (msg.type === "p2p-capability" || msg.type === "ping") return;
        received.push(msg as RelayClientMessage);
      });
    });
    return { wss, url: `ws://127.0.0.1:${port}`, received, sockets };
  }

  it("发送 capability/signal 时绑定本机源设备与 role，并按 release 签名载荷签名", async () => {
    const self = makeTestIdentity("MacBook");
    const peer = makeTestIdentity("行渊");
    const relay = await startFakeRelay();
    const client = createRelayClient({
      url: relay.url,
      role: "host",
      identity: async () => self,
      logger: { info: () => {}, warn: () => {} },
    });
    try {
      client.start();
      await client.whenOnline();

      await client.sendReleaseUploadCapability(peer.deviceId, {
        sourceDeviceId: self.deviceId,
        role: "host",
        applicationProductId: "fenjue",
        nonce: releaseNonce,
        issuedAt: 1_798_290_000_000,
        expiresAt: 1_798_290_030_000,
        requestId,
        kind: "request",
      });
      await client.sendReleaseUploadSignal(peer.deviceId, {
        sourceDeviceId: self.deviceId,
        role: "host",
        applicationProductId: "fenjue",
        negotiationId,
        nonce: releaseNonce,
        kind: "init",
        sequence: 0,
        issuedAt: 1_798_290_000_000,
        expiresAt: 1_798_290_030_000,
        payload: "b3BhcXVl",
      });
      await waitFor(() => relay.received.length === 2);

      const capability = relay.received[0] as unknown as ReleaseUploadCapability;
      expect(capability).toMatchObject({
        type: "release-upload-capability",
        version: 1,
        requestId,
        sourceDeviceId: self.deviceId,
        targetDeviceId: peer.deviceId,
        role: "host",
        relayProductId: "zcode",
        applicationProductId: "fenjue",
        purpose: "release-upload",
        kind: "request",
      });
      expect(
        verifyDeviceMessage(
          self.publicKey,
          releaseUploadCapabilitySigningPayload(capability),
          capability.signature,
        ),
      ).toBe(true);

      const signal = relay.received[1] as unknown as ReleaseUploadSignal;
      expect(signal).toMatchObject({
        type: "release-upload-signal",
        transcriptVersion: 2,
        negotiationId,
        sourceDeviceId: self.deviceId,
        targetDeviceId: peer.deviceId,
        role: "host",
        relayProductId: "zcode",
        applicationProductId: "fenjue",
        purpose: "release-upload",
        kind: "init",
      });
      expect(
        verifyDeviceMessage(
          self.publicKey,
          releaseUploadSignalSigningPayload(signal),
          signal.signature,
        ),
      ).toBe(true);

      await expect(
        client.sendReleaseUploadCapability(peer.deviceId, {
          sourceDeviceId: peer.deviceId,
          role: "host",
          applicationProductId: "fenjue",
          nonce: releaseNonce,
          issuedAt: 1_798_290_000_000,
          expiresAt: 1_798_290_030_000,
          requestId,
          kind: "request",
        }),
      ).rejects.toThrow("paired-device.relay.sourceMismatch");
      await expect(
        client.sendReleaseUploadSignal(peer.deviceId, {
          sourceDeviceId: self.deviceId,
          role: "main",
          applicationProductId: "fenjue",
          negotiationId,
          nonce: releaseNonce,
          kind: "init",
          sequence: 0,
          issuedAt: 1_798_290_000_000,
          expiresAt: 1_798_290_030_000,
          payload: "b3BhcXVl",
        }),
      ).rejects.toThrow("paired-device.relay.roleMismatch");
    } finally {
      client.stop();
      await new Promise<void>((resolve) => relay.wss.close(() => resolve()));
    }
  });

  it("透传 release capability/signal 回调，并保留普通 onP2PError 同时提供 release error 关联", async () => {
    const self = makeTestIdentity("行渊");
    const peer = makeTestIdentity("MacBook");
    const relay = await startFakeRelay();
    const capabilities: ReleaseUploadCapability[] = [];
    const signals: ReleaseUploadSignal[] = [];
    const p2pErrors: Array<[string, string]> = [];
    const releaseErrors: Array<{ requestId?: string; code: string; message: string }> = [];
    const client = createRelayClient({
      url: relay.url,
      role: "main",
      identity: async () => self,
      onReleaseUploadCapability: (message) => capabilities.push(message),
      onReleaseUploadSignal: (message) => signals.push(message),
      onP2PError: (id, code) => p2pErrors.push([id, code]),
      onReleaseUploadError: (error) => releaseErrors.push(error),
      logger: { info: () => {}, warn: () => {} },
    });
    try {
      client.start();
      await client.whenOnline();
      await waitFor(() => relay.sockets.length === 1);

      const capability: ReleaseUploadCapability = {
        type: "release-upload-capability",
        version: 1,
        requestId,
        sourceDeviceId: peer.deviceId,
        targetDeviceId: self.deviceId,
        role: "host",
        relayProductId: "zcode",
        applicationProductId: "fenjue",
        purpose: "release-upload",
        nonce: releaseNonce,
        issuedAt: 1_798_290_000_000,
        expiresAt: 1_798_290_030_000,
        kind: "request",
        signature: "AAAA",
      };
      const signal: ReleaseUploadSignal = {
        type: "release-upload-signal",
        transcriptVersion: 2,
        sourceDeviceId: peer.deviceId,
        targetDeviceId: self.deviceId,
        role: "host",
        relayProductId: "zcode",
        applicationProductId: "fenjue",
        purpose: "release-upload",
        negotiationId,
        nonce: releaseNonce,
        kind: "init",
        sequence: 0,
        issuedAt: 1_798_290_000_000,
        expiresAt: 1_798_290_030_000,
        payload: "b3BhcXVl",
        signature: "AAAA",
      };
      relay.sockets[0]!.send(JSON.stringify(capability));
      relay.sockets[0]!.send(JSON.stringify(signal));
      relay.sockets[0]!.send(
        JSON.stringify({
          type: "error",
          error: { code: "NOT_PAIRED", message: "not paired", requestId },
        }),
      );
      await waitFor(
        () => capabilities.length === 1 && signals.length === 1 && releaseErrors.length === 1,
      );

      expect(capabilities[0]).toEqual(capability);
      expect(signals[0]).toEqual(signal);
      expect(p2pErrors).toEqual([[requestId, "NOT_PAIRED"]]);
      expect(releaseErrors).toEqual([
        { code: "NOT_PAIRED", message: "not paired", requestId },
      ]);
    } finally {
      client.stop();
      await new Promise<void>((resolve) => relay.wss.close(() => resolve()));
    }
  });
});

describe("relayClient 心跳与半开检测（docs/paired-devices §7）", () => {
  const selfIdentity = makeTestIdentity("ROG-9");
  const peerDeviceId = makeTestIdentity("MacBook").deviceId;

  function captureHeartbeatInterval() {
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    let callback: (() => void) | undefined;
    let delay: number | undefined;
    let handle: { unref: () => unknown } | undefined;
    let cleared = 0;
    const intervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((fn: (...args: unknown[]) => unknown, ms?: number, ...args: unknown[]) => {
        if (ms === 20_000 && typeof fn === "function") {
          callback = () => fn(...args);
          delay = ms;
          handle = { unref: () => handle };
          return handle as unknown as ReturnType<typeof setInterval>;
        }
        return realSetInterval(fn, ms, ...args) as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval);
    const clearSpy = vi
      .spyOn(globalThis, "clearInterval")
      .mockImplementation(((value: unknown) => {
        if (value === handle) {
          cleared++;
          return;
        }
        realClearInterval(value as ReturnType<typeof setInterval>);
      }) as typeof clearInterval);
    return {
      get delay() {
        return delay;
      },
      get cleared() {
        return cleared;
      },
      tick() {
        callback?.();
      },
      restore() {
        intervalSpy.mockRestore();
        clearSpy.mockRestore();
      },
    };
  }

  async function startFakeRelay(options: {
    onPing?: (ws: import("ws").WebSocket, connection: number, clientTs: number) => void;
    beforeAuth?: (ws: import("ws").WebSocket) => void;
  } = {}) {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const address = wss.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const sockets: import("ws").WebSocket[] = [];
    const auths: string[] = [];
    const pings: Array<{ connection: number; clientTs: number }> = [];
    wss.on("connection", (ws) => {
      const connection = sockets.length + 1;
      sockets.push(ws);
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as {
          type?: string;
          deviceId?: string;
          clientTs?: number;
        };
        if (msg.type === "auth") {
          auths.push(msg.deviceId ?? "");
          if (options.beforeAuth) {
            options.beforeAuth(ws);
            return;
          }
          ws.send(
            JSON.stringify({
              type: "auth_ack",
              deviceId: msg.deviceId,
              serverTs: Date.now(),
            }),
          );
          return;
        }
        if (msg.type === "ping" && typeof msg.clientTs === "number") {
          pings.push({ connection, clientTs: msg.clientTs });
          options.onPing?.(ws, connection, msg.clientTs);
        }
      });
    });
    return {
      url: `ws://127.0.0.1:${port}`,
      sockets,
      auths,
      pings,
      async close() {
        for (const ws of wss.clients) ws.terminate();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
      },
    };
  }

  it("最早未确认 ping 满 40 秒终止当前代次并复用退避鉴权重连；错误戳 pong 不算确认，正确 pong 保持在线", async () => {
    const heartbeat = captureHeartbeatInterval();
    let fakeNow = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const elapsedSpy = vi.spyOn(performance, "now").mockImplementation(() => fakeNow - 1_800_000_000_000);
    const relay = await startFakeRelay({
      onPing(ws, connection, clientTs) {
        if (connection === 1) {
          // 第一次 ping 不回；第二次 ping 回一个未发送过的戳，仍不能确认。
          if (relay.pings.length === 2) {
            ws.send(JSON.stringify({ type: "pong", clientTs: clientTs + 1 }));
          }
          return;
        }
        ws.send(JSON.stringify({ type: "pong", clientTs }));
      },
    });
    const offline = vi.fn();
    const client = createRelayClient({
      url: relay.url,
      role: "host",
      identity: async () => selfIdentity,
      onOffline: offline,
      logger: { info: () => {}, warn: () => {} },
    });
    try {
      client.start();
      await client.whenOnline();
      expect(heartbeat.delay).toBe(20_000);
      const stream = client.openStream(peerDeviceId);

      fakeNow += 20_000;
      heartbeat.tick();
      await waitFor(() => relay.pings.length === 1);
      expect(relay.pings[0]).toEqual({ connection: 1, clientTs: fakeNow });

      fakeNow += 20_000;
      heartbeat.tick();
      await waitFor(() => relay.pings.length === 2);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(relay.sockets.length).toBe(1);
      expect(stream.destroyed).toBe(false);

      // 最早未确认 ping 已发出 40 秒：终止当前 WebSocket，复用断开路径。
      fakeNow += 20_000;
      heartbeat.tick();
      await waitFor(() => stream.destroyed && offline.mock.calls.length === 1);
      expect(relay.pings.length).toBe(2);
      expect(heartbeat.cleared).toBeGreaterThan(0);

      // 既有退避定时器重连并重新鉴权。
      await waitFor(() => relay.sockets.length === 2 && relay.auths.length === 2, 3_500);
      await new Promise((resolve) => setTimeout(resolve, 20));

      fakeNow += 20_000;
      heartbeat.tick();
      await waitFor(() => relay.pings.length === 3);
      expect(relay.pings[2]).toEqual({ connection: 2, clientTs: fakeNow });
      await new Promise((resolve) => setTimeout(resolve, 20));

      // 后续 pong 按已发戳确认，不再误判超时。
      fakeNow += 20_000;
      heartbeat.tick();
      await waitFor(() => relay.pings.length === 4);
      await new Promise((resolve) => setTimeout(resolve, 20));
      fakeNow += 20_000;
      heartbeat.tick();
      await waitFor(() => relay.pings.length === 5);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(relay.sockets.length).toBe(2);
      expect(offline).toHaveBeenCalledTimes(1);
    } finally {
      client.stop();
      heartbeat.restore();
      nowSpy.mockRestore();
      elapsedSpy.mockRestore();
      await relay.close();
    }
  });

  it("WebSocket 打开且收到其他响应后仍等待 auth_ack", async () => {
    const warn = vi.fn();
    const relay = await startFakeRelay({
      beforeAuth(ws) {
        ws.send(JSON.stringify({ type: "pong", clientTs: 1 }));
        ws.send(JSON.stringify({ type: "pong", clientTs: -1 }));
      },
    });
    const client = createRelayClient({
      url: relay.url,
      role: "host",
      identity: async () => selfIdentity,
      logger: { info: () => {}, warn },
    });
    try {
      client.start();
      await waitFor(() => relay.auths.length === 1);
      expect(client.online).toBe(false);
      const online = client.whenOnline();
      const resolved = vi.fn();
      const observed = online.then(resolved);
      await Promise.resolve();
      expect(resolved).not.toHaveBeenCalled();
      relay.sockets[0]!.send(JSON.stringify({
        type: "auth_ack",
        deviceId: selfIdentity.deviceId,
        serverTs: Date.now(),
      }));
      await observed;
      expect(client.online).toBe(true);
    } finally {
      client.stop();
      await relay.close();
    }
  });

  it("stop 后不再重连，过期的异步 identity 结果不会建立旧代次连接", async () => {
    const heartbeat = captureHeartbeatInterval();
    const relay = await startFakeRelay();
    let resolveFirstIdentity!: (identity: PairedDeviceIdentity) => void;
    let identityCalls = 0;
    const client = createRelayClient({
      url: relay.url,
      role: "host",
      identity: () => {
        identityCalls++;
        if (identityCalls === 1) {
          return new Promise<PairedDeviceIdentity>((resolve) => {
            resolveFirstIdentity = resolve;
          });
        }
        return Promise.resolve(selfIdentity);
      },
      logger: { info: () => {}, warn: () => {} },
    });
    try {
      client.start();
      expect(identityCalls).toBe(1);
      client.stop();
      resolveFirstIdentity(selfIdentity);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(relay.sockets.length).toBe(0);
      expect(relay.auths.length).toBe(0);

      client.start();
      await waitFor(() => relay.auths.length === 1 && relay.sockets.length === 1);
      expect(identityCalls).toBe(2);
      client.stop();
      expect(heartbeat.cleared).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 1_400));
      expect(relay.sockets.length).toBe(1);
      expect(relay.auths.length).toBe(1);
    } finally {
      client.stop();
      heartbeat.restore();
      await relay.close();
    }
  });

  it("首次建连身份读取失败也进入同一退避重试，随后鉴权上线", async () => {
    const relay = await startFakeRelay();
    let identityCalls = 0;
    const client = createRelayClient({
      url: relay.url,
      role: "main",
      identity: async () => {
        identityCalls++;
        if (identityCalls === 1) throw new Error("identity temporarily unavailable");
        return selfIdentity;
      },
      logger: { info: () => {}, warn: () => {} },
    });
    try {
      client.start();
      await waitFor(() => identityCalls === 2 && relay.auths.length === 1, 3_500);
      await waitFor(() => client.online, 1_000);
    } finally {
      client.stop();
      await relay.close();
    }
  });
});

describe("入站对端在线状态（docs/paired-devices §6.2）", () => {
  function createAcceptor(records: Map<string, PairedDeviceRecord>, target: PairedDeviceIdentity) {
    const events: string[] = [];
    const hostProcess = {
      postMessage(msg: { scope?: { deviceId?: string } }, ports?: FakeMessagePort[]) {
        ports?.[0]?.start();
      },
    } as unknown as UtilityProcess;
    const acceptor = startInboundPairedDeviceAcceptor({
      identity: async () => target,
      resolvePeerRecord: async (id) => records.get(id),
      isPairingTokenValid: async () => false,
      getPrimaryHostProcess: () => hostProcess,
      onMobileSession: async () => ({
        acceptPayload() {},
        dispose: async () => {},
      }),
      logger: { info: () => {}, warn: () => {} },
    });
    acceptor.onPeerAttached((peer) => events.push(`attached:${peer.deviceId}:${peer.sessionId}`));
    acceptor.onPeerDetached((peer) => events.push(`detached:${peer.deviceId}:${peer.sessionId}`));
    return { acceptor, events };
  }

  it("手机 v2 连入触发接入通知并出现在快照里，断开后触发离线通知（设置页曾因此显示「未连接」）", async () => {
    const target = makeTestIdentity("ROG-9");
    const phone = makeTestIdentity("Android 手机");
    phone.platform = "android";
    const phoneRecord: PairedDeviceRecord = { ...toRecord(phone), clientRole: "controller" };
    const { acceptor, events } = createAcceptor(new Map([[phone.deviceId, phoneRecord]]), target);

    expect(acceptor.listPeers()).toEqual([]);
    const peer = await connectMobilePeer({
      acceptor,
      clientIdentity: phone,
      targetIdentity: target,
    });

    // 接入通知里的会话标识与快照里的是同一条连接。
    const [snapshot] = acceptor.listPeers();
    expect(snapshot?.deviceId).toBe(phone.deviceId);
    expect(events).toEqual([`attached:${phone.deviceId}:${snapshot!.sessionId}`]);
    expect(acceptor.listPeers().map((p) => p.deviceId)).toEqual([phone.deviceId]);

    peer.stream.destroy();
    await waitFor(() => events.length === 2);
    expect(events[1]).toBe(events[0]!.replace("attached:", "detached:"));
    expect(acceptor.listPeers()).toEqual([]);
    await acceptor.stop();
  });

  it("桌面 v1 的接入与离线成对出现：断开、同设备重连替换、撤销、停止都会通知，快照同步", async () => {
    const target = makeTestIdentity("ROG-9");
    const mac = makeTestIdentity("MacBook");
    const records = new Map([[mac.deviceId, toRecord(mac)]]);
    const { acceptor, events } = createAcceptor(records, target);

    const first = await connectDesktopPeer({
      acceptor,
      clientIdentity: mac,
      targetIdentity: target,
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.startsWith(`attached:${mac.deviceId}:`)).toBe(true);
    expect(acceptor.listPeers()).toHaveLength(1);

    // 同设备重连：旧连接离线、新连接接入，快照里始终只有这一台的一条当前会话。
    const second = await connectDesktopPeer({
      acceptor,
      clientIdentity: mac,
      targetIdentity: target,
    });
    await waitFor(() => events.length === 3);
    expect(events[1]!.startsWith(`detached:${mac.deviceId}:`)).toBe(true);
    expect(events[2]!.startsWith(`attached:${mac.deviceId}:`)).toBe(true);
    expect(acceptor.listPeers()).toHaveLength(1);
    expect(first.stream.destroyed).toBe(true);

    // 撤销配对：当前连接离线。
    acceptor.disconnectDevice(mac.deviceId);
    await waitFor(() => events.length === 4);
    expect(events[3]!.startsWith(`detached:${mac.deviceId}:`)).toBe(true);
    expect(acceptor.listPeers()).toEqual([]);
    expect(second.stream.destroyed).toBe(true);

    // 再次接入后停止 acceptor：同样通知离线。
    const third = await connectDesktopPeer({
      acceptor,
      clientIdentity: mac,
      targetIdentity: target,
    });
    await waitFor(() => events.length === 5);
    await acceptor.stop();
    await waitFor(() => events.length === 6);
    expect(events[5]!.startsWith(`detached:${mac.deviceId}:`)).toBe(true);
    expect(acceptor.listPeers()).toEqual([]);
    expect(third.stream.destroyed).toBe(true);
  });

  it("握手阶段就失败的连接从未接入：不触发离线通知，也不进快照", async () => {
    const target = makeTestIdentity("ROG-9");
    const stranger = makeTestIdentity("未配对设备");
    const { acceptor, events } = createAcceptor(new Map(), target);

    await expect(
      connectDesktopPeer({ acceptor, clientIdentity: stranger, targetIdentity: target }),
    ).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 50));

    expect(events).toEqual([]);
    expect(acceptor.listPeers()).toEqual([]);
    await acceptor.stop();
  });
});
