import { randomBytes, randomUUID } from "node:crypto";
import {
  PAIRED_DEVICE_RELAY_PRODUCT_ID,
  releaseUploadCapabilitySchema,
  releaseUploadCapabilitySigningPayload,
  releaseUploadSignalSigningPayload,
  resolvePairedDeviceRecordProductId,
  type PairedDeviceId,
  type PairedDeviceRecord,
  type RelayServerMessage,
  type ReleaseUploadCapability,
  type ReleaseUploadSignal,
} from "@zcode/shared/paired-devices";
import {
  createPairedDeviceP2pService,
  PairedDeviceP2pError,
  type PairedDeviceP2pByteStream,
  type PairedDeviceP2pConnection,
  type PairedDeviceP2pReleaseAdapter,
  type PairedDeviceP2pServiceDependencies,
} from "../p2p/index.js";
import type { RelayClient, ReleaseUploadCapabilityFields } from "../relayClient.js";

const CAPABILITY_TTL_MS = 15_000;
const CAPABILITY_WAIT_MS = 5_000;
const MAX_CAPABILITY_TTL_MS = 30_000;
const CLOCK_SKEW_MS = 5_000;
const MAX_REPLAY_ENTRIES = 1024;
const relayProductId = PAIRED_DEVICE_RELAY_PRODUCT_ID;

type CapabilityFields = Pick<
  ReleaseUploadCapability,
  "requestId" | "nonce" | "issuedAt" | "expiresAt"
>;
type RejectReason = NonNullable<ReleaseUploadCapability["reason"]>;
type RelayError = Extract<RelayServerMessage, { type: "error" }>["error"];
type P2pDependencies = Pick<
  PairedDeviceP2pServiceDependencies,
  | "role"
  | "pairedDeviceProductId"
  | "getLocalDeviceId"
  | "getStunUrls"
  | "verifyPeerSignature"
>;

export interface ReleaseUploadNegotiatorDependencies extends P2pDependencies {
  relay: Pick<RelayClient, "online" | "sendReleaseUploadCapability" | "sendReleaseUploadSignal">;
  /** Read the current local pairing record, including its product and controller marker. */
  resolvePeer(deviceId: PairedDeviceId): Promise<PairedDeviceRecord | undefined>;
  authorizeIncoming?(peer: PairedDeviceRecord): "allow" | "unsupported" | "policy-denied";
  resolveSourceIPv4: PairedDeviceP2pReleaseAdapter["resolveSourceIPv4"];
  createStream: PairedDeviceP2pReleaseAdapter["createStream"];
  onIncomingStream(
    stream: PairedDeviceP2pByteStream,
    sourceDeviceId: PairedDeviceId,
    markAuthenticated: () => void,
    negotiationId: string,
  ): void;
}

export interface ReleaseUploadConnection extends PairedDeviceP2pConnection {
  /** 本次 P2P association 的协商 ID，双端遥测使用同一值关联。 */
  negotiationId: string;
}

export interface ReleaseUploadNegotiator {
  /** One Host attempt. Abort closes the association even after the stream is handed off. */
  connect(peerDeviceId: PairedDeviceId, signal?: AbortSignal): Promise<ReleaseUploadConnection>;
  handleCapability(message: ReleaseUploadCapability): void;
  handleSignal(message: ReleaseUploadSignal): void;
  handleError(error: RelayError): void;
  revokePeer(peerDeviceId: PairedDeviceId): void;
  /** Invalidate negotiations when the owning relay connection changes generation. */
  resetRelay(): void;
  dispose(): void;
}

interface Attempt {
  peerDeviceId: PairedDeviceId;
  capability: CapabilityFields;
  phase: "checking" | "waiting" | "accepted" | "established";
  publicKey?: string;
  localDeviceId?: PairedDeviceId;
  negotiationId?: string;
  timer?: ReturnType<typeof setTimeout>;
  result?: PromiseWithResolvers<ReleaseUploadConnection>;
  controller: AbortController;
  removeAbortListener?: () => void;
}

function failure(reason: string, terminal = true): PairedDeviceP2pError {
  return new PairedDeviceP2pError(`paired-device.release-upload.${reason}`, terminal);
}

