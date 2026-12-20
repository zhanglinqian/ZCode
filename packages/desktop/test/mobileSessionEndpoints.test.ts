import { EventEmitter } from "node:events";
import { createHash, generateKeyPairSync } from "node:crypto";
import { connect } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  mobileDeviceSessionEndpointsSchema,
  type PairedDeviceRecord,
} from "@zcode/shared/paired-devices";

vi.mock("electron", () => ({
  // 成对的假端口：桌面对桌面会话走 MessageChannel；本测试只断言它收不到地址通告。
  MessageChannelMain: class {
    port1 = new FakePort();
    port2 = new FakePort();
  },
}));

import { startInboundPairedDeviceAcceptor } from "../src/main/paired-devices/inboundAcceptor.js";
import {
  completeMobileDeviceSession,
  createDeviceSessionHandshake,
  createFrameDecoder,
  createMobileDeviceSessionHandshake,
  encodeFrame,
  type ByteStream,
  type PairedDeviceIdentity,
} from "../src/shared/paired-devices/index.js";

/**
 * 地址通告（docs/paired-devices §4「局域网地址是候选，不是事实」）。
 *
 * Bug 原因：手机的局域网地址只在局域网配对时记一次、永不刷新，经中继配对的记录没有地址，
 * 此后每次会话都走中继。修复：目标端在手机会话握手完成后，把本机当前可达地址作为候选发出。
 *
 * 不变量：
 * - 手机会话握手后收到的第一条数据就是地址通告，合乎 schema，端口是监听端口；
 * - 通告在 AEAD 通道内——发起端用自己的会话密钥能解开；
 * - 局域网未在监听时不发通告，但接入照常成功；
 * - 桌面对桌面会话不发通告；
 * - `peer attached` 日志带 transport，中继流与局域网连接可区分。
 */

class FakePort extends EventEmitter {
  start(): void {}
  close(): void {
    this.emit("close");
  }
  postMessage(): void {}
}

function makeIdentity(seed: string): PairedDeviceIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  return {
    deviceId: createHash("sha256")
      .update(seed)
      .update(publicKeyDer)
      .digest("hex")
      .slice(0, 32) as PairedDeviceIdentity["deviceId"],
    publicKey: publicKeyDer.toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    displayName: seed,
    platform: "darwin",
    appVersion: "test",
  };
}

const target = makeIdentity("target");
const phone = makeIdentity("phone");

function recordOf(device: PairedDeviceIdentity, controller: boolean): PairedDeviceRecord {
  return {
    deviceId: device.deviceId,
    displayName: device.displayName,
    platform: device.platform,
    appVersion: device.appVersion,
    publicKey: device.publicKey,
    pairedAt: 1,
    ...(controller ? { clientRole: "controller" as const } : {}),
  };
}

function makeAcceptor(port?: number) {
  const logs: string[] = [];
  const business: unknown[] = [];
  const acceptor = startInboundPairedDeviceAcceptor({
    identity: async () => target,
    // 手机是已批准的 controller；另一个桌面是普通 v1 控制端。
    resolvePeerRecord: async (id) =>
      id === phone.deviceId
        ? recordOf(phone, true)
        : id === desktop.deviceId
          ? recordOf(desktop, false)
          : undefined,
    isPairingTokenValid: async () => false,
    getPrimaryHostProcess: () => ({ postMessage() {} }) as never,
    port,
    onMobileSession: async () => ({
      acceptPayload: (value: unknown) => {
        business.push(value);
      },
      dispose: async () => {},
    }),
    logger: {
      info: (...args) => logs.push(args.join(" ")),
      warn: (...args) => logs.push(args.join(" ")),
    },
  });
  return { acceptor, logs, business };
}

const desktop = makeIdentity("desktop");

type Frame = { type: string; hello?: unknown; payload?: string };

async function waitFor(condition: () => boolean, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!condition() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

/** 以桌面 v1 身份握手，返回握手后到达的全部帧。 */
async function dialAsDesktop(stream: ByteStream, frames: Frame[]) {
  const own = createDeviceSessionHandshake({ identity: desktop, peerDeviceId: target.deviceId });
  stream.write(encodeFrame({ type: "hello", hello: own.hello }));
  await waitFor(() => frames.some((f) => f.type === "hello"));
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  return frames;
}

class MemoryByteStream extends EventEmitter implements ByteStream {
  public peer?: MemoryByteStream;
  public destroyed = false;

  public write(chunk: Buffer): void {
    if (this.destroyed) return;
    queueMicrotask(() => {
      if (this.peer && !this.peer.destroyed) this.peer.emit("data", Buffer.from(chunk));
    });
  }

  public setNoDelay(): void {}
  public end(): void {
    this.destroy();
  }
  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("close");
  }
}

function isIpv4Literal(host: string): boolean {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(host);
}

