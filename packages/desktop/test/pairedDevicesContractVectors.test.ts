import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  isPairedDeviceProductCompatible,
  lanPairClientFrameSchema,
  lanPairServerFrameSchema,
  mobileDeviceSessionEndpointsSchema,
  pairingRequestSigningPayload,
  pairingRequestSchema,
  relayClientMessageSchema,
  relayServerMessageSchema,
  type PairingRequester,
} from "@zcode/shared/paired-devices";
import { verifyDeviceMessage } from "../src/shared/paired-devices/index.js";

/**
 * 配对设备线格式的跨语言黄金样例（焚诀四端互联架构重构方案 §8.3 第 1 步）。
 *
 * 样例文件：packages/shared/test/fixtures/paired-devices-contract-vectors.json。
 * Go 中继读同一份文件（services/device-relay/contract_vectors_test.go）。
 *
 * 不变量：
 * - 三端对同一份样例算出相同的签名载荷与验签结果；任何一端改线格式都要先改样例。
 * - 样例的 checks 段记录的是**现行行为**，包括已知缺陷（productId 不受签名保护、
 *   手机 v2 申请声明 productId=fenjue（不进签名载荷）；中继回执缺 productId 已于 2026-12-20 修复 D4，样例同步更新）。断言失败说明行为变了，需确认是有意的。
 * - 这里不放任何密钥；样例身份由公开测试种子派生，见文件 _about.identity。
 */
interface Vector {
  pairRequestId: string;
  requester: PairingRequester;
  requestedAt: number;
  signature: string;
}

interface Vectors {
  devices: Record<"mac" | "win" | "android", PairingRequester>;
  requests: Record<string, Vector>;
  lanApproval: { frame: unknown; carriesProductId: boolean };
  relayApproval: { frame: unknown; carriesProductId: boolean };
  sessionEndpoints: { frame: unknown; wire: string; rejects: { frame: unknown }[] };
  checks: {
    /** 同一输入在两端的结果可以不同（如 android 无角色），所以按语言记录。 */
    signatureValid: Record<string, { typeScript: boolean; goRelay: boolean }>;
    signingVersion: Record<string, string>;
    payload: Record<string, string>;
    relayAcceptsAndroidWithoutRole: boolean;
    productGate: Record<string, Record<"fenjue" | "zcode", boolean>>;
    productIdIsUnsigned: boolean;
  };
}

const vectors = JSON.parse(
  readFileSync(
    new URL("../../shared/test/fixtures/paired-devices-contract-vectors.json", import.meta.url),
    "utf8",
  ),
) as Vectors;

const REQUEST_NAMES = Object.keys(vectors.requests);

describe("配对申请黄金样例", () => {
  it.each(REQUEST_NAMES)("%s：通过 strict schema 且签名有效", (name) => {
    const request = vectors.requests[name];
    const parsed = pairingRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error(parsed.error.message);
    expect(parsed.data.requester).toEqual(request.requester);
    expect(
      verifyDeviceMessage(
        request.requester.publicKey,
        pairingRequestSigningPayload(request.requester),
        request.signature,
      ),
    ).toBe(vectors.checks.signatureValid[name].typeScript);
  });

  it.each(REQUEST_NAMES)("%s：签名载荷与样例逐字节一致", (name) => {
    const request = vectors.requests[name];
    expect(pairingRequestSigningPayload(request.requester)).toBe(vectors.checks.payload[name]);
    expect(pairingRequestSigningPayload(request.requester).split("\n")[0]).toBe(
      vectors.checks.signingVersion[name],
    );
  });

  it.each(REQUEST_NAMES)("%s：申请能原样放进 LAN 帧与中继消息", (name) => {
    const request = vectors.requests[name];
    // LAN：目标端 acceptor 解析的帧形状（不带配对码）。
    expect(lanPairClientFrameSchema.safeParse({ type: "pair-request", request }).success).toBe(
      true,
    );
    // 中继：发起方发出的消息形状（码用合法格式占位，中继只校验格式）。
    const relayMessage = relayClientMessageSchema.safeParse({
      type: "pair-request",
      requestId: request.pairRequestId,
      code: "AAAAA-AAAAA-AAAAA-AAAAA-AAAAA",
      request,
    });
    expect(relayMessage.success).toBe(true);
    // 中继：批准端收到的转交消息。
    expect(
      relayServerMessageSchema.safeParse({
        type: "pair-incoming",
        pairRequestId: request.pairRequestId,
        request,
      }).success,
    ).toBe(true);
  });
});

