import { EventEmitter } from "node:events";
import { createHash, generateKeyPairSync } from "node:crypto";
import type { UtilityProcess } from "electron";
import { WebSocketServer } from "ws";
import { describe, expect, it, vi } from "vitest";
import type { PairedDeviceId, PairedDeviceRecord } from "@zcode/shared/paired-devices";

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
