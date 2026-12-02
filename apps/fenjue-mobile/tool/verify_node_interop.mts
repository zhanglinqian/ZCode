import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { generateKeyPairSync, createHash } from "node:crypto";
import {
  createDeviceSessionHandshake,
  completeDeviceSession,
  createMobileDeviceSessionHandshake,
  completeMobileDeviceSession,
} from "../../../packages/desktop/src/shared/paired-devices/deviceSessionCrypto.ts";
import { verifyDeviceMessage } from "../../../packages/desktop/src/shared/paired-devices/deviceIdentity.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const der = publicKey.export({ type: "spki", format: "der" });
const deviceId = createHash("sha256").update(der).digest("hex").slice(0, 32);
const identity = {
  deviceId,
  privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};
// Dart 探针使用固定种子，只含测试身份，无生产凭据。
const dart = spawn("dart", ["run", "tool/crypto_peer.dart"], {
  cwd: new URL("../", import.meta.url),
  stdio: ["pipe", "pipe", "inherit"],
});
const timeout = setTimeout(() => {
  dart.kill();
  throw new Error("interop timeout");
}, 30000);
const lines = createInterface({ input: dart.stdout });
// peerId从固定Dart种子的公钥推导（RFC8410 PKCS8）。
const { createPrivateKey, createPublicKey } = await import("node:crypto");
const seed = Buffer.concat([
  Buffer.from("302e020100300506032b657004220420", "hex"),
  Buffer.alloc(32, 3),
]);
const peerDer = createPublicKey(
  createPrivateKey({ key: seed, format: "der", type: "pkcs8" }),
).export({ format: "der", type: "spki" });
const peerId = createHash("sha256").update(peerDer).digest("hex").slice(0, 32);
const dartRequester = {
  deviceId: peerId,
  displayName: "Dart interoperability probe",
  platform: "android" as const,
  appVersion: "test",
  publicKey: peerDer.toString("base64"),
};
const pairingPayload = (requester: typeof dartRequester, clientRole?: "controller") =>
  [
    clientRole ? "zcode-paired-pair/v2" : "zcode-paired-pair/v1",
    requester.deviceId,
    requester.displayName,
    requester.platform,
    requester.appVersion,
    requester.publicKey,
    ...(clientRole ? [clientRole] : []),
  ].join("\n");
const pairingPayloads = [
  pairingPayload(dartRequester),
  pairingPayload(dartRequester, "controller"),
];
const mobile = process.argv.includes("--mobile");
const own = mobile
  ? createMobileDeviceSessionHandshake({ identity, peerDeviceId: peerId })
  : createDeviceSessionHandshake({ identity, peerDeviceId: peerId });
dart.stdin.write(
  JSON.stringify({
    deviceId,
    publicKey: der.toString("base64"),
    hello: own.hello,
    pairSigningPayloads: pairingPayloads,
  }) + "\n",
);
let session: ReturnType<typeof completeDeviceSession> | undefined;
let verified = false;
for await (const line of lines) {
  if (!line.startsWith("{")) continue;
  const value = JSON.parse(line);
  if (!session) {
    if (
      value.deviceId !== peerId ||
      value.publicKey !== peerDer.toString("base64")
    )
      throw new Error("identity mismatch");
    if (
      !Array.isArray(value.pairSignatures) ||
      value.pairSignatures.length !== pairingPayloads.length ||
      !pairingPayloads.every((payload, index) =>
        verifyDeviceMessage(
          value.publicKey,
          payload,
          value.pairSignatures[index],
        ),
      )
    ) {
      throw new Error(
        "Dart pairing signatures did not verify for legacy v1 and controller v2",
      );
    }
    const controllerSignature = value.pairSignatures[1] as string;
    if (
      verifyDeviceMessage(
        value.publicKey,
        pairingPayload({
          ...dartRequester,
          displayName: "Tampered",
        }, "controller"),
        controllerSignature,
      ) ||
      verifyDeviceMessage(
        value.publicKey,
        pairingPayloads[0],
        controllerSignature,
      )
    ) {
      throw new Error(
        "controller role or requester fields were not bound to the v2 signature",
      );
    }
    if (mobile) {
      for (const mutated of [
        { ...value.hello, clientKind: "desktop" },
        { ...value.hello, protocolVersion: 1 },
        { ...value.hello, peerDeviceId: peerId },
        { ...value.hello, signature: Buffer.alloc(64).toString("base64") },
      ]) {
        let rejected = false;
        try {
          completeMobileDeviceSession({
            identity,
            peer: { deviceId: peerId, publicKey: value.publicKey },
            own: own as any,
            peerHello: mutated,
          });
        } catch {
          rejected = true;
        }
        if (!rejected) throw new Error("tampered mobile hello accepted");
      }
    }
    session = mobile
      ? completeMobileDeviceSession({
          identity,
          peer: { deviceId: peerId, publicKey: value.publicKey },
          own: own as any,
          peerHello: value.hello,
        })
      : completeDeviceSession({
          identity,
          peer: { deviceId: peerId, publicKey: value.publicKey },
          own: own as any,
          peerHello: value.hello,
        });
    dart.stdin.write(session.seal(Buffer.from("node→dart 配对探针")) + "\n");
  } else {
    if (session.open(JSON.stringify(value)).toString() !== "dart→node 配对探针")
      throw new Error("plaintext mismatch");
    verified = true;
    dart.stdin.end();
  }
}
clearTimeout(timeout);
if (!verified) throw new Error("missing Dart response");
console.log(
  "PASS: actual desktop Node implementation ↔ Dart handshake/signature/HKDF/AES-GCM",
);
