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
  type DeviceSessionDataFrame,
  type DeviceSessionHello,
  type PairedDeviceId,
  type PairedDevicePublicKey,
} from "@zcode/shared/paired-devices";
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
  identity: { deviceId: PairedDeviceId; privateKey: string };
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
  const peerHello = deviceSessionHelloSchema.parse(params.peerHello);
  if (
    peerHello.deviceId !== params.peer.deviceId ||
    peerHello.peerDeviceId !== params.identity.deviceId ||
    peerHello.protocolVersion !== params.own.hello.protocolVersion
  ) {
    throw new Error("paired-device.handshake.identityMismatch");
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