describe("签名字段边界（现行行为，已知缺陷）", () => {
  it("productId 不受签名保护：改成任意合法值签名仍有效", () => {
    for (const name of REQUEST_NAMES) {
      const request = vectors.requests[name];
      const tampered: PairingRequester = {
        ...request.requester,
        productId: request.requester.productId === "fenjue" ? "zcode" : "fenjue",
      };
      expect(
        verifyDeviceMessage(
          tampered.publicKey,
          pairingRequestSigningPayload(tampered),
          request.signature,
        ),
        name,
      ).toBe(vectors.checks.productIdIsUnsigned);
    }
  });

  it("clientRole 受签名保护：增删或翻转角色后签名失效", () => {
    for (const name of REQUEST_NAMES) {
      const request = vectors.requests[name];
      const flipped: PairingRequester = {
        ...request.requester,
        clientRole: request.requester.clientRole ? undefined : "controller",
      };
      expect(
        verifyDeviceMessage(
          flipped.publicKey,
          pairingRequestSigningPayload(flipped),
          request.signature,
        ),
        name,
      ).toBe(false);
    }
  });

  it("TypeScript 签名函数不拒绝无角色的 android 申请（门禁在调用方，不在签名函数）", () => {
    // 与 Go 中继不同：Go 的 pairingSigningPayload 对此输入直接返回 not ok。
    // 运行时两条路径都会拒绝（LAN 由 inboundAcceptor 在验签后检查，中继由 Go 拦在转交前）。
    // 单独复用这个函数做校验会漏掉门禁，见样例 _knownBoundaries。
    const request = vectors.requests.androidV2NoRole;
    expect(request.requester.platform).toBe("android");
    expect(request.requester.clientRole).toBeUndefined();
    expect(
      verifyDeviceMessage(
        request.requester.publicKey,
        pairingRequestSigningPayload(request.requester),
        request.signature,
      ),
    ).toBe(vectors.checks.signatureValid.androidV2NoRole.typeScript);
    expect(vectors.checks.signatureValid.androidV2NoRole.goRelay).toBe(false);
  });

  it("displayName 受签名保护：改名后签名失效", () => {
    const request = vectors.requests.desktopV1;
    const renamed: PairingRequester = { ...request.requester, displayName: "Impostor" };
    expect(
      verifyDeviceMessage(
        renamed.publicKey,
        pairingRequestSigningPayload(renamed),
        request.signature,
      ),
    ).toBe(false);
  });
});

describe("产品门禁（现行行为）", () => {
  it.each(REQUEST_NAMES)("%s：各本机产品下的兼容判定与样例一致", (name) => {
    const expected = vectors.checks.productGate[name];
    const peer = vectors.requests[name].requester.productId;
    expect(isPairedDeviceProductCompatible("fenjue", peer)).toBe(expected.fenjue);
    expect(isPairedDeviceProductCompatible("zcode", peer)).toBe(expected.zcode);
  });

  it("手机 v2 申请声明 productId=fenjue：焚诀桌面接受，官方桌面拒绝", () => {
    // 2026-12-26 修复方案 §8.4 D5 的产品声明部分；appVersion 仍硬编码，待另行修复。
    expect(vectors.checks.productGate.androidV2.fenjue).toBe(true);
    expect(vectors.checks.productGate.androidV2.zcode).toBe(false);
    expect(vectors.requests.androidV2.requester.productId).toBe("fenjue");
  });
});

describe("批准回执形状（两条路径一致，方案 §8.4 D4 已修复）", () => {
  it("LAN 回执携带批准端的 productId", () => {
    const parsed = lanPairServerFrameSchema.safeParse(vectors.lanApproval.frame);
    if (!parsed.success) throw new Error(parsed.error.message);
    expect(parsed.data.accepted).toBe(true);
    expect("productId" in (parsed.data.device ?? {})).toBe(vectors.lanApproval.carriesProductId);
  });

  it("中继回执携带批准端的 productId（与 LAN 回执同值，D4 修复后两条路径一致）", () => {
    const parsed = relayServerMessageSchema.safeParse(vectors.relayApproval.frame);
    if (!parsed.success) throw new Error(parsed.error.message);
    if (parsed.data.type !== "pair-result") throw new Error("unexpected frame type");
    expect(parsed.data.outcome).toBe("accepted");
    expect("productId" in (parsed.data.peer ?? {})).toBe(vectors.relayApproval.carriesProductId);
  });

  it("批准端发出的 pair-resolve 携带的设备记录符合 schema（可以带也可以不带 productId）", () => {
    for (const device of [vectors.lanApproval.frame, vectors.relayApproval.frame]) {
      const peer =
        (device as { device?: unknown; peer?: unknown }).device ??
        (device as { peer?: unknown }).peer;
      expect(
        relayClientMessageSchema.safeParse({
          type: "pair-resolve",
          pairRequestId: "0a1b2c3d-4e5f-4061-8293-a4b5c6d7e8f9",
          accept: true,
          device: peer,
        }).success,
      ).toBe(true);
    }
  });
});

describe("样例自洽", () => {
  it("每条申请的 requester 与 devices 段的身份一致", () => {
    const byKey = new Map(
      Object.values(vectors.devices).map((device) => [device.publicKey, device]),
    );
    for (const name of REQUEST_NAMES) {
      const device = byKey.get(vectors.requests[name].requester.publicKey);
      expect(device, name).toBeDefined();
      const { productId: _p, clientRole: _c, ...rest } = vectors.requests[name].requester;
      const { productId: _dp, clientRole: _dc, ...deviceRest } = device!;
      expect(rest).toEqual(deviceRest);
    }
  });

  it("四条申请覆盖 v1 带产品、v1 旧端、v2 手机、v2 缺角色四种形态", () => {
    expect(Object.keys(vectors.requests).sort()).toEqual(
      ["androidV2", "androidV2NoRole", "desktopV1", "desktopV1Legacy"].sort(),
    );
    expect(vectors.checks.relayAcceptsAndroidWithoutRole).toBe(false);
  });
});

describe("手机会话的地址通告（docs/paired-devices §4「局域网地址是候选」）", () => {
  it("样例帧合乎 schema，发送方序列化与样例逐字节一致", () => {
    const parsed = mobileDeviceSessionEndpointsSchema.parse(vectors.sessionEndpoints.frame);
    expect(parsed).toEqual(vectors.sessionEndpoints.frame);
    expect(JSON.stringify(parsed)).toBe(vectors.sessionEndpoints.wire);
  });

  it("主机名、端口越界、超过 8 条、未知键、空列表都被拒绝", () => {
    for (const { frame } of vectors.sessionEndpoints.rejects) {
      expect(mobileDeviceSessionEndpointsSchema.safeParse(frame).success).toBe(false);
    }
  });
});
