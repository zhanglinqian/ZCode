import { randomUUID } from "node:crypto";
import {
  isPairedDeviceProductCompatible,
  pairedDeviceP2PAcceptSchema,
  pairedDeviceP2PInitSchema,
  p2pSignalSigningPayload,
  type PairedDeviceId,
  type PairedDeviceP2PSignalKind,
  type ReleaseUploadSignal,
} from "@zcode/shared/paired-devices";
import { pairedDeviceP2p } from "./p2p.js";
import type { PairedDeviceP2pByteStream } from "./contract.js";
import type {
  PairedDeviceP2pConnection,
  PairedDeviceP2pPeerRecord,
  PairedDeviceP2pOutboundSignalFields,
  PairedDeviceP2pService,
  PairedDeviceP2pServiceDependencies,
  PairedDeviceP2pSignalMessage,
} from "./serviceContract.js";
import type { RTCDataChannel, RTCPeerConnection } from "werift";

const NEGOTIATION_TIMEOUT_MS = 5_000;
const SIGNAL_TTL_MS = 10_000;
const MAX_SDP_BYTES = 64 * 1024;
// 真实多网卡会同时产生 LAN、VPN、虚拟交换机与 srflx candidates；8 项会把合法 SDP 整体拒掉。
// 保留所有 ICE 输出至 128 项，仍受 SDP 字节上限和固定协商 deadline 约束。
const MAX_CANDIDATES_PER_DESCRIPTION = 128;

type NegotiationMessage = PairedDeviceP2pSignalMessage | ReleaseUploadSignal;

export class PairedDeviceP2pError extends Error {
  constructor(message: string, readonly terminal: boolean) {
    super(message);
    this.name = "PairedDeviceP2pError";
  }
}

interface Negotiation {
  id: string;
  localDeviceId: PairedDeviceId;
  peerDeviceId: PairedDeviceId;
  peerPublicKey: string;
  signalQueue: Promise<void>;
  localEphemeral?: ReturnType<typeof pairedDeviceP2p.createEphemeralKeyPair>;
  initiatorNonce?: string;
  responderNonce?: string;
  cipher?: ReturnType<typeof pairedDeviceP2p.deriveSignalCipher>;
  pc?: RTCPeerConnection;
  channel?: RTCDataChannel;
  channelSubscription?: { unSubscribe: () => void };
  iceSubscription?: { unSubscribe: () => void };
  incoming: NegotiationMessage[];
  waiters: Array<{ resolve(message: NegotiationMessage): void; reject(error: Error): void }>;
  result: Promise<PairedDeviceP2pConnection>;
  resolveResult(connection: PairedDeviceP2pConnection): void;
  rejectResult(error: Error): void;
  resultSettled: boolean;
  established: boolean;
  authenticated: boolean;
  closed: boolean;
  timer: ReturnType<typeof setTimeout>;
  abortSignal?: AbortSignal;
  abortHandler?: () => void;
  resolveChannel?: (channel: RTCDataChannel) => void;
  rejectChannel?: (error: Error) => void;
  stream?: PairedDeviceP2pByteStream;
}

function terminalError(message: string): PairedDeviceP2pError {
  return new PairedDeviceP2pError(message, true);
}

function connectivityError(message: string): PairedDeviceP2pError {
  return new PairedDeviceP2pError(message, false);
}

function signalPayload(message: NegotiationMessage): PairedDeviceP2pOutboundSignalFields {
  return {
    negotiationId: message.negotiationId,
    sequence: message.sequence,
    issuedAt: message.issuedAt,
    expiresAt: message.expiresAt,
    kind: message.kind,
    payload: message.payload,
  };
}

