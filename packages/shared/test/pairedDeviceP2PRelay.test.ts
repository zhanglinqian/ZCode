import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  p2pSignalSigningPayload,
  releaseUploadCapabilitySigningPayload,
  releaseUploadSignalSigningPayload,
  relayClientMessageSchema,
  relayServerMessageSchema,
} from "../src/paired-devices/relay.js";

interface P2PSignalVector {
  sourceDeviceId: string;
  targetDeviceId: string;
  productId: string;
  role: "host" | "main";
  publicKey: string;
  negotiationId: string;
  sequence: number;
  issuedAt: number;
  expiresAt: number;
  kind: "init" | "accept" | "data" | "cancel";
  payload: string;
  signature: string;
  signingPayload: string;
}

const vector = JSON.parse(
  readFileSync(new URL("./fixtures/paired-device-p2p-signal.json", import.meta.url), "utf8"),
) as P2PSignalVector;

describe("release-upload relay contract", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/paired-device-release-upload.json", import.meta.url), "utf8"),
  );

  it("keeps capability and signal signing bytes stable across runtimes", () => {
    const key = createPublicKey({
      key: Buffer.from(fixture.publicKey, "base64"),
      format: "der",
      type: "spki",
    });
    for (const [vector, signingPayload] of [
      [fixture.capability, releaseUploadCapabilitySigningPayload],
      [fixture.signal, releaseUploadSignalSigningPayload],
    ] as const) {
      expect(relayClientMessageSchema.safeParse(vector.message).success).toBe(true);
      expect(relayServerMessageSchema.safeParse(vector.message).success).toBe(true);
      const payload = signingPayload(vector.message);
      expect(payload).toBe(vector.signingPayload);
      expect(
        verify(null, Buffer.from(payload), key, Buffer.from(vector.message.signature, "base64")),
      ).toBe(true);
    }
  });

  it("requires the release purpose and a closed reason on rejects", () => {
    const capability = fixture.capability.message;
    const signal = fixture.signal.message;
    expect(relayClientMessageSchema.safeParse({ ...signal, purpose: "ordinary" }).success).toBe(
      false,
    );
    expect(relayServerMessageSchema.safeParse({ ...signal, transcriptVersion: 1 }).success).toBe(
      false,
    );
    expect(relayClientMessageSchema.safeParse({ ...capability, kind: "reject" }).success).toBe(
      false,
    );
    expect(
      relayClientMessageSchema.safeParse({ ...capability, kind: "reject", reason: "unsupported" })
        .success,
    ).toBe(true);
    expect(
      relayClientMessageSchema.safeParse({ ...capability, kind: "reject", reason: "unknown" })
        .success,
    ).toBe(false);
  });
});

describe("paired-device P2P relay contract", () => {
  it("signing payload is byte-stable and verifies against the paired Ed25519 key", () => {
    const signingPayload = p2pSignalSigningPayload(vector.sourceDeviceId, vector.targetDeviceId, {
      negotiationId: vector.negotiationId,
      sequence: vector.sequence,
      issuedAt: vector.issuedAt,
      expiresAt: vector.expiresAt,
      kind: vector.kind,
      payload: vector.payload,
      productId: vector.productId,
      role: vector.role,
    });
    expect(signingPayload).toBe(vector.signingPayload);
    const key = createPublicKey({
      key: Buffer.from(vector.publicKey, "base64"),
      format: "der",
      type: "spki",
    });
    expect(
      verify(null, Buffer.from(signingPayload), key, Buffer.from(vector.signature, "base64")),
    ).toBe(true);
  });

  it("parses target capability and a signed opaque signal; server adds authenticated source ID", () => {
    expect(
      relayClientMessageSchema.safeParse({
        type: "p2p-capability",
        version: 1,
        signature: vector.signature,
      }).success,
    ).toBe(true);
    const message = {
      type: "p2p-signal",
      targetDeviceId: vector.targetDeviceId,
      negotiationId: vector.negotiationId,
      sequence: vector.sequence,
      issuedAt: vector.issuedAt,
      expiresAt: vector.expiresAt,
      kind: vector.kind,
      payload: vector.payload,
      signature: vector.signature,
    };
    expect(relayClientMessageSchema.safeParse(message).success).toBe(true);
    expect(
      relayServerMessageSchema.safeParse({
        ...message,
        sourceDeviceId: vector.sourceDeviceId,
      }).success,
    ).toBe(true);
  });

  it("rejects malformed IDs, sequence, signature and unknown fields", () => {
    const message = {
      type: "p2p-signal",
      targetDeviceId: vector.targetDeviceId,
      negotiationId: vector.negotiationId,
      sequence: vector.sequence,
      issuedAt: vector.issuedAt,
      expiresAt: vector.expiresAt,
      kind: vector.kind,
      payload: vector.payload,
      signature: vector.signature,
    };
    expect(relayClientMessageSchema.safeParse({ ...message, sequence: -1 }).success).toBe(false);
    expect(relayClientMessageSchema.safeParse({ ...message, signature: "!" }).success).toBe(false);
    expect(
      relayClientMessageSchema.safeParse({ ...message, untypedCandidate: "host:port" }).success,
    ).toBe(false);
  });
});
