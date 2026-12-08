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
  createDeviceSessionHandshake,
  createFrameDecoder,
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
  clientStream.write(encodeFrame({ type: "hello", hello: own.hello }));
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
      await expect(inFlightConnect).rejects.toThrow("closed-before-handshake");
      expect(peerB.stream.destroyed).toBe(false);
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
