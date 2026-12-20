import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  sign as signBytes,
  verify as verifyBytes,
} from "node:crypto";
import {
  deviceSessionDataFrameSchema,
  deviceSessionHelloSchema,
  isPairedDeviceProductCompatible,
  mobileDeviceSessionHelloSchema,
  mobileDeviceHelloSigningPayload,
  type MobileDeviceSessionHello,
  type DeviceSessionDataFrame,
  type DeviceSessionHello,
  type PairedDeviceId,
  type PairedDevicePublicKey,
} from "@zcode/shared/paired-devices";
import { ZCODE_PRODUCT_ID } from "@zcode/shared";
import type { PairedDevicePeerSession } from "./contract.js";

const SESSION_PROTOCOL = "zcode-paired-device/v1";
const MAX_COUNTER = Number.MAX_SAFE_INTEGER;
/** 12 字节 nonce：4 字节保留 0 + 8 字节大端 counter；收发方向各用独立密钥，故 nonce 不跨方向复用。 */
const NONCE_PREFIX = Buffer.alloc(4);

export interface DeviceSessionOwnHello {
  hello: DeviceSessionHello;
  ephemeralPrivateKeyPem: string;
}

function helloSignatureMessage(
  deviceId: string,
  peerDeviceId: string,
  ephemeralPublicKey: string,
): string {
  return `${deviceId}\n${peerDeviceId}\n${ephemeralPublicKey}`;
}

