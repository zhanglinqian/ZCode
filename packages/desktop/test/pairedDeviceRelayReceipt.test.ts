import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  pairingRequestSchema,
  type PairedDeviceId,
  type PairedDeviceIdentity,
  type PairedDeviceRecord,
} from "@zcode/shared/paired-devices";
import { getDataBaseDir, setDataBaseDir } from "@zcode/services/node";
import { createRelayClient } from "../src/shared/paired-devices/index.js";

/**
 * 目标端在用户裁决前会读写配对目录（凭据库）。cipher 在首次构造时读环境，所以凭据密钥必须在
 * 任何 import 之前就位（仓库既有范式见 liveBigmodelProfileFixture.test.ts）：这里直接给密钥值，
 * 不走系统钥匙串，也不依赖用例的执行顺序。
 */
const credentialSecret = vi.hoisted(() => {
  const previous = process.env.ZCODE_CREDENTIAL_SECRET;
  process.env.ZCODE_CREDENTIAL_SECRET = "paired-device-relay-receipt-test-secret";
  return { previous, value: process.env.ZCODE_CREDENTIAL_SECRET };
});

/**
 * 中继配对回执的产品归属（docs/paired-devices §10 E 类，方案 §8.4 D4）。
 *
 * Bug 原因：目标端经中继批准配对时，回给发起方的本机记录没有 productId（局域网路径的回执有）。
 * 发起方收到回执后用 isPairedDeviceProductCompatible 校验对端产品：官方端对「缺字段」兼容，
 * 焚诀端对「缺字段」fail-closed——于是焚诀用户经中继配对，批准后必然报 pair.productMismatch。
 *
 * 不变量：
 * - 两端同为焚诀、经中继批准 → 发起方拿到带 productId=fenjue 的记录，不报错。
 * - 两端同为官方 → 照常成功（此前也成功，属于回归保护）。
 * - 回执的产品与本端不符 → 仍然拒绝（产品门禁不因本修复放宽）。
 */

function makeIdentity(
  seed: string,
  productId: "zcode" | "fenjue",
): PairedDeviceIdentity & { productId: "zcode" | "fenjue" } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  return {
    deviceId: createHash("sha256").update(seed).digest("hex").slice(0, 32) as PairedDeviceId,
    publicKey: publicKeyDer.toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    displayName: seed,
    platform: "darwin",
    appVersion: "test",
    productId,
  };
}

/**
 * 假中继：鉴权直接通过；收到 pair-request 后按 [receiptProductId] 回一个 accepted 回执。
 * 目标端记录的其余字段与真实目标端一致，只有 productId 可控——这正是 D4 的变量。
 */
async function startFakeRelay(receiptProductId: "zcode" | "fenjue" | undefined) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const address = wss.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const target = makeIdentity("target", receiptProductId ?? "zcode");
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as {
        type: string;
        deviceId?: string;
        requestId?: string;
      };
      if (msg.type === "auth") {
        ws.send(JSON.stringify({ type: "auth_ack", deviceId: msg.deviceId, serverTs: Date.now() }));
        return;
      }
      if (msg.type === "pair-request") {
        ws.send(
          JSON.stringify({
            type: "pair-result",
            requestId: msg.requestId,
            pairRequestId: msg.requestId,
            outcome: "accepted",
            peer: {
              deviceId: target.deviceId,
              displayName: target.displayName,
              platform: target.platform,
              appVersion: target.appVersion,
              publicKey: target.publicKey,
              pairedAt: Date.now(),
              // undefined 时整键省略——与修复前目标端的回执一致
              ...(receiptProductId ? { productId: receiptProductId } : {}),
            },
          }),
        );
      }
    });
  });
  return { wss, url: `ws://127.0.0.1:${port}`, target };
}

async function pair(params: {
  local: ReturnType<typeof makeIdentity>;
  receiptProductId: "zcode" | "fenjue" | undefined;
}): Promise<{ result: "ok"; peer: { productId?: string } } | { result: "error"; message: string }> {
  const relay = await startFakeRelay(params.receiptProductId);
  const client = createRelayClient({
    url: relay.url,
    role: "host",
    identity: async () => params.local,
    logger: { info: () => {}, warn: () => {} },
  });
  try {
    client.start();
    const peer = await client.requestPair("RELAYCODE1");
    return { result: "ok", peer: { productId: peer.productId } };
  } catch (error) {
    return { result: "error", message: error instanceof Error ? error.message : String(error) };
  } finally {
    client.stop();
    await new Promise<void>((resolve) => relay.wss.close(() => resolve()));
  }
}

