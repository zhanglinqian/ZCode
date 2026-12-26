import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  deviceSessionHelloSchema,
  isPairedDeviceProductCompatible,
  pairedDeviceRecordSchema,
  resolvePairedDeviceRecordProductId,
  pairingRequestSigningPayload,
  pairingRequestSchema,
  type PairedDeviceId,
  type PairedDevicePublicKey,
} from "@zcode/shared/paired-devices";
import {
  completeDeviceSession,
  createDeviceSessionHandshake,
} from "../src/shared/paired-devices/index.js";

/**
 * 配对设备产品门禁（焚诀独立并存方案 §4.4/§4.7）。
 *
 * 不变量：
 * - 新旧端互补：官方端把缺失 productId 当官方；焚诀端对缺失 fail-closed。
 * - 配对申请与设备记录携带 productId，目标端与发起端各自校验。
 * - 端到端会话握手携带 productId，不一致直接抛错，不得落入明文或继续 RPC。
 * - productId 不进入签名载荷，保持与既有中继/旧端兼容。
 */
const A = "a".repeat(32) as PairedDeviceId;
const B = "b".repeat(32) as PairedDeviceId;

function makeIdentity(deviceId: PairedDeviceId, productId?: "zcode" | "fenjue") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    deviceId,
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    productId,
  };
}

function complete(
  local: ReturnType<typeof makeIdentity>,
  localPeerId: PairedDeviceId,
  own: ReturnType<typeof createDeviceSessionHandshake>,
  peer: { deviceId: PairedDeviceId; publicKey: PairedDevicePublicKey },
  peerHello: unknown,
) {
  return completeDeviceSession({
    identity: local,
    peer: { deviceId: peer.deviceId, publicKey: peer.publicKey },
    own,
    peerHello,
  });
}

describe("配对设备产品兼容判定", () => {
  it("同产品接受，异产品拒绝", () => {
    expect(isPairedDeviceProductCompatible("zcode", "zcode")).toBe(true);
    expect(isPairedDeviceProductCompatible("fenjue", "fenjue")).toBe(true);
    expect(isPairedDeviceProductCompatible("zcode", "fenjue")).toBe(false);
    expect(isPairedDeviceProductCompatible("fenjue", "zcode")).toBe(false);
  });

  it("缺 productId 的旧端：官方接受，焚诀 fail-closed", () => {
    expect(isPairedDeviceProductCompatible("zcode", undefined)).toBe(true);
    expect(isPairedDeviceProductCompatible("fenjue", undefined)).toBe(false);
  });

  it("本地记录缺 productId 按本机产品解析，旧配对升级后仍兼容（2026-12-27）", () => {
    // 记录层：2026-12-20 前落库的焚诀记录没有 productId，不能再被解析成官方 zcode。
    expect(resolvePairedDeviceRecordProductId(undefined, "fenjue")).toBe("fenjue");
    expect(resolvePairedDeviceRecordProductId(undefined, "zcode")).toBe("zcode");
    // 记录已带 productId 时原样返回，显式异产品记录仍由调用方判不兼容。
    expect(resolvePairedDeviceRecordProductId("zcode", "fenjue")).toBe("zcode");
    expect(
      isPairedDeviceProductCompatible(
        "fenjue",
        resolvePairedDeviceRecordProductId(undefined, "fenjue"),
      ),
    ).toBe(true);
    // 实时自述的 fail-closed 不变：旧端 hello 仍被焚诀拒绝。
    expect(isPairedDeviceProductCompatible("fenjue", undefined)).toBe(false);
  });
});