/** 每条连接新建一次；临时私钥只随返回值留在调用方内存，握手完成后即可丢弃。 */
export function createDeviceSessionHandshake(params: {
  identity: { deviceId: PairedDeviceId; privateKey: string; productId?: "zcode" | "fenjue" };
  peerDeviceId: PairedDeviceId;
}): DeviceSessionOwnHello {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const ephemeralPublicKey = (publicKey.export({ type: "spki", format: "der" }) as Buffer).toString(
    "base64",
  );
  const message = helloSignatureMessage(
    params.identity.deviceId,
    params.peerDeviceId,
    ephemeralPublicKey,
  );
  const hello = deviceSessionHelloSchema.parse({
    protocolVersion: 1,
    deviceId: params.identity.deviceId,
    peerDeviceId: params.peerDeviceId,
    productId: params.identity.productId ?? ZCODE_PRODUCT_ID,
    ephemeralPublicKey,
    signature: signBytes(
      null,
      Buffer.from(message, "utf8"),
      createPrivateKey(params.identity.privateKey),
    ).toString("base64"),
  });
  return {
    hello,
    ephemeralPrivateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

/**
 * 用对端 hello 完成握手。任一校验失败都抛错，调用方必须关闭该连接，不得回落到明文。
 * 两端派生出的 sendKey 恰好互为对方的 recvKey。
 */
export function completeDeviceSession(params: {
  identity: { deviceId: PairedDeviceId };
  peer: { deviceId: PairedDeviceId; publicKey: PairedDevicePublicKey };
  own: DeviceSessionOwnHello;
  peerHello: unknown;
}): PairedDevicePeerSession {
  // 用带稳定错误码的错误代替 ZodError：目标端按错误码整串匹配决定回传哪种拒绝原因
  // （packages/shared 的 helloRejectReasonForError）。协议版本不符单列，其余结构问题归 malformed。
  const parsedHello = deviceSessionHelloSchema.safeParse(params.peerHello);
  if (!parsedHello.success) {
    const versionIssue = parsedHello.error.issues.some(
      (issue) => issue.path[0] === "protocolVersion",
    );
    throw new Error(
      versionIssue
        ? "paired-device.handshake.unsupportedProtocol"
        : "paired-device.handshake.malformed",
    );
  }
  const peerHello = parsedHello.data;
  if (
    peerHello.deviceId !== params.peer.deviceId ||
    peerHello.peerDeviceId !== params.identity.deviceId ||
    peerHello.protocolVersion !== params.own.hello.protocolVersion
  ) {
    throw new Error("paired-device.handshake.identityMismatch");
  }
  if (
    !isPairedDeviceProductCompatible(
      params.own.hello.productId ?? ZCODE_PRODUCT_ID,
      peerHello.productId,
    )
  ) {
    // 方案 §4.4/§4.7：配对会话同样受产品门禁约束，产品不同不得建立端到端会话。
    throw new Error("paired-device.handshake.productMismatch");
  }
  const message = helloSignatureMessage(
    peerHello.deviceId,
    peerHello.peerDeviceId,
    peerHello.ephemeralPublicKey,
  );
  if (
    !verifyBytes(
      null,
      Buffer.from(message, "utf8"),
      createPublicKey({
        key: Buffer.from(params.peer.publicKey, "base64"),
        format: "der",
        type: "spki",
      }),
      Buffer.from(peerHello.signature, "base64"),
    )
  ) {
    throw new Error("paired-device.handshake.badSignature");
  }
  return deriveVerifiedDeviceSession(params, peerHello);
}

/** 仅在身份及签名验证后调用；v1与v2共享会话加密实现，避免两套计数器规则。 */
function deriveVerifiedDeviceSession(
  params: {
    identity: { deviceId: PairedDeviceId };
    own: { hello: { ephemeralPublicKey: string }; ephemeralPrivateKeyPem: string };
  },
  peerHello: { deviceId: string; ephemeralPublicKey: string },
): PairedDevicePeerSession {
  const sharedSecret = diffieHellman({
    privateKey: createPrivateKey(params.own.ephemeralPrivateKeyPem),
    publicKey: createPublicKey({
      key: Buffer.from(peerHello.ephemeralPublicKey, "base64"),
      format: "der",
      type: "spki",
    }),
  });
  // salt 同时绑定双方临时公钥，任一方被替换都会得到不同密钥。
  const salt = createHash("sha256")
    .update(
      [params.own.hello.ephemeralPublicKey, peerHello.ephemeralPublicKey].slice().sort().join("\n"),
    )
    .digest();
  const derive = (from: string, to: string): Buffer =>
    Buffer.from(hkdfSync("sha256", sharedSecret, salt, `${SESSION_PROTOCOL}/${from}/${to}`, 32));
  const sendKey = derive(params.identity.deviceId, peerHello.deviceId);
  const receiveKey = derive(peerHello.deviceId, params.identity.deviceId);

  let sendCounter = 0;
  let receiveCounter = -1;
  const nonceFor = (counter: number): Buffer => {
    const nonce = Buffer.alloc(12);
    NONCE_PREFIX.copy(nonce, 0);
    nonce.writeBigUInt64BE(BigInt(counter), 4);
    return nonce;
  };

  return {
    seal(plaintext) {
      if (sendCounter >= MAX_COUNTER) throw new Error("paired-device.session.counterExhausted");
      const counter = sendCounter++;
      const cipher = createCipheriv("aes-256-gcm", sendKey, nonceFor(counter));
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const frame: DeviceSessionDataFrame = {
        counter,
        ciphertext: Buffer.concat([encrypted, cipher.getAuthTag()]).toString("base64"),
      };
      // 落盘前过一遍 schema，保证 wire 形状与 @zcode/shared/paired-devices 一致。
      deviceSessionDataFrameSchema.parse(frame);
      return JSON.stringify(frame);
    },
    open(wire) {
      const frame = deviceSessionDataFrameSchema.parse(JSON.parse(wire));
      // counter 必须严格递增：重复（重放）或回退都终止会话。
      if (frame.counter <= receiveCounter) throw new Error("paired-device.session.replay");
      const decipher = createDecipheriv("aes-256-gcm", receiveKey, nonceFor(frame.counter));
      const payload = Buffer.from(frame.ciphertext, "base64");
      decipher.setAuthTag(payload.subarray(payload.length - 16));
      const plaintext = Buffer.concat([
        decipher.update(payload.subarray(0, payload.length - 16)),
        decipher.final(),
      ]);
      receiveCounter = frame.counter;
      return plaintext;
    },
  };
}

export interface MobileDeviceSessionOwnHello {
  hello: MobileDeviceSessionHello;
  ephemeralPrivateKeyPem: string;
}

export function createMobileDeviceSessionHandshake(params: {
  identity: { deviceId: PairedDeviceId; privateKey: string };
  peerDeviceId: PairedDeviceId;
}): MobileDeviceSessionOwnHello {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const fields = {
    protocolVersion: 2 as const,
    clientKind: "mobile" as const,
    deviceId: params.identity.deviceId,
    peerDeviceId: params.peerDeviceId,
    ephemeralPublicKey: (publicKey.export({ type: "spki", format: "der" }) as Buffer).toString(
      "base64",
    ),
  };
  const signature = signBytes(
    null,
    Buffer.from(mobileDeviceHelloSigningPayload(fields), "utf8"),
    createPrivateKey(params.identity.privateKey),
  ).toString("base64");
  return {
    hello: mobileDeviceSessionHelloSchema.parse({ ...fields, signature }),
    ephemeralPrivateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

export function completeMobileDeviceSession(params: {
  identity: { deviceId: PairedDeviceId };
  peer: { deviceId: PairedDeviceId; publicKey: PairedDevicePublicKey };
  own: MobileDeviceSessionOwnHello;
  peerHello: unknown;
}): PairedDevicePeerSession {
  // 同 completeDeviceSession：用带稳定错误码的错误代替 ZodError，目标端据此回传拒绝原因。
  const parsedHello = mobileDeviceSessionHelloSchema.safeParse(params.peerHello);
  if (!parsedHello.success) {
    throw new Error(
      parsedHello.error.issues.some((issue) => issue.path[0] === "protocolVersion")
        ? "paired-device.handshake.unsupportedProtocol"
        : "paired-device.handshake.malformed",
    );
  }
  const hello = parsedHello.data;
  if (hello.deviceId !== params.peer.deviceId || hello.peerDeviceId !== params.identity.deviceId) {
    throw new Error("paired-device.handshake.identityMismatch");
  }
  // v2签名绑定手机和replayable，禁止把手机连接降级成受信桌面中继。
  const key = createPublicKey({
    key: Buffer.from(params.peer.publicKey, "base64"),
    format: "der",
    type: "spki",
  });
  if (
    !verifyBytes(
      null,
      Buffer.from(mobileDeviceHelloSigningPayload(hello), "utf8"),
      key,
      Buffer.from(hello.signature, "base64"),
    )
  ) {
    throw new Error("paired-device.handshake.badSignature");
  }
  return deriveVerifiedDeviceSession(params, hello);
}