describe("中继配对回执的产品归属", () => {
  it("两端同为焚诀：回执带 productId=fenjue，配对成功", async () => {
    const r = await pair({
      local: makeIdentity("initiator", "fenjue"),
      receiptProductId: "fenjue",
    });
    expect(r).toEqual({ result: "ok", peer: { productId: "fenjue" } });
  });

  it("焚诀端收到不带 productId 的旧回执：fail-closed，拒绝（产品门禁不放宽）", async () => {
    // 这是修复前目标端的回执形态。修复让目标端带上字段；旧目标端的回执仍应被拒，
    // 不能为了「让配对成功」而放宽对缺失字段的判定。
    const r = await pair({
      local: makeIdentity("initiator", "fenjue"),
      receiptProductId: undefined,
    });
    expect(r.result).toBe("error");
    expect(r.result === "error" ? r.message : "").toBe("paired-device.pair.productMismatch");
  });

  it("两端同为官方：回执带或不带 productId 都成功（旧官方端兼容，回归保护）", async () => {
    for (const receiptProductId of ["zcode", undefined] as const) {
      const r = await pair({
        local: makeIdentity("initiator", "zcode"),
        receiptProductId,
      });
      expect(r, String(receiptProductId)).toEqual({
        result: "ok",
        peer: { productId: receiptProductId },
      });
    }
  });

  it("回执的产品与本端不符：拒绝", async () => {
    const r = await pair({
      local: makeIdentity("initiator", "fenjue"),
      receiptProductId: "zcode",
    });
    expect(r).toEqual({ result: "error", message: "paired-device.pair.productMismatch" });
  });
});

/**
 * 目标端批准时交给 resolve 的设备记录，经 pair-resolve 原样透传给中继——productId 不被丢。
 * 目标端填这个字段的那一行在 createPairedDeviceService 内部（Main 闭包，不便直接构造），
 * 这里钉住它下游的传输层：只要调用方在记录里放了 productId，发起方就能收到。
 *
 * 目标端在回调前会读写配对目录（凭据库），所以这里给它一个临时数据根和凭据密钥，不碰真实存储。
 */
describe("目标端批准回执经中继透传", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-receipt-"));
  const prevDataRoot = getDataBaseDir();
  setDataBaseDir(join(dir, "data"));
  afterAll(() => {
    setDataBaseDir(prevDataRoot);
    if (credentialSecret.previous === undefined) delete process.env.ZCODE_CREDENTIAL_SECRET;
    else process.env.ZCODE_CREDENTIAL_SECRET = credentialSecret.previous;
  });

  /**
   * 黄金样例里不带 productId 的官方桌面申请（签名合法）：官方身份的目标端对「缺字段」兼容，
   * 能走过产品门禁到达用户裁决。读样例文件而不是内联——它是三端共用的单一来源，签名不会失真。
   */
  const legacyRequest = pairingRequestSchema.parse(
    (
      JSON.parse(
        readFileSync(
          join(
            import.meta.dirname,
            "../../shared/test/fixtures/paired-devices-contract-vectors.json",
          ),
          "utf8",
        ),
      ) as { requests: Record<string, unknown> }
    ).requests.desktopV1Legacy,
  );

  it("resolve(true, 记录) 里的 productId 原样出现在发往中继的 pair-resolve 里", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const address = wss.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const resolveMessages: Array<{ accept: boolean; device?: PairedDeviceRecord }> = [];
    const self = makeIdentity("target", "fenjue");
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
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
        if (msg.type === "pair-resolve") {
          resolveMessages.push(msg as unknown as { accept: boolean; device?: PairedDeviceRecord });
        }
      });
    });

    const client = createRelayClient({
      url: `ws://127.0.0.1:${port}`,
      role: "main",
      identity: async () => self,
      onPairingRequest: async ({ resolve }) => {
        await resolve(true, {
          deviceId: self.deviceId,
          displayName: self.displayName,
          platform: self.platform,
          appVersion: self.appVersion,
          publicKey: self.publicKey,
          productId: "fenjue",
          pairedAt: 1,
        });
      },
      logger: { info: () => {}, warn: () => {} },
    });
    try {
      client.start();
      await client.whenOnline();
      // 客户端已鉴权（whenOnline 已 resolve），服务端这条连接上推一条 pair-incoming
      expect(wss.clients.size).toBe(1);
      for (const serverSide of wss.clients) {
        serverSide.send(
          JSON.stringify({
            type: "pair-incoming",
            pairRequestId: legacyRequest.pairRequestId,
            request: legacyRequest,
          }),
        );
      }
      for (let i = 0; i < 100 && resolveMessages.length === 0; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      expect(resolveMessages).toHaveLength(1);
      expect(resolveMessages[0].accept).toBe(true);
      // 修复前目标端交出的记录没有 productId；这里断言的是传输层不丢字段——
      // 目标端那一行（pairedDeviceService presentRelayPairingRequest）已补上 productId。
      expect(resolveMessages[0].device?.productId).toBe("fenjue");
    } finally {
      client.stop();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});
