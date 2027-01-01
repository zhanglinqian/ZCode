import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pairedDeviceRecordSchema, type PairedDeviceRecord } from "@zcode/shared/paired-devices";
import type { PairedDeviceIdentity } from "../../packages/desktop/src/shared/paired-devices/contract.js";
import { createSelfHostedStunUrl } from "../../packages/desktop/src/shared/paired-devices/p2p/index.js";
import { verifyWindowsPrivateDirectoryAcl } from "../../packages/desktop/src/shared/paired-devices/release-upload/windowsAcl.js";

export const usage =
  "Usage: peer.mjs --role host|main --base DIR --relay wss://URL --interface NAME [--control-dir DIR (Host)] [--stun stun:HOST:PORT]";

export function parsePeerArgs(args: string[]) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      role: { type: "string" },
      base: { type: "string" },
      relay: { type: "string" },
      interface: { type: "string" },
      "control-dir": { type: "string" },
      stun: { type: "string" },
    },
  });
  const { role, base, relay, interface: interfaceName, "control-dir": controlDir, stun } = values;
  if (
    new Set(tokens.map((token) => token.kind === "option" && token.name)).size !== tokens.length ||
    (role !== "host" && role !== "main") ||
    !base?.trim() ||
    !relay ||
    !interfaceName?.trim() ||
    interfaceName.includes("\0") ||
    (role === "host" ? !controlDir?.trim() : controlDir !== undefined)
  ) {
    throw new Error(usage);
  }
  const relayUrl = new URL(relay);
  if (
    relayUrl.protocol !== "wss:" ||
    relayUrl.username ||
    relayUrl.password ||
    relayUrl.hash ||
    relayUrl.search
  ) {
    throw new Error(usage);
  }
  if (relayUrl.pathname === "/") relayUrl.pathname = "/v1/ws";
  const stunUrl = stun ?? createSelfHostedStunUrl(relayUrl.href);
  const stunAddress = stunUrl && /^stun:([a-zA-Z0-9.-]+|\[[\da-fA-F:]+\]):(\d{1,5})$/.exec(stunUrl);
  if (
    !stunUrl ||
    !stunAddress?.[1] ||
    new URL(`https://${stunAddress[1]}`).hostname !== relayUrl.hostname ||
    Number(stunAddress[2]) < 1 ||
    Number(stunAddress[2]) > 65535
  ) {
    throw new Error(usage);
  }
  return {
    role,
    base: resolve(base),
    relayUrl: relayUrl.href,
    interfaceName,
    controlDirectory: controlDir ? resolve(controlDir) : undefined,
    stunUrl,
  } as const;
}

export type PeerRole = ReturnType<typeof parsePeerArgs>["role"];

async function requirePrivatePath(path: string, directory: boolean) {
  const info = await lstat(path);
  if (directory ? !info.isDirectory() : !info.isFile()) throw new Error("invalid identity path");
  if (process.platform === "win32") await verifyWindowsPrivateDirectoryAcl(path);
  else if (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error("insecure identity path");
  return info;
}

function parseIdentity(value: Record<string, unknown>): PairedDeviceRecord {
  const record = pairedDeviceRecordSchema
    .pick({
      deviceId: true,
      publicKey: true,
      displayName: true,
      platform: true,
      appVersion: true,
      productId: true,
    })
    .strict()
    .parse(value);
  if (record.productId !== "fenjue" || record.platform === "android")
    throw new Error("invalid identity product or platform");
  const der = Buffer.from(record.publicKey, "base64");
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  if (
    key.asymmetricKeyType !== "ed25519" ||
    key.export({ format: "der", type: "spki" }).toString("base64") !== record.publicKey ||
    createHash("sha256").update(der).digest("hex").slice(0, 32) !== record.deviceId
  ) {
    throw new Error("invalid identity key binding");
  }
  return { ...record, pairedAt: 0 };
}

export async function loadPeerConfig(base: string, role: PeerRole) {
  await requirePrivatePath(base, true);
  await access(base, constants.W_OK);
  const path = join(base, "identities.json");
  const expected = await requirePrivatePath(path, false);
  const file = await open(
    path,
    constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW),
  );
  try {
    const actual = await file.stat();
    if (
      actual.dev !== expected.dev ||
      actual.ino !== expected.ino ||
      actual.mode !== expected.mode ||
      actual.size > 16_384
    ) {
      throw new Error("invalid identity file");
    }
    const document = JSON.parse(await file.readFile("utf8"));
    if (!document || Object.keys(document).length !== 2 || !document.host || !document.main) {
      throw new Error("invalid identities");
    }
    const { privateKey, ...publicFields } = document[role];
    const { pairedAt: _pairedAt, ...local } = parseIdentity(publicFields);
    const peer = parseIdentity(document[role === "host" ? "main" : "host"]);
    if (local.deviceId === peer.deviceId || typeof privateKey !== "string")
      throw new Error("invalid local identity");
    const localKey = createPrivateKey(privateKey);
    if (
      localKey.asymmetricKeyType !== "ed25519" ||
      createPublicKey(localKey).export({ format: "der", type: "spki" }).toString("base64") !==
        local.publicKey
    ) {
      throw new Error("local identity key mismatch");
    }
    const self: PairedDeviceIdentity = { ...local, privateKey };
    const revokedPath = join(base, `revoked-${self.deviceId}-${peer.deviceId}`);
    const revoked = await lstat(revokedPath).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    return { self, peer, path, fingerprint: actual, revokedPath, revoked };
  } finally {
    await file.close();
  }
}
