import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as signBytes,
  verify as verifyBytes,
  type KeyObject,
} from "node:crypto";
import { hostname } from "node:os";
import { createCredentialService } from "@zcode/services/node";
import { ZCODE_PRODUCT_ID, ZCODE_VERSION } from "@zcode/shared";
import { pairedDeviceIdSchema, type PairedDevicePublicKey } from "@zcode/shared/paired-devices";
import type { PairedDeviceIdentity } from "./contract.js";

const IDENTITY_CREDENTIAL_KEY = "paired-device:identity:v1";

interface StoredIdentity {
  deviceId: string;
  publicKey: PairedDevicePublicKey;
  privateKey: string;
}

function parseStoredIdentity(raw: string): StoredIdentity | null {
  let value: Partial<StoredIdentity>;
  try {
    value = JSON.parse(raw) as Partial<StoredIdentity>;
  } catch {
    return null;
  }
  if (
    typeof value.deviceId !== "string" ||
    typeof value.publicKey !== "string" ||
    typeof value.privateKey !== "string" ||
    !pairedDeviceIdSchema.safeParse(value.deviceId).success
  ) {
    return null;
  }
  return value as StoredIdentity;
}

function toIdentity(stored: StoredIdentity): PairedDeviceIdentity {
  const platform = process.platform;
  return {
    ...stored,
    displayName: hostname() || "ZCode 设备",
    platform: platform === "win32" || platform === "linux" ? platform : "darwin",
    // 不从 electron 引入 app：本文件同时被 Main 与 Host 打包，Host 进程里 electron 不导出 app。
    appVersion: ZCODE_VERSION,
    productId: ZCODE_PRODUCT_ID,
  };
}

let identityPromise: Promise<PairedDeviceIdentity> | undefined;

/**
 * 取得（或首次创建）本机设备身份。密钥对经系统凭据加密落盘；并发调用共享同一 in-flight Promise，
 * 跨进程并发由凭据文件锁内的 saveIfAbsent 收敛到先写入者。
 */
export function getOrCreateDeviceIdentity(): Promise<PairedDeviceIdentity> {
  identityPromise ??= (async () => {
    const credentials = createCredentialService();
    const existing = await credentials.loadMany([IDENTITY_CREDENTIAL_KEY]);
    const storedRaw = existing[IDENTITY_CREDENTIAL_KEY];
    let stored = storedRaw ? parseStoredIdentity(storedRaw) : null;
    if (!stored) {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const publicKeyDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
      const candidate: StoredIdentity = {
        // deviceId 取公钥 SHA-256 前 32 位 hex：与密钥一一对应，不需要另存随机 ID。
        deviceId: createHash("sha256").update(publicKeyDer).digest("hex").slice(0, 32),
        publicKey: publicKeyDer.toString("base64"),
        privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      };
      const savedRaw = await credentials.saveIfAbsent(
        IDENTITY_CREDENTIAL_KEY,
        JSON.stringify(candidate),
      );
      stored = parseStoredIdentity(savedRaw) ?? candidate;
    }
    return toIdentity(stored);
  })();
  return identityPromise;
}

function peerKeyObject(publicKey: PairedDevicePublicKey): KeyObject {
  return createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
}

/** 设备签名（Ed25519）。`message` 的拼接规则由调用方定义并写入协议文档。 */
export function signDeviceMessage(privateKeyPem: string, message: string): string {
  return signBytes(null, Buffer.from(message, "utf8"), createPrivateKey(privateKeyPem)).toString(
    "base64",
  );
}

export function verifyDeviceMessage(
  publicKey: PairedDevicePublicKey,
  message: string,
  signature: string,
): boolean {
  try {
    return verifyBytes(
      null,
      Buffer.from(message, "utf8"),
      peerKeyObject(publicKey),
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}
