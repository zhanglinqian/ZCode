import { EventEmitter } from "node:events";
import { createHash, generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  DEVICE_SESSION_REJECTED_ERROR_PREFIX,
  deviceSessionHelloRejectFrameSchema,
  deviceSessionHelloRejectReasonSchema,
  deviceSessionRejectedErrorCode,
  helloRejectReasonForError,
  isDeviceSessionRejectedError,
  type PairedDeviceId,
} from "@zcode/shared/paired-devices";

vi.mock("electron", () => ({ MessageChannelMain: class {} }));

import { startInboundPairedDeviceAcceptor } from "../src/main/paired-devices/inboundAcceptor.js";
import {
  completeDeviceSession,
  createDeviceSessionHandshake,
  createFrameDecoder,
  encodeFrame,
  type ByteStream,
  type PairedDeviceIdentity,
} from "../src/shared/paired-devices/index.js";
import { isPermanentPairedDeviceConnectError } from "../src/host/pairedDeviceConnection.js";

/**
 * 握手拒绝原因回传（docs/paired-devices §7.3「目标端拒绝握手不回传原因」，方案 §8.4 D1）。
 *
 * Bug 原因：目标端校验发起端 hello 失败后直接 socket.destroy()，不写任何字节；发起端等不到 hello，
 * 只能看到握手超时后回落中继的结果，把明确的拒绝当成瞬时故障无限重试。
 * 修复：目标端先回一帧 { type: "hello-reject", reason } 再关流，发起端据此抛
 * paired-device.handshake.rejected.<reason>，属于永久错误。
 *
 * 不变量：
 * - reason 是封闭枚举，帧对象严格（多余键、未知原因都不是合法拒绝帧）。
 * - 目标端只回传清单内的错误；内部错误保持直接关流。
 * - 发起端拿到的错误码稳定可枚举，并被判为永久错误。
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

describe("握手拒绝帧的 wire 契约", () => {
  it("七类原因都是合法帧", () => {
    for (const reason of deviceSessionHelloRejectReasonSchema.options) {
      expect(
        deviceSessionHelloRejectFrameSchema.safeParse({ type: "hello-reject", reason }).success,
      ).toBe(true);
    }
  });

  it("未知原因、多余键、缺字段都不是合法拒绝帧", () => {
    expect(
      deviceSessionHelloRejectFrameSchema.safeParse({ type: "hello-reject", reason: "hostDown" })
        .success,
    ).toBe(false);
    expect(
      deviceSessionHelloRejectFrameSchema.safeParse({
        type: "hello-reject",
        reason: "notPaired",
        message: "free text",
      }).success,
    ).toBe(false);
    expect(deviceSessionHelloRejectFrameSchema.safeParse({ type: "hello-reject" }).success).toBe(
      false,
    );
    expect(
      deviceSessionHelloRejectFrameSchema.safeParse({ type: "hello", reason: "x" }).success,
    ).toBe(false);
  });

  it("七类 rejected.<reason> 都被判为永久错误（重连循环据此停止）", () => {
    for (const reason of deviceSessionHelloRejectReasonSchema.options) {
      expect(
        isPermanentPairedDeviceConnectError(new Error(deviceSessionRejectedErrorCode(reason))),
        reason,
      ).toBe(true);
    }
  });

  it("错误码由原因派生，前缀整体可识别", () => {
    expect(deviceSessionRejectedErrorCode("productMismatch")).toBe(
      `${DEVICE_SESSION_REJECTED_ERROR_PREFIX}productMismatch`,
    );
    for (const reason of deviceSessionHelloRejectReasonSchema.options) {
      expect(isDeviceSessionRejectedError(new Error(deviceSessionRejectedErrorCode(reason)))).toBe(
        true,
      );
    }
    expect(isDeviceSessionRejectedError(new Error("paired-device.handshake.productMismatch"))).toBe(
      false,
    );
  });

  it("目标端错误 → 回传原因：只认清单内的错误码，整串相等", () => {
    const expected: Record<string, string> = {
      "paired-device.handshake.notPaired": "notPaired",
      "paired-device.handshake.revoked": "revoked",
      "paired-device.handshake.productMismatch": "productMismatch",
      "paired-device.handshake.badSignature": "badSignature",
      "paired-device.handshake.identityMismatch": "identityMismatch",
      "paired-device.handshake.malformed": "malformed",
      "paired-device.handshake.unsupportedProtocol": "unsupportedProtocol",
      "paired-device.handshake.expectedHello": "unsupportedProtocol",
    };
    for (const [code, reason] of Object.entries(expected)) {
      expect(helloRejectReasonForError(new Error(code)), code).toBe(reason);
    }
    // 内部错误与瞬时错误不回传
    for (const code of [
      "paired-device.hostUnavailable",
      "paired-device.stream.closed",
      "paired-device.mobileUnavailable",
      "paired-device.controller.desktopAttachmentDenied",
      "paired-device.mobile.roleRequired",
      "ECONNRESET",
    ]) {
      expect(helloRejectReasonForError(new Error(code)), code).toBeUndefined();
    }
    // 子串匹配会把内部细节当成可回传的拒绝，必须整串相等
    expect(
      helloRejectReasonForError(new Error("failed: paired-device.handshake.notPaired")),
    ).toBeUndefined();
  });
});

describe("握手校验抛出带稳定错误码的错误", () => {
  const target = makeIdentity("target");
  const initiator = makeIdentity("initiator");

  function completeWith(peerHello: unknown): unknown {
    const own = createDeviceSessionHandshake({
      identity: target,
      peerDeviceId: initiator.deviceId,
    });
    try {
      completeDeviceSession({
        identity: target,
        peer: { deviceId: initiator.deviceId, publicKey: initiator.publicKey },
        own,
        peerHello,
      });
      return undefined;
    } catch (error) {
      return error;
    }
  }

  it("结构不合法的 hello 抛 handshake.malformed，而不是 ZodError", () => {
    const error = completeWith({ protocolVersion: 1, deviceId: "x" });
    expect((error as Error).message).toBe("paired-device.handshake.malformed");
    expect(helloRejectReasonForError(error)).toBe("malformed");
  });

  it("协议版本不符抛 handshake.unsupportedProtocol", () => {
    const own = createDeviceSessionHandshake({
      identity: initiator,
      peerDeviceId: target.deviceId,
    });
    const error = completeWith({ ...own.hello, protocolVersion: 2 });
    expect((error as Error).message).toBe("paired-device.handshake.unsupportedProtocol");
    expect(helloRejectReasonForError(error)).toBe("unsupportedProtocol");
  });

  it("产品不符抛 handshake.productMismatch", () => {
    const fenjue = { ...initiator, productId: "fenjue" as const };
    const own = createDeviceSessionHandshake({ identity: fenjue, peerDeviceId: target.deviceId });
    const error = completeWith(own.hello);
    expect((error as Error).message).toBe("paired-device.handshake.productMismatch");
    expect(helloRejectReasonForError(error)).toBe("productMismatch");
  });

  it("签名无效抛 handshake.badSignature", () => {
    const own = createDeviceSessionHandshake({
      identity: initiator,
      peerDeviceId: target.deviceId,
    });
    const error = completeWith({ ...own.hello, signature: Buffer.alloc(64).toString("base64") });
    expect((error as Error).message).toBe("paired-device.handshake.badSignature");
  });
});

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

/** 把发起端写出的字节喂给真实 acceptor（目标端），收集目标端回写的全部帧。 */
async function dialTarget(params: {
  acceptor: ReturnType<typeof startInboundPairedDeviceAcceptor>;
  target: PairedDeviceIdentity;
  initiator: PairedDeviceIdentity;
  helloOverride?: Partial<Record<string, unknown>>;
}): Promise<{ frames: unknown[]; serverEnded: boolean }> {
  const [clientStream, serverStream] = new PairStream();
  const frames: unknown[] = [];
  const decoder = createFrameDecoder((raw) => frames.push(raw));
  clientStream.on("data", (chunk: Buffer) => decoder.push(chunk));
  params.acceptor.handleRelayStream(serverStream);
  const own = createDeviceSessionHandshake({
    identity: params.initiator,
    peerDeviceId: params.target.deviceId,
  });
  clientStream.write(
    encodeFrame({ type: "hello", hello: { ...own.hello, ...params.helloOverride } }),
  );
  // 等目标端的回写经微任务队列送达
  for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  return { frames, serverEnded: serverStream.ended };
}

