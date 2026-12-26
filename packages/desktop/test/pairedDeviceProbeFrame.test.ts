import { EventEmitter } from "node:events";
import { createHash, generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { PairedDeviceId } from "@zcode/shared/paired-devices";

vi.mock("electron", () => ({ MessageChannelMain: class {} }));

import { startInboundPairedDeviceAcceptor } from "../src/main/paired-devices/inboundAcceptor.js";
import {
  createFrameDecoder,
  encodeFrame,
  type ByteStream,
  type PairedDeviceIdentity,
} from "../src/shared/paired-devices/index.js";

class MemoryByteStream extends EventEmitter implements ByteStream {
  public peer?: MemoryByteStream;
  public ended = false;
  public destroyed = false;
  public readonly written: Buffer[] = [];

  public write(chunk: Buffer): void {
    if (this.destroyed) return;
    this.written.push(Buffer.from(chunk));
    const copy = Buffer.from(chunk);
    queueMicrotask(() => {
      if (!this.peer?.destroyed) this.peer?.emit("data", copy);
    });
  }

  public setNoDelay(): void {}

  public end(): void {
    if (this.destroyed) return;
    this.ended = true;
    queueMicrotask(() => {
      this.destroyed = true;
      this.emit("close");
      if (this.peer && !this.peer.destroyed) {
        this.peer.destroyed = true;
        this.peer.emit("close");
      }
    });
  }

  public destroy(error?: Error): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (error && this.listenerCount("error") > 0) this.emit("error", error);
    this.emit("close");
    if (this.peer && !this.peer.destroyed) {
      this.peer.destroyed = true;
      this.peer.emit("close");
    }
  }
}

/**
 * 周期探测帧（docs/paired-devices §4「周期探测与切换」）。
 *
 * 不变量：
 * - 首帧为 probe 时目标端只回显 nonce（probe-ack）并半关闭，不 attach、不握手、不依赖配对目录。
 * - nonce 不合法按握手 malformed 回传拒绝帧。
 * - probe 之后的连接不再被当作会话使用（目标端已 end）。
 */

function makeIdentity(seed: string): PairedDeviceIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  return {
    deviceId: createHash("sha256")
      .update(seed)
      .update(publicKeyDer)
      .digest("hex")
      .slice(0, 32) as PairedDeviceId,
    publicKey: publicKeyDer.toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    displayName: seed,
    platform: "darwin",
    appVersion: "test",
  };
}

function PairStream(): [MemoryByteStream, MemoryByteStream] {
  const a = new MemoryByteStream();
  const b = new MemoryByteStream();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

async function dialProbe(params: {
  acceptor: ReturnType<typeof startInboundPairedDeviceAcceptor>;
  frame: unknown;
}): Promise<{ frames: unknown[]; serverEnded: boolean }> {
  const [clientStream, serverStream] = new PairStream();
  const frames: unknown[] = [];
  const decoder = createFrameDecoder((raw) => frames.push(raw));
  clientStream.on("data", (chunk: Buffer) => decoder.push(chunk));
  params.acceptor.handleRelayStream(serverStream);
  clientStream.write(encodeFrame(params.frame));
  for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  return { frames, serverEnded: serverStream.ended };
}

describe("目标端（真实 acceptor）处理探测帧", () => {
  const target = makeIdentity("target");

  function makeAcceptor() {
    const logs: string[] = [];
    const acceptor = startInboundPairedDeviceAcceptor({
      identity: async () => target,
      // 发起端不在配对目录里：证明探测不依赖配对状态，也不会走到握手。
      resolvePeerRecord: async () => undefined,
      isPairingTokenValid: async () => false,
      getPrimaryHostProcess: () => undefined,
      logger: {
        info: (...args) => logs.push(args.join(" ")),
        warn: (...args) => logs.push(args.join(" ")),
      },
    });
    return { acceptor, logs };
  }

  it("probe → 回显 nonce 并半关闭，不 attach、不握手", async () => {
    const { acceptor, logs } = makeAcceptor();
    const { frames, serverEnded } = await dialProbe({
      acceptor,
      frame: { type: "probe", nonce: "0123456789abcdef" },
    });
    expect(frames).toEqual([{ type: "probe-ack", nonce: "0123456789abcdef" }]);
    expect(serverEnded).toBe(true);
    expect(logs.some((line) => line.includes("peer attached"))).toBe(false);
    expect(logs.some((line) => line.includes("inbound session failed"))).toBe(false);
  });

  it("nonce 不合法：按握手 malformed 回传拒绝帧", async () => {
    const { acceptor } = makeAcceptor();
    const { frames, serverEnded } = await dialProbe({
      acceptor,
      frame: { type: "probe", nonce: "short" },
    });
    expect(frames).toEqual([{ type: "hello-reject", reason: "malformed" }]);
    expect(serverEnded).toBe(true);
  });

  it("探测后的连接已半关闭：再发 hello 不会被当作会话", async () => {
    const { acceptor, logs } = makeAcceptor();
    const [clientStream, serverStream] = new PairStream();
    const frames: unknown[] = [];
    const decoder = createFrameDecoder((raw) => frames.push(raw));
    clientStream.on("data", (chunk: Buffer) => decoder.push(chunk));
    acceptor.handleRelayStream(serverStream);
    clientStream.write(encodeFrame({ type: "probe", nonce: "0123456789abcdef" }));
    clientStream.write(encodeFrame({ type: "hello", hello: { protocolVersion: 1 } }));
    for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(frames).toEqual([{ type: "probe-ack", nonce: "0123456789abcdef" }]);
    expect(logs.some((line) => line.includes("peer attached"))).toBe(false);
  });
});