export function validateP2PDescription(value: unknown, expectedType: "offer" | "answer"): { type: "offer" | "answer"; sdp: string } {
  if (typeof value !== "object" || value === null) throw terminalError("paired-device.p2p.sdpMalformed");
  const description = value as { type?: unknown; sdp?: unknown };
  if (description.type !== expectedType || typeof description.sdp !== "string")
    throw terminalError("paired-device.p2p.sdpMalformed");
  if (Buffer.byteLength(description.sdp, "utf8") > MAX_SDP_BYTES)
    throw connectivityError("paired-device.p2p.sdpTooLarge");
  const candidateCount = description.sdp.match(/^a=candidate:/gm)?.length ?? 0;
  if (candidateCount > MAX_CANDIDATES_PER_DESCRIPTION)
    throw connectivityError("paired-device.p2p.candidateLimitExceeded");
  return { type: expectedType, sdp: description.sdp };
}

function parseEncryptedDescription(
  state: Negotiation,
  message: NegotiationMessage,
  expectedType: "offer" | "answer",
): { type: "offer" | "answer"; sdp: string } {
  if (!state.cipher || message.kind !== "data") throw terminalError("paired-device.p2p.signalOrderInvalid");
  let value: unknown;
  try {
    value = JSON.parse(state.cipher.open("data", message.sequence, message.payload).toString("utf8"));
  } catch {
    throw terminalError("paired-device.p2p.signalAuthenticationFailed");
  }
  return validateP2PDescription(value, expectedType);
}