describe("配对协议 schema 携带 productId", () => {
  const requesterBase = {
    deviceId: A,
    displayName: "dev",
    platform: "linux" as const,
    appVersion: "4.2.1",
    publicKey: "AAAA",
  };
  const requestBase = {
    pairRequestId: "request-12345678",
    requestedAt: 1,
    signature: "sig",
    requester: requesterBase,
  };

  it("配对申请 requester 接受 zcode/fenjue，拒绝未知产品", () => {
    expect(pairingRequestSchema.safeParse(requestBase).success).toBe(true);
    expect(
      pairingRequestSchema.safeParse({
        ...requestBase,
        requester: { ...requesterBase, productId: "fenjue" },
      }).success,
    ).toBe(true);
    expect(
      pairingRequestSchema.safeParse({
        ...requestBase,
        requester: { ...requesterBase, productId: "codex" },
      }).success,
    ).toBe(false);
  });

  it("productId 不进入签名载荷（兼容既有中继与旧端）", () => {
    expect(pairingRequestSigningPayload(requesterBase as never)).toBe(
      pairingRequestSigningPayload({ ...requesterBase, productId: "fenjue" } as never),
    );
  });

  it("设备记录接受可选 productId，拒绝未知产品", () => {
    const record = {
      deviceId: A,
      displayName: "dev",
      platform: "linux" as const,
      appVersion: "4.2.1",
      publicKey: "AAAA",
      pairedAt: 1,
    };
    expect(pairedDeviceRecordSchema.safeParse(record).success).toBe(true);
    expect(
      pairedDeviceRecordSchema.safeParse({ ...record, productId: "fenjue" }).success,
    ).toBe(true);
    expect(
      pairedDeviceRecordSchema.safeParse({ ...record, productId: "codex" }).success,
    ).toBe(false);
  });

  it("会话 hello schema 接受 productId", () => {
    expect(
      deviceSessionHelloSchema.safeParse({
        protocolVersion: 1,
        deviceId: A,
        peerDeviceId: B,
        productId: "fenjue",
        ephemeralPublicKey: "x".repeat(40),
        signature: "sig",
      }).success,
    ).toBe(true);
  });
});

describe("端到端会话握手的 productId 门禁", () => {
  it("同产品（fenjue ↔ fenjue）握手成功", () => {
    const local = makeIdentity(A, "fenjue");
    const peer = makeIdentity(B, "fenjue");
    const ownLocal = createDeviceSessionHandshake({ identity: local, peerDeviceId: B });
    const ownPeer = createDeviceSessionHandshake({ identity: peer, peerDeviceId: A });
    expect(ownLocal.hello.productId).toBe("fenjue");
    expect(() =>
      complete(local, B, ownLocal, { deviceId: B, publicKey: peer.publicKey }, ownPeer.hello),
    ).not.toThrow();
  });

  it("跨产品（fenjue ↔ zcode）握手抛 productMismatch", () => {
    const local = makeIdentity(A, "fenjue");
    const peer = makeIdentity(B, "zcode");
    const ownLocal = createDeviceSessionHandshake({ identity: local, peerDeviceId: B });
    const ownPeer = createDeviceSessionHandshake({ identity: peer, peerDeviceId: A });
    expect(() =>
      complete(local, B, ownLocal, { deviceId: B, publicKey: peer.publicKey }, ownPeer.hello),
    ).toThrow("paired-device.handshake.productMismatch");
  });

  it("焚诀端遇到无 productId 的旧端 hello fail-closed", () => {
    const local = makeIdentity(A, "fenjue");
    const peer = makeIdentity(B, undefined); // 无 productId，代表旧端（默认官方）
    const ownLocal = createDeviceSessionHandshake({ identity: local, peerDeviceId: B });
    const ownPeer = createDeviceSessionHandshake({ identity: peer, peerDeviceId: A });
    const legacyHello = { ...ownPeer.hello };
    delete (legacyHello as { productId?: string }).productId;
    expect(() =>
      complete(local, B, ownLocal, { deviceId: B, publicKey: peer.publicKey }, legacyHello),
    ).toThrow("paired-device.handshake.productMismatch");
  });

  it("官方端遇到无 productId 的旧端 hello 仍可握手", () => {
    const local = makeIdentity(A, "zcode");
    const peer = makeIdentity(B, undefined);
    const ownLocal = createDeviceSessionHandshake({ identity: local, peerDeviceId: B });
    const ownPeer = createDeviceSessionHandshake({ identity: peer, peerDeviceId: A });
    const legacyHello = { ...ownPeer.hello };
    delete (legacyHello as { productId?: string }).productId;
    expect(() =>
      complete(local, B, ownLocal, { deviceId: B, publicKey: peer.publicKey }, legacyHello),
    ).not.toThrow();
  });
});