function sendFailure(error: unknown): PairedDeviceP2pError {
  if (error instanceof PairedDeviceP2pError) return error;
  switch (error instanceof Error ? error.message : undefined) {
    case "paired-device.relay.offline":
    case "paired-device.relay.disconnected":
    case "paired-device.relay.timeout":
    case "paired-device.relay.stopped":
      return failure("relayUnavailable", false);
    default:
      return failure("sendFailed");
  }
}

function validCapabilityWindow({ issuedAt, expiresAt }: CapabilityFields): boolean {
  const now = Date.now();
  return (
    issuedAt <= now + CLOCK_SKEW_MS &&
    expiresAt > now &&
    expiresAt > issuedAt &&
    expiresAt - issuedAt <= MAX_CAPABILITY_TTL_MS
  );
}

export function createReleaseUploadNegotiator(
  dependencies: ReleaseUploadNegotiatorDependencies,
): ReleaseUploadNegotiator {
  const { role, pairedDeviceProductId: applicationProductId, relay } = dependencies;
  const remoteRole = role === "host" ? "main" : "host";
  const owners = new Map<PairedDeviceId, Attempt>();
  const seenRequests = new Map<string, number>();
  let disposed = false;

  function checkPeer(
    peerDeviceId: PairedDeviceId,
    peer: PairedDeviceRecord | undefined,
  ): RejectReason | undefined {
    if (!peer || peer.deviceId !== peerDeviceId) return "not-paired";
    if (peer.clientRole === "controller" || !["darwin", "win32", "linux"].includes(peer.platform))
      return "controller";
    if (
      resolvePairedDeviceRecordProductId(peer.productId, applicationProductId) !==
      applicationProductId
    )
      return "product-mismatch";
  }

  function current(attempt: Attempt): boolean {
    return owners.get(attempt.peerDeviceId) === attempt;
  }

  function finish(attempt: Attempt, error: PairedDeviceP2pError): void {
    if (!current(attempt)) return;
    owners.delete(attempt.peerDeviceId);
    clearTimeout(attempt.timer);
    attempt.removeAbortListener?.();
    attempt.result?.reject(error);
    attempt.controller.abort();
    p2p.closePeer(attempt.peerDeviceId);
  }

  function watchStream(attempt: Attempt, stream: PairedDeviceP2pConnection["stream"]): boolean {
    if (!current(attempt) || stream.destroyed) return false;
    clearTimeout(attempt.timer);
    attempt.phase = "established";
    stream.once("close", () => finish(attempt, failure("closed", false)));
    return true;
  }

  function validSignal(attempt: Attempt, message: ReleaseUploadSignal, publicKey: string): boolean {
    return (
      publicKey === attempt.publicKey &&
      message.sourceDeviceId === attempt.peerDeviceId &&
      message.targetDeviceId === attempt.localDeviceId &&
      message.role === remoteRole &&
      message.relayProductId === relayProductId &&
      message.applicationProductId === applicationProductId &&
      message.nonce === attempt.capability.nonce &&
      Date.now() < attempt.capability.expiresAt &&
      dependencies.verifyPeerSignature(
        publicKey,
        releaseUploadSignalSigningPayload(message),
        message.signature,
      )
    );
  }

  const p2p = createPairedDeviceP2pService({
    ...dependencies,
    relayProductId,
    async resolvePeer(peerDeviceId) {
      const attempt = owners.get(peerDeviceId);
      if (!attempt) return;
      const peer = await dependencies.resolvePeer(peerDeviceId);
      if (
        !current(attempt) ||
        !peer ||
        checkPeer(peerDeviceId, peer) ||
        peer.publicKey !== attempt.publicKey
      )
        return;
      return { publicKey: peer.publicKey, productId: applicationProductId };
    },
    release: {
      authorizeInit(message) {
        const attempt = owners.get(message.sourceDeviceId);
        if (
          !attempt ||
          attempt.phase !== "accepted" ||
          attempt.negotiationId ||
          !attempt.publicKey ||
          message.sequence !== 0 ||
          !validSignal(attempt, message, attempt.publicKey)
        )
          return false;
        attempt.negotiationId = message.negotiationId;
        return true;
      },
      verifySignal(message, peer) {
        const attempt = owners.get(message.sourceDeviceId);
        return (
          !!attempt &&
          attempt.negotiationId === message.negotiationId &&
          validSignal(attempt, message, peer.publicKey)
        );
      },
      resolveSourceIPv4: dependencies.resolveSourceIPv4,
      createStream: dependencies.createStream,
    },
    async sendSignal(peerDeviceId, fields) {
      const attempt = owners.get(peerDeviceId);
      if (!attempt?.localDeviceId || attempt.phase !== "accepted")
        throw failure("staleNegotiation");
      if (role === "host" && fields.kind === "init" && !attempt.negotiationId)
        attempt.negotiationId = fields.negotiationId;
      // A late write from the previous association must leave the current owner alone.
      if (attempt.negotiationId !== fields.negotiationId) throw failure("negotiationMismatch");
      try {
        if (Date.now() >= attempt.capability.expiresAt) throw failure("expired");
        if (!relay.online) throw failure("relayUnavailable", false);
        await relay.sendReleaseUploadSignal(peerDeviceId, {
          ...fields,
          sourceDeviceId: attempt.localDeviceId,
          role,
          applicationProductId,
          nonce: attempt.capability.nonce,
        });
      } catch (error) {
        const classified = sendFailure(error);
        finish(attempt, classified);
        throw classified;
      }
    },
    onIncomingStream(stream, peerDeviceId, markAuthenticated) {
      const attempt = owners.get(peerDeviceId);
      if (!attempt?.negotiationId || !watchStream(attempt, stream)) {
        stream.destroy();
        return;
      }
      dependencies.onIncomingStream(stream, peerDeviceId, markAuthenticated, attempt.negotiationId);
    },
  });

  async function sendCapability(
    peerDeviceId: PairedDeviceId,
    fields: ReleaseUploadCapabilityFields,
  ) {
    const parsed = releaseUploadCapabilitySchema.safeParse({
      ...fields,
      type: "release-upload-capability",
      purpose: "release-upload",
      version: 1,
      relayProductId,
      targetDeviceId: peerDeviceId,
      signature: "AA==",
    });
    if (!parsed.success || !validCapabilityWindow(fields)) throw failure("invalidCapability");
    // Keep this probe on the live connection instead of queuing it through a reconnect.
    if (!relay.online) throw failure("relayUnavailable", false);
    try {
      await relay.sendReleaseUploadCapability(peerDeviceId, fields);
    } catch (error) {
      throw sendFailure(error);
    }
  }

  function admitRequest(message: ReleaseUploadCapability): RejectReason | undefined {
    const now = Date.now();
    for (const [key, expiresAt] of seenRequests) {
      if (expiresAt <= now) seenRequests.delete(key);
    }
    const requestKey = `${message.sourceDeviceId}:${message.requestId}`;
    const nonceKey = `${message.sourceDeviceId}:${message.nonce}`;
    if (seenRequests.has(requestKey) || seenRequests.has(nonceKey)) return "replay";
    if (seenRequests.size >= MAX_REPLAY_ENTRIES) return "policy-denied";
    seenRequests.set(requestKey, message.expiresAt);
    seenRequests.set(nonceKey, message.expiresAt);
  }

  async function receiveRequest(message: ReleaseUploadCapability) {
    if (!validCapabilityWindow(message)) return;
    const peerDeviceId = message.sourceDeviceId;
    const existing = owners.get(peerDeviceId);
    if (existing?.capability.requestId === message.requestId) return;
    const attempt: Attempt = {
      peerDeviceId,
      capability: message,
      phase: "checking",
      controller: new AbortController(),
    };
    if (!existing) {
      owners.set(peerDeviceId, attempt);
      attempt.timer = setTimeout(
        () => finish(attempt, failure("expired")),
        message.expiresAt - Date.now(),
      );
    }
    try {
      const localDeviceId = await dependencies.getLocalDeviceId();
      const peer = await dependencies.resolvePeer(peerDeviceId);
      if (
        !current(existing ?? attempt) ||
        message.targetDeviceId !== localDeviceId ||
        !validCapabilityWindow(message)
      )
        return;
      let reason: RejectReason | undefined;
      if (!peer) reason = "not-paired";
      else if (
        !dependencies.verifyPeerSignature(
          peer.publicKey,
          releaseUploadCapabilitySigningPayload(message),
          message.signature,
        )
      )
        reason = "signature-invalid";
      else if (message.role !== remoteRole) reason = "role-mismatch";
      else if (
        peerDeviceId === localDeviceId ||
        message.relayProductId !== relayProductId ||
        message.applicationProductId !== applicationProductId
      )
        reason = "product-mismatch";
      else
        reason =
          checkPeer(peerDeviceId, peer) ?? (existing ? "policy-denied" : admitRequest(message));
      if (!reason && peer) {
        try {
          const permission = dependencies.authorizeIncoming?.(peer) ?? "unsupported";
          if (permission !== "allow") reason = permission;
        } catch {
          reason = "policy-denied";
        }
      }
      if (!reason && peer) {
        attempt.localDeviceId = localDeviceId;
        attempt.publicKey = peer.publicKey;
        attempt.phase = "accepted";
      }
      await sendCapability(peerDeviceId, {
        requestId: message.requestId,
        nonce: message.nonce,
        expiresAt: message.expiresAt,
        issuedAt: Date.now(),
        sourceDeviceId: localDeviceId,
        role,
        applicationProductId: message.applicationProductId,
        kind: reason ? "reject" : "ack",
        ...(reason ? { reason } : {}),
      });
    } catch {
      finish(attempt, failure("responseFailed"));
    } finally {
      if (attempt.phase === "checking") finish(attempt, failure("requestRejected"));
    }
  }

  async function receiveResponse(attempt: Attempt, message: ReleaseUploadCapability) {
    attempt.phase = "checking";
    try {
      const peer = await dependencies.resolvePeer(attempt.peerDeviceId);
      if (!current(attempt)) return;
      const reason = checkPeer(attempt.peerDeviceId, peer);
      if (reason) throw failure(reason);
      if (!peer || peer.publicKey !== attempt.publicKey) throw failure("key-mismatch");
      if (
        !validCapabilityWindow(message) ||
        message.sourceDeviceId !== attempt.peerDeviceId ||
        message.targetDeviceId !== attempt.localDeviceId ||
        message.role !== remoteRole ||
        message.relayProductId !== relayProductId ||
        message.applicationProductId !== applicationProductId ||
        message.nonce !== attempt.capability.nonce ||
        message.expiresAt !== attempt.capability.expiresAt
      )
        throw failure("capabilityMismatch");
      if (
        !dependencies.verifyPeerSignature(
          peer.publicKey,
          releaseUploadCapabilitySigningPayload(message),
          message.signature,
        )
      )
        throw failure("signature-invalid");
      if (message.kind === "reject")
        throw failure(message.reason ?? "invalidCapability", message.reason !== "unsupported");
      clearTimeout(attempt.timer);
      attempt.phase = "accepted";
      attempt.timer = setTimeout(
        () => finish(attempt, failure("expired")),
        message.expiresAt - Date.now(),
      );
      const connection = await p2p.connect(
        attempt.peerDeviceId,
        peer.publicKey,
        attempt.controller.signal,
      );
      if (!watchStream(attempt, connection.stream)) {
        connection.stream.destroy();
        if (current(attempt)) throw failure("closed", false);
        return;
      }
      if (!attempt.negotiationId) throw failure("negotiationMismatch");
      attempt.result?.resolve({ ...connection, negotiationId: attempt.negotiationId });
    } catch (error) {
      finish(attempt, error instanceof PairedDeviceP2pError ? error : failure("negotiationFailed"));
    }
  }

  async function startRequest(attempt: Attempt) {
    try {
      const { peerDeviceId, capability } = attempt;
      const localDeviceId = await dependencies.getLocalDeviceId();
      const peer = await dependencies.resolvePeer(peerDeviceId);
      if (!current(attempt)) return;
      const reason = checkPeer(peerDeviceId, peer);
      if (reason) throw failure(reason);
      if (!peer || peerDeviceId === localDeviceId) throw failure("invalidTarget");
      attempt.publicKey = peer.publicKey;
      attempt.localDeviceId = localDeviceId;
      attempt.phase = "waiting";
      await sendCapability(peerDeviceId, {
        ...capability,
        sourceDeviceId: localDeviceId,
        role,
        applicationProductId,
        kind: "request",
      });
    } catch (error) {
      finish(attempt, error instanceof PairedDeviceP2pError ? error : failure("requestFailed"));
    }
  }

  return {
    async connect(peerDeviceId, signal) {
      if (signal?.aborted) throw failure("cancelled");
      if (disposed || role !== "host") throw failure("unavailable");
      if (owners.has(peerDeviceId)) throw failure("peerBusy");
      const issuedAt = Date.now();
      const result = Promise.withResolvers<ReleaseUploadConnection>();
      const attempt: Attempt = {
        peerDeviceId,
        result,
        phase: "checking",
        controller: new AbortController(),
        capability: {
          requestId: randomUUID(),
          nonce: randomBytes(32).toString("base64"),
          issuedAt,
          expiresAt: issuedAt + CAPABILITY_TTL_MS,
        },
      };
      owners.set(peerDeviceId, attempt);
      attempt.timer = setTimeout(
        () =>
          finish(
            attempt,
            attempt.phase === "waiting"
              ? failure("capabilityTimeout", false)
              : failure("capabilityCheckTimeout"),
          ),
        CAPABILITY_WAIT_MS,
      );
      if (signal) {
        const abort = () => finish(attempt, failure("cancelled"));
        signal.addEventListener("abort", abort, { once: true });
        attempt.removeAbortListener = () => signal.removeEventListener("abort", abort);
      }
      void startRequest(attempt);
      return result.promise;
    },
    handleCapability(message) {
      if (disposed) return;
      if (role === "main" && message.kind === "request") {
        void receiveRequest(message);
        return;
      }
      if (role !== "host" || message.kind === "request") return;
      const attempt = [...owners.values()].find(
        (owner) => owner.capability.requestId === message.requestId,
      );
      if (attempt?.phase === "waiting") void receiveResponse(attempt, message);
    },
    handleSignal(message) {
      const attempt = owners.get(message.sourceDeviceId);
      if (attempt?.negotiationId === message.negotiationId) {
        p2p.handleSignal(message);
        return;
      }
      for (const owner of owners.values()) {
        if (owner.negotiationId === message.negotiationId) {
          finish(owner, failure("signalSourceMismatch"));
          return;
        }
      }
      if (
        role === "main" &&
        attempt?.phase === "accepted" &&
        !attempt.negotiationId &&
        message.kind === "init"
      )
        p2p.handleSignal(message);
    },
    handleError(error) {
      if (!error.requestId) {
        // 中继可在关闭整个连接前发送未关联请求的 AUTH_FAILED，必须先于断线回退处理。
        if (error.code === "AUTH_FAILED") {
          for (const attempt of owners.values()) finish(attempt, failure("relay.AUTH_FAILED"));
        }
        return;
      }
      const attempt = [...owners.values()].find(
        (owner) =>
          owner.capability.requestId === error.requestId || owner.negotiationId === error.requestId,
      );
      if (!attempt) return;
      const legacyProbe =
        role === "host" &&
        attempt.phase === "waiting" &&
        error.requestId === attempt.capability.requestId &&
        error.code === "PROTOCOL" &&
        error.message === "unknown message type";
      const terminal = !legacyProbe && error.code !== "TARGET_OFFLINE";
      finish(attempt, failure(legacyProbe ? "unsupported" : `relay.${error.code}`, terminal));
    },
    revokePeer(peerDeviceId) {
      const attempt = owners.get(peerDeviceId);
      if (attempt) finish(attempt, failure("revoked"));
    },
    resetRelay() {
      for (const attempt of owners.values())
        finish(attempt, failure("relayDisconnected", attempt.phase === "checking"));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const attempt of owners.values()) finish(attempt, failure("disposed"));
      seenRequests.clear();
      p2p.dispose();
    },
  };
}