function PairStream(): [MemoryByteStream, MemoryByteStream] {
  const a = new MemoryByteStream();
  const b = new MemoryByteStream();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

describe("目标端（真实 acceptor）回传拒绝原因", () => {
  const target = makeIdentity("target");
  const initiator = makeIdentity("initiator");

  function makeAcceptor(recordFor: (id: string) => PairedDeviceIdentity | undefined) {
    const logs: string[] = [];
    const acceptor = startInboundPairedDeviceAcceptor({
      identity: async () => target,
      resolvePeerRecord: async (id) => {
        const found = recordFor(id);
        return found
          ? {
              deviceId: found.deviceId,
              displayName: found.displayName,
              platform: found.platform,
              appVersion: found.appVersion,
              publicKey: found.publicKey,
              pairedAt: 1,
            }
          : undefined;
      },
      isPairingTokenValid: async () => false,
      getPrimaryHostProcess: () => undefined,
      logger: {
        info: (...args) => logs.push(args.join(" ")),
        warn: (...args) => logs.push(args.join(" ")),
      },
    });
    return { acceptor, logs };
  }

  it("未配对：先回 hello-reject(notPaired) 再半关闭", async () => {
    const { acceptor, logs } = makeAcceptor(() => undefined);
    const { frames, serverEnded } = await dialTarget({ acceptor, target, initiator });
    expect(frames).toEqual([{ type: "hello-reject", reason: "notPaired" }]);
    expect(serverEnded).toBe(true);
    expect(logs.some((line) => line.includes("error=paired-device.handshake.notPaired"))).toBe(
      true,
    );
  });

  it("异产品 hello：回 hello-reject(productMismatch)", async () => {
    const { acceptor } = makeAcceptor(() => initiator);
    // productId 不在签名载荷内（契约：保持与旧端兼容），所以改它不会让签名失效；
    // 目标端先查产品、后验签，因此这里以 productMismatch 拒绝，而不是 badSignature。
    const { frames } = await dialTarget({
      acceptor,
      target,
      initiator,
      helloOverride: { productId: "fenjue" },
    });
    expect(frames).toEqual([{ type: "hello-reject", reason: "productMismatch" }]);
  });

  it("结构不合法的 hello：回 hello-reject(malformed)", async () => {
    const { acceptor } = makeAcceptor(() => initiator);
    const { frames } = await dialTarget({
      acceptor,
      target,
      initiator,
      helloOverride: { deviceId: 5 },
    });
    expect(frames).toEqual([{ type: "hello-reject", reason: "malformed" }]);
  });

  it("合法 hello 但目标 Host 不可用：不回传拒绝帧（内部错误），直接关流", async () => {
    // initiator 与 target 同为官方产品，合法 hello 通过全部握手校验，走到取 Host 进程时失败。
    // hostUnavailable 是目标端的瞬时状态，不在回传清单内：保持直接 destroy（end() 不会被调用）。
    const { acceptor, logs } = makeAcceptor(() => initiator);
    const { frames, serverEnded } = await dialTarget({ acceptor, target, initiator });
    expect(frames).toEqual([]);
    expect(serverEnded).toBe(false);
    expect(logs.some((line) => line.includes("error=paired-device.hostUnavailable"))).toBe(true);
  });
});