export function createPairedDeviceP2pService(
  dependencies: PairedDeviceP2pServiceDependencies,
): PairedDeviceP2pService {
  const negotiations = new Map<string, Negotiation>();
  const peerOwners = new Map<PairedDeviceId, string>();
  const startingPeers = new Map<string, PairedDeviceId>();
  let disposed = false;

  function removeState(state: Negotiation): void {
    if (negotiations.get(state.id) === state) negotiations.delete(state.id);
    if (peerOwners.get(state.peerDeviceId) === state.id) peerOwners.delete(state.peerDeviceId);
  }

  function closeState(state: Negotiation, error?: Error): void {
    if (state.closed) return;
    state.closed = true;
    clearTimeout(state.timer);
    state.abortSignal?.removeEventListener("abort", state.abortHandler!);
    state.channelSubscription?.unSubscribe();
    state.iceSubscription?.unSubscribe();
    state.rejectChannel?.(error ?? connectivityError("paired-device.p2p.closed"));
    for (const waiter of state.waiters.splice(0))
      waiter.reject(error ?? connectivityError("paired-device.p2p.closed"));
    removeState(state);
    if (state.stream && !state.stream.destroyed) state.stream.destroy();
    try {
      state.pc?.close();
    } catch {
      // PeerConnection teardown is idempotent at this boundary.
    }
    if (error && !state.resultSettled) {
      state.resultSettled = true;
      state.rejectResult(error);
    }
  }

  function markAuthenticated(state: Negotiation): void {
    if (state.closed || state.authenticated) return;
    state.authenticated = true;
    clearTimeout(state.timer);
    if (!dependencies.release) state.abortSignal?.removeEventListener("abort", state.abortHandler!);
  }

  function createState(
    id: string,
    localDeviceId: PairedDeviceId,
    peerDeviceId: PairedDeviceId,
    peerPublicKey: string,
    signal?: AbortSignal,
  ): Negotiation {
    if (disposed) throw connectivityError("paired-device.p2p.disposed");
    if (peerOwners.has(peerDeviceId)) throw connectivityError("paired-device.p2p.peerBusy");
    let resolveResult!: (connection: PairedDeviceP2pConnection) => void;
    let rejectResult!: (error: Error) => void;
    const result = new Promise<PairedDeviceP2pConnection>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    // 响应方（main）从不消费 result：入站流经 onIncomingStream 交给 acceptor，超时/ICE 失败时
    // closeState 会 reject 一个无人 await 的 Promise → main 进程 unhandledRejection。
    // 这里挂一个只做兜底的 catch，不改变发起方 await/拒绝语义（result 本身原样返回）。
    result.catch(() => {});
    const state: Negotiation = {
      id,
      localDeviceId,
      peerDeviceId,
      peerPublicKey,
      signalQueue: Promise.resolve(),
      incoming: [],
      waiters: [],
      result,
      resolveResult,
      rejectResult,
      resultSettled: false,
      established: false,
      authenticated: false,
      closed: false,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
      ...(signal ? { abortSignal: signal } : {}),
    } satisfies Negotiation;
    negotiations.set(id, state);
    peerOwners.set(peerDeviceId, id);
    state.timer = setTimeout(
      () => closeState(state, connectivityError("paired-device.p2p.timeout")),
      NEGOTIATION_TIMEOUT_MS,
    );
    state.timer.unref?.();
    if (signal) {
      state.abortHandler = () => closeState(state, connectivityError("paired-device.p2p.aborted"));
      if (signal.aborted) state.abortHandler();
      else signal.addEventListener("abort", state.abortHandler, { once: true });
    }
    return state;
  }

  function nextMessage(state: Negotiation): Promise<NegotiationMessage> {
    if (state.closed) return Promise.reject(connectivityError("paired-device.p2p.closed"));
    const message = state.incoming.shift();
    if (message) return Promise.resolve(message);
    return new Promise((resolve, reject) => state.waiters.push({ resolve, reject }));
  }

  function queueMessage(state: Negotiation, message: NegotiationMessage): void {
    if (state.closed || state.established) return;
    const waiter = state.waiters.shift();
    if (waiter) waiter.resolve(message);
    else if (state.incoming.length < 16) state.incoming.push(message);
    else closeState(state, terminalError("paired-device.p2p.signalQueueOverflow"));
  }

  async function verifySignal(
    state: Negotiation,
    message: NegotiationMessage,
  ): Promise<PairedDeviceP2pPeerRecord> {
    const localDeviceId = await dependencies.getLocalDeviceId();
    const peer = await dependencies.resolvePeer(state.peerDeviceId);
    const expectedRole: "main" | "host" = dependencies.role === "host" ? "main" : "host";
    const now = Date.now();
    if (!peer || peer.publicKey !== state.peerPublicKey ||
        !isPairedDeviceProductCompatible(dependencies.pairedDeviceProductId, peer.productId)) {
      throw terminalError("paired-device.p2p.pairingChanged");
    }
    if (message.sourceDeviceId !== state.peerDeviceId || message.targetDeviceId !== localDeviceId ||
        message.expiresAt < now || message.issuedAt > now + 5_000 ||
        message.expiresAt < message.issuedAt || message.expiresAt - message.issuedAt > SIGNAL_TTL_MS) {
      throw terminalError("paired-device.p2p.signalIdentityInvalid");
    }
    if (message.type === "release-upload-signal") {
      if (!dependencies.release?.verifySignal(message, peer))
        throw terminalError("paired-device.p2p.signalSignatureInvalid");
      return peer;
    }
    const fields = { ...signalPayload(message), productId: dependencies.relayProductId, role: expectedRole };
    const signed = p2pSignalSigningPayload(message.sourceDeviceId, message.targetDeviceId, fields);
    if (!dependencies.verifyPeerSignature(peer.publicKey, signed, message.signature))
      throw terminalError("paired-device.p2p.signalSignatureInvalid");
    return peer;
  }

  async function sendSignal(
    state: Negotiation,
    kind: PairedDeviceP2PSignalKind,
    sequence: number,
    payload: string,
  ): Promise<void> {
    const issuedAt = Date.now();
    try {
      await dependencies.sendSignal(state.peerDeviceId, {
        negotiationId: state.id,
        sequence,
        issuedAt,
        expiresAt: issuedAt + SIGNAL_TTL_MS,
        kind,
        payload,
      });
    } catch {
      throw connectivityError("paired-device.p2p.signalUnavailable");
    }
  }

  function installPeerConnection(state: Negotiation, pc: RTCPeerConnection): void {
    state.pc = pc;
    state.iceSubscription = pc.iceConnectionStateChange.subscribe((iceState) => {
      if ((!state.established || dependencies.release) && iceState === "failed")
        closeState(state, connectivityError("paired-device.p2p.iceFailed"));
    });
    pc.onDataChannel.subscribe((channel) => installDataChannel(state, channel));
  }

  function installDataChannel(state: Negotiation, channel: RTCDataChannel): void {
    if (state.closed) {
      channel.close();
      return;
    }
    if (state.channel) {
      closeState(state, terminalError("paired-device.p2p.unexpectedDataChannel"));
      return;
    }
    if (dependencies.release && channel.label !== "release-upload") {
      closeState(state, terminalError("paired-device.p2p.unexpectedDataChannel"));
      return;
    }
    if (!channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null) {
      closeState(state, terminalError("paired-device.p2p.unreliableDataChannel"));
      return;
    }
    state.channel = channel;
    state.channelSubscription = channel.stateChange.subscribe((channelState) => {
      if (channelState === "open") state.resolveChannel?.(channel);
      if (channelState === "closed" && !state.established)
        closeState(state, connectivityError("paired-device.p2p.dataChannelClosed"));
    });
    if (channel.readyState === "open") state.resolveChannel?.(channel);
  }

  function waitForDataChannel(state: Negotiation): Promise<RTCDataChannel> {
    if (state.channel?.readyState === "open") return Promise.resolve(state.channel);
    return new Promise((resolve, reject) => {
      state.resolveChannel = resolve;
      state.rejectChannel = reject;
    });
  }

  function deriveCipher(
    state: Negotiation,
    role: "host" | "main",
    ephemeral: ReturnType<typeof pairedDeviceP2p.createEphemeralKeyPair>,
    peerPublicKey: string,
    initiatorNonce: string,
    responderNonce: string,
  ): void {
    state.cipher = pairedDeviceP2p.deriveSignalCipher({
      negotiationId: state.id,
      localDeviceId: state.localDeviceId,
      peerDeviceId: state.peerDeviceId,
      productId: dependencies.relayProductId,
      role,
      ephemeralPrivateKey: ephemeral.privateKey,
      peerEphemeralPublicKey: peerPublicKey,
      initiatorNonce,
      responderNonce,
    });
  }

  function openStream(state: Negotiation, channel: RTCDataChannel): PairedDeviceP2pByteStream {
    const onClose = () => closeState(state);
    return dependencies.release
      ? dependencies.release.createStream(channel, state.pc!, onClose)
      : pairedDeviceP2p.createByteStream(channel, onClose);
  }

  async function runInitiator(state: Negotiation): Promise<void> {
    state.localEphemeral = pairedDeviceP2p.createEphemeralKeyPair();
    state.initiatorNonce = state.localEphemeral.nonce;
    const init = {
      version: 1 as const,
      nonce: state.localEphemeral.nonce,
      ephemeralPublicKey: state.localEphemeral.publicKey,
    };
    await sendSignal(state, "init", 0, Buffer.from(JSON.stringify(init)).toString("base64"));
    const acceptSignal = await nextMessage(state);
    await verifySignal(state, acceptSignal);
    if (acceptSignal.kind !== "accept" || acceptSignal.sequence !== 0)
      throw terminalError("paired-device.p2p.expectedAccept");
    let acceptValue: unknown;
    try {
      acceptValue = JSON.parse(Buffer.from(acceptSignal.payload, "base64").toString("utf8"));
    } catch {
      throw terminalError("paired-device.p2p.acceptMalformed");
    }
    const accept = pairedDeviceP2PAcceptSchema.safeParse(acceptValue);
    if (!accept.success || accept.data.initiatorNonce !== state.initiatorNonce ||
        accept.data.initiatorEphemeralPublicKey !== state.localEphemeral.publicKey) {
      throw terminalError("paired-device.p2p.acceptTranscriptMismatch");
    }
    state.responderNonce = accept.data.responderNonce;
    deriveCipher(state, "host", state.localEphemeral, accept.data.responderEphemeralPublicKey,
      state.initiatorNonce, state.responderNonce);

    const stunUrls = await dependencies.getStunUrls();
    const localIPv4 = dependencies.release && !state.closed
      ? await dependencies.release.resolveSourceIPv4()
      : undefined;
    // STUN 配置查询期间可能已撤销本次协商，此时不能再分配连接。
    if (state.closed) return;
    const pc = pairedDeviceP2p.createPeerConnection(stunUrls, localIPv4);
    installPeerConnection(state, pc);
    const label = dependencies.release ? "release-upload" : "zcode-paired-device-v1";
    const channel = pc.createDataChannel(label, { ordered: true });
    installDataChannel(state, channel);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (state.closed) return;
    const localDescription = pc.localDescription;
    const description = validateP2PDescription(localDescription, "offer");
    const encryptedOffer = state.cipher!.seal("data", Buffer.from(JSON.stringify(description), "utf8"));
    await sendSignal(state, "data", encryptedOffer.sequence, encryptedOffer.payload);

    const answerSignal = await nextMessage(state);
    await verifySignal(state, answerSignal);
    const answer = parseEncryptedDescription(state, answerSignal, "answer");
    await pc.setRemoteDescription(answer);
    const openChannel = await waitForDataChannel(state);
    if (state.closed) return;
    state.channelSubscription?.unSubscribe();
    state.channelSubscription = undefined;
    const stream = openStream(state, openChannel);
    state.stream = stream;
    state.established = true;
    if (!state.resultSettled) {
      state.resultSettled = true;
      state.resolveResult({ stream, markAuthenticated: () => markAuthenticated(state) });
    }
  }

  async function runResponder(
    state: Negotiation,
    init: ReturnType<typeof pairedDeviceP2PInitSchema.parse>,
  ): Promise<void> {
    const ephemeral = pairedDeviceP2p.createEphemeralKeyPair();
    state.localEphemeral = ephemeral;
    state.initiatorNonce = init.nonce;
    state.responderNonce = ephemeral.nonce;
    deriveCipher(state, "main", ephemeral, init.ephemeralPublicKey, init.nonce, ephemeral.nonce);
    const stunUrls = await dependencies.getStunUrls();
    const localIPv4 = dependencies.release && !state.closed
      ? await dependencies.release.resolveSourceIPv4()
      : undefined;
    // 响应端在配置查询完成后同样要确认自己仍持有协商。
    if (state.closed) return;
    const pc = pairedDeviceP2p.createPeerConnection(stunUrls, localIPv4);
    installPeerConnection(state, pc);
    const accept = {
      version: 1 as const,
      initiatorNonce: init.nonce,
      initiatorEphemeralPublicKey: init.ephemeralPublicKey,
      responderNonce: ephemeral.nonce,
      responderEphemeralPublicKey: ephemeral.publicKey,
    };
    await sendSignal(state, "accept", 0, Buffer.from(JSON.stringify(accept)).toString("base64"));
    const offerSignal = await nextMessage(state);
    await verifySignal(state, offerSignal);
    const offer = parseEncryptedDescription(state, offerSignal, "offer");
    await pc.setRemoteDescription(offer);
    if (state.closed) return;
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    if (state.closed) return;
    const description = validateP2PDescription(pc.localDescription, "answer");
    const encryptedAnswer = state.cipher!.seal("data", Buffer.from(JSON.stringify(description), "utf8"));
    await sendSignal(state, "data", encryptedAnswer.sequence, encryptedAnswer.payload);
    const channel = await waitForDataChannel(state);
    if (state.closed) return;
    state.channelSubscription?.unSubscribe();
    state.channelSubscription = undefined;
    const stream = openStream(state, channel);
    state.stream = stream;
    state.established = true;
    try {
      dependencies.onIncomingStream(
        stream,
        state.peerDeviceId,
        () => markAuthenticated(state),
      );
    } catch {
      closeState(state, connectivityError("paired-device.p2p.acceptorUnavailable"));
    }
  }

  async function startResponder(message: NegotiationMessage): Promise<void> {
    const localDeviceId = await dependencies.getLocalDeviceId();
    if (message.targetDeviceId !== localDeviceId) return;
    const peer = await dependencies.resolvePeer(message.sourceDeviceId);
    if (!peer || !isPairedDeviceProductCompatible(
      dependencies.pairedDeviceProductId,
      peer.productId,
    )) return;
    if (startingPeers.get(message.negotiationId) !== message.sourceDeviceId) return;
    if (message.type === "release-upload-signal" && !dependencies.release?.authorizeInit(message)) return;
    const state = createState(message.negotiationId, localDeviceId, message.sourceDeviceId, peer.publicKey);
    await verifySignal(state, message);
    if (message.kind !== "init" || message.sequence !== 0)
      throw terminalError("paired-device.p2p.expectedInit");
    let initValue: unknown;
    try {
      initValue = JSON.parse(Buffer.from(message.payload, "base64").toString("utf8"));
    } catch {
      throw terminalError("paired-device.p2p.initMalformed");
    }
    const init = pairedDeviceP2PInitSchema.safeParse(initValue);
    if (!init.success) throw terminalError("paired-device.p2p.initMalformed");
    await runResponder(state, init.data);
  }

  return {
    async connect(peerDeviceId, peerPublicKey, signal) {
      const localDeviceId = await dependencies.getLocalDeviceId();
      const state = createState(randomUUID(), localDeviceId, peerDeviceId, peerPublicKey, signal);
      if (state.closed) return state.result;
      const localIdentity = await dependencies.resolvePeer(peerDeviceId);
      if (state.closed) return state.result;
      if (!localIdentity || localIdentity.publicKey !== peerPublicKey ||
          !isPairedDeviceProductCompatible(dependencies.pairedDeviceProductId, localIdentity.productId)) {
        closeState(state, terminalError("paired-device.p2p.pairingChanged"));
        return state.result;
      }
      void runInitiator(state).catch((error: unknown) => {
        closeState(state, error instanceof Error ? error : connectivityError("paired-device.p2p.failed"));
      });
      return state.result;
    },
    handleSignal(message) {
      if (disposed || (message.type === "release-upload-signal") !== Boolean(dependencies.release)) return;
      const state = negotiations.get(message.negotiationId);
      if (state) {
        if (state.established && (!dependencies.release || message.kind !== "cancel")) return;
        state.signalQueue = state.signalQueue.then(async () => {
          if (state.closed) return;
          await verifySignal(state, message);
          if (dependencies.release && message.kind === "cancel") {
            if (!state.cipher) throw terminalError("paired-device.p2p.signalOrderInvalid");
            state.cipher.open("cancel", message.sequence, message.payload);
            closeState(state, terminalError("paired-device.p2p.cancelled"));
            return;
          }
          queueMessage(state, message);
        }).catch((error: unknown) => {
          closeState(state, error instanceof Error ? error : terminalError("paired-device.p2p.signalInvalid"));
        });
        return;
      }
      if (dependencies.role === "main" && message.kind === "init" &&
          !startingPeers.has(message.negotiationId) && !peerOwners.has(message.sourceDeviceId)) {
        startingPeers.set(message.negotiationId, message.sourceDeviceId);
        void startResponder(message).catch((error: unknown) => {
          const state = negotiations.get(message.negotiationId);
          if (state) closeState(state, error instanceof Error ? error : connectivityError("paired-device.p2p.failed"));
        }).finally(() => startingPeers.delete(message.negotiationId));
      }
    },
    handleError(negotiationId, code) {
      const state = negotiations.get(negotiationId);
      if (!state || (state.established && !dependencies.release)) return;
      const terminal = code === "AUTH_FAILED" || code === "NOT_PAIRED" || code === "REVOKED" || code === "PROTOCOL";
      closeState(state, new PairedDeviceP2pError(`paired-device.p2p.relay.${code}`, terminal));
    },
    closePeer(peerDeviceId) {
      for (const [id, peer] of startingPeers) {
        if (peer === peerDeviceId && !negotiations.has(id)) startingPeers.delete(id);
      }
      const id = peerOwners.get(peerDeviceId);
      const state = id ? negotiations.get(id) : undefined;
      if (state) closeState(state, terminalError("paired-device.p2p.revoked"));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const state of negotiations.values())
        closeState(state, connectivityError("paired-device.p2p.disposed"));
    },
  };
}