function pair(): [MemoryByteStream, MemoryByteStream] {
  const a = new MemoryByteStream();
  const b = new MemoryByteStream();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

describe("手机会话握手后的地址通告", () => {
  it("监听后经中继入站：第一条数据是地址通告，端口是监听端口，日志记 transport=relay", async () => {
    const { acceptor, logs, business } = makeAcceptor(0);
    const { port } = await acceptor.start();
    const [client, server] = pair();
    acceptor.handleRelayStream(server);
    try {
      const frames: Frame[] = [];
      client.on("data", (chunk: Buffer) =>
        createFrameDecoder((raw) => frames.push(raw as Frame)).push(chunk),
      );
      const own = createMobileDeviceSessionHandshake({
        identity: phone,
        peerDeviceId: target.deviceId,
      });
      client.write(encodeFrame({ type: "hello", hello: own.hello }));
      await waitFor(() => frames.some((f) => f.type === "data"));
      const session = completeMobileDeviceSession({
        identity: phone,
        peer: { deviceId: target.deviceId, publicKey: target.publicKey },
        own,
        peerHello: frames.find((f) => f.type === "hello")?.hello,
      });
      const decrypted = frames
        .filter((f) => f.type === "data")
        .map((frame) => JSON.parse(session.open(frame.payload as object).toString("utf8")));
      const notice = mobileDeviceSessionEndpointsSchema.parse(decrypted[0]);
      expect(decrypted).toHaveLength(1);
      expect(notice.endpoints.every((endpoint) => endpoint.port === port)).toBe(true);
      expect(notice.endpoints.every((endpoint) => isIpv4Literal(endpoint.host))).toBe(true);
      // 通告不进入业务：目标端的手机会话调度器收不到它。
      expect(business).toEqual([]);
      expect(logs.some((l) => l.includes("peer attached") && l.includes("transport=relay"))).toBe(
        true,
      );
    } finally {
      client.destroy();
      server.destroy();
      await acceptor.stop();
    }
  });

  it("经真实 TCP 入站：同样收到通告，日志记 transport=lan", async () => {
    const { acceptor, logs } = makeAcceptor(0);
    const { port } = await acceptor.start();
    const client = connect(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      client.once("connect", resolve);
      client.once("error", reject);
    });
    try {
      const frames: Frame[] = [];
      client.on("data", (chunk: Buffer) =>
        createFrameDecoder((raw) => frames.push(raw as Frame)).push(chunk),
      );
      const own = createMobileDeviceSessionHandshake({
        identity: phone,
        peerDeviceId: target.deviceId,
      });
      client.write(encodeFrame({ type: "hello", hello: own.hello }));
      await waitFor(() => frames.some((f) => f.type === "data"));
      const session = completeMobileDeviceSession({
        identity: phone,
        peer: { deviceId: target.deviceId, publicKey: target.publicKey },
        own,
        peerHello: frames.find((f) => f.type === "hello")?.hello,
      });
      const decrypted = frames
        .filter((f) => f.type === "data")
        .map((frame) => JSON.parse(session.open(frame.payload as object).toString("utf8")));
      const notice = mobileDeviceSessionEndpointsSchema.parse(decrypted[0]);
      expect(notice.endpoints.every((endpoint) => endpoint.port === port)).toBe(true);
      expect(logs.some((l) => l.includes("peer attached") && l.includes("transport=lan"))).toBe(
        true,
      );
    } finally {
      client.destroy();
      await acceptor.stop();
    }
  });

  it("局域网未在监听时经中继入站：接入照常成功，只是不发通告", async () => {
    const { acceptor, logs } = makeAcceptor();
    const [client, server] = pair();
    acceptor.handleRelayStream(server);
    try {
      const frames: Frame[] = [];
      client.on("data", (chunk: Buffer) =>
        createFrameDecoder((raw) => frames.push(raw as Frame)).push(chunk),
      );
      const own = createMobileDeviceSessionHandshake({
        identity: phone,
        peerDeviceId: target.deviceId,
      });
      client.write(encodeFrame({ type: "hello", hello: own.hello }));
      await waitFor(() => frames.some((f) => f.type === "hello"));
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      completeMobileDeviceSession({
        identity: phone,
        peer: { deviceId: target.deviceId, publicKey: target.publicKey },
        own,
        peerHello: frames.find((f) => f.type === "hello")?.hello,
      });
      expect(frames.map((f) => f.type)).toEqual(["hello"]);
      expect(logs.some((l) => l.includes("peer attached") && l.includes("transport=relay"))).toBe(
        true,
      );
      expect(logs.some((l) => l.includes("session failed"))).toBe(false);
    } finally {
      client.destroy();
      server.destroy();
      await acceptor.stop();
    }
  });

  it("桌面对桌面会话（v1）不发地址通告", async () => {
    const { acceptor } = makeAcceptor(0);
    await acceptor.start();
    const [client, server] = pair();
    acceptor.handleRelayStream(server);
    try {
      const frames: Frame[] = [];
      client.on("data", (chunk: Buffer) =>
        createFrameDecoder((raw) => frames.push(raw as Frame)).push(chunk),
      );
      await dialAsDesktop(client, frames);
      expect(frames.map((f) => f.type)).toEqual(["hello"]);
    } finally {
      client.destroy();
      server.destroy();
      await acceptor.stop();
    }
  });
});
