import { EventEmitter } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import {
  RELAY_STREAM_CHUNK_BYTES,
  PAIRED_DEVICE_RELAY_PRODUCT_ID,
  isPairedDeviceProductCompatible,
  pairingRequestSigningPayload,
  p2pCapabilitySigningPayload,
  p2pSignalSigningPayload,
  relayAuthSigningPayload,
  relayServerMessageSchema,
  releaseUploadCapabilitySigningPayload,
  releaseUploadSignalSigningPayload,
  type PairedDeviceId,
  type PairedDeviceP2PSignalSigningFields,
  type RelayErrorCode,
  type PairedDeviceRecord,
  type PairingRequest,
  type RelayClientMessage,
  type RelayServerMessage,
  type ReleaseUploadCapability,
  type ReleaseUploadSignal,
} from "@zcode/shared/paired-devices";
import { ZCODE_PRODUCT_ID } from "@zcode/shared";
import { signDeviceMessage, verifyDeviceMessage } from "./deviceIdentity.js";
import { createPairedDeviceStore } from "./pairedDeviceStore.js";
import type { PairedDeviceIdentity } from "./contract.js";

/** 会话层需要的 Socket 子集。局域网直连是 net.Socket，经中继时是 RelayStream。 */
export interface ByteStream {
  readonly destroyed: boolean;
  write(chunk: Buffer): void;
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
  /** 流被带原因终止（中继拒绝开流等）；error 监听者收到后流随后关闭。 */
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  once(
    event: "close" | "error" | "data",
    listener: (chunk?: Buffer) => void,
  ): unknown;
  off(
    event: "close" | "error" | "data",
    listener: (chunk?: Buffer) => void,
  ): unknown;
  setNoDelay(): void;
  end(): void;
  destroy(error?: Error): void;
}

/** 经中继的一条字节流：对外表现成 ByteStream，让会话层不必关心底层是 TCP 还是中继。 */
export class RelayStream extends EventEmitter {
  private closed = false;

  constructor(
    readonly streamId: string,
    private readonly send: (message: RelayClientMessage) => void,
    private readonly onClosed: () => void,
  ) {
    super();
  }

  get destroyed(): boolean {
    return this.closed;
  }

  write(chunk: Buffer): void {
    if (this.closed) return;
    // 中继单条消息有上限：大块切片后按顺序发送，对端按顺序拼接（流有序）。
    for (
      let offset = 0;
      offset === 0 || offset < chunk.length;
      offset += RELAY_STREAM_CHUNK_BYTES
    ) {
      const piece = chunk.subarray(offset, offset + RELAY_STREAM_CHUNK_BYTES);
      this.send({
        type: "stream-frame",
        streamId: this.streamId,
        data: piece.toString("base64"),
      });
    }
  }

  on(event: "data", listener: (chunk: Buffer) => void): this;
  // 与 net.Socket 的签名保持一致：ByteStream 是两者的联合类型，调用方按同一种写法监听。
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: () => void): this;
  on(event: string, listener: never): this {
    super.on(event, listener);
    return this;
  }

  once(
    event: "close" | "error" | "data",
    listener: (chunk?: Buffer) => void,
  ): this {
    super.once(event, listener as never);
    return this;
  }

  off(
    event: "close" | "error" | "data",
    listener: (chunk?: Buffer) => void,
  ): this {
    super.off(event, listener as never);
    return this;
  }

  setNoDelay(): void {}

  end(): void {
    this.destroy();
  }

  destroy(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.send({ type: "stream-close", streamId: this.streamId });
    } catch {
      // 中继连接已断时无需再通知。
    }
    this.onClosed();
    if (error) this.emit("error", error);
    this.emit("close");
  }

  /** 对端关闭或中继连接断开。 */
  remoteClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClosed();
    this.emit("close");
  }

  receive(data: string): void {
    if (!this.closed) this.emit("data", Buffer.from(data, "base64"));
  }
}

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const ONLINE_WAIT_MS = 10_000;
const RELAY_PING_INTERVAL_MS = 20_000;
const RELAY_PING_TIMEOUT_MS = 40_000;

export interface RelayClientOptions {
  /** 形如 `ws://host:port/v1/ws`。 */
  url: string;
  /** main（主进程，接收入站）或 host（发起出站连接）。 */
  role: "main" | "host";
  identity: () => Promise<PairedDeviceIdentity>;
  /** 目标端：收到经中继转来的配对申请；resolve(true, 本机记录) 表示用户批准。 */
  onPairingRequest?: (pending: {
    request: PairingRequest;
    resolve: (accept: boolean, device?: PairedDeviceRecord) => Promise<void>;
  }) => void;
  /** 目标端：对端经中继打开了一条字节流。 */
  onIncomingStream?: (
    stream: RelayStream,
    sourceDeviceId: PairedDeviceId,
  ) => void;
  onPresence?: (deviceId: PairedDeviceId, online: boolean) => void;
  /** 对端经中继撤销了与本机的配对。 */
  onRevoked?: (byDeviceId: PairedDeviceId) => void;
  /** 当前 Main 收到 relay 已验签的 P2P 协商帧；调用方仍需按本地配对目录复核身份。 */
  onP2PSignal?: (
    message: Extract<RelayServerMessage, { type: "p2p-signal" }>,
  ) => void;
  /** P2P 信令发送失败；requestId 是 negotiationId，不含 SDP/ICE 内容。 */
  onP2PError?: (negotiationId: string, code: RelayErrorCode) => void;
  /** 收到 relay 转来的 release-upload 能力请求/响应；调用方仍需按本地配对记录复核身份与授权。 */
  onReleaseUploadCapability?: (message: ReleaseUploadCapability) => void;
  /** 收到 relay 转来的 release-upload P2P 信令；调用方按 release owner 的协商代次复核。 */
  onReleaseUploadSignal?: (message: ReleaseUploadSignal) => void;
  /** relay 返回的 release-upload 关联错误；普通 onP2PError 路径保持不变，由 release owner 按 requestId 匹配。 */
  onReleaseUploadError?: (error: Extract<RelayServerMessage, { type: "error" }>["error"]) => void;
  /** 每次鉴权成功后回调；调用方应在这里把本机配对目录全量 syncPair 一遍。 */
  onOnline?: () => void;
  onOffline?: () => void;
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  };
}

export interface RelayClient {
  start(): void;
  stop(): void;
  /** 等待中继鉴权完成；超时或未配置中继时抛错。 */
  whenOnline(): Promise<void>;
  readonly online: boolean;
  /** 目标端：创建可选持久化的邀请码；持久码仅在显式刷新时轮换。 */
  createPairingCode(options?: { persistent?: boolean }): Promise<{ code: string; expiresAt: number }>;
  /** 发起方：用对端的短配对码发起配对，等到对端批准后返回对端设备记录。 */
  requestPair(code: string, pairingToken?: string): Promise<PairedDeviceRecord>;
  /** 打开一条到已配对设备的字节流。 */
  openStream(targetDeviceId: PairedDeviceId): RelayStream;
  /** 经中继撤销与某台设备的配对；中继未连上时抛错，调用方应仍完成本机撤销。 */
  revoke(targetDeviceId: PairedDeviceId): void;
  /**
   * 向中继声明本机已与该设备配对（局域网配对不经中继，中继并不知道）。
   * 两侧都声明后中继才登记配对关系；中继未连上时静默跳过，上线后由全量同步补齐。
   */
  syncPair(targetDeviceId: PairedDeviceId): void;
  /** Send an Ed25519-signed, short-lived P2P signal through the authenticated relay connection. */
  sendP2PSignal(
    targetDeviceId: PairedDeviceId,
    fields: Omit<PairedDeviceP2PSignalSigningFields, "productId" | "role">,
  ): Promise<void>;
  /** Send an Ed25519-signed release-upload capability (request/ack/reject) on the existing relay connection. */
  sendReleaseUploadCapability(
    targetDeviceId: PairedDeviceId,
    fields: ReleaseUploadCapabilityFields,
  ): Promise<void>;
  /** Send an Ed25519-signed release-upload P2P signal (transcript v2) on the existing relay connection. */
  sendReleaseUploadSignal(
    targetDeviceId: PairedDeviceId,
    fields: ReleaseUploadSignalFields,
  ): Promise<void>;
}

export type ReleaseUploadCapabilityFields = Omit<
  ReleaseUploadCapability,
  "type" | "version" | "purpose" | "relayProductId" | "targetDeviceId" | "signature"
>;

export type ReleaseUploadSignalFields = Omit<
  ReleaseUploadSignal,
  "type" | "transcriptVersion" | "purpose" | "relayProductId" | "targetDeviceId" | "signature"
>;

interface Pending {
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

export function createRelayClient(options: RelayClientOptions): RelayClient {
  let socket: WebSocket | undefined;
  let authenticatedSocket: WebSocket | undefined;
  let stopped = true;
  let attempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let authTimer: ReturnType<typeof setTimeout> | undefined;
  // 每次 connect 递增；stop 也递增，旧连接迟到的回调与过期 identity 结果据此丢弃。
  let connectionGeneration = 0;
  const pending = new Map<string, Pending>();
  // 记录每条流的对端设备 ID，确保单设备撤销只关闭该设备的流，不波及其他并发设备。
  const streams = new Map<
    string,
    { stream: RelayStream; peerDeviceId: PairedDeviceId }
  >();
  const onlineWaiters = new Set<Pending>();

  const send = (message: RelayClientMessage): void => {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error("paired-device.relay.offline");
    }
    socket.send(JSON.stringify(message));
  };

  const failAll = (error: Error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    for (const entry of onlineWaiters) entry.reject(error);
    onlineWaiters.clear();
    for (const entry of streams.values()) entry.stream.remoteClosed();
    streams.clear();
  };

  const settle = (key: string, run: (entry: Pending) => void) => {
    const entry = pending.get(key);
    if (!entry) return;
    pending.delete(key);
    run(entry);
  };

  const clearHeartbeat = () => {
    if (heartbeat === undefined) return;
    clearInterval(heartbeat);
    heartbeat = undefined;
  };

  const clearAuthTimer = () => {
    if (authTimer === undefined) return;
    clearTimeout(authTimer);
    authTimer = undefined;
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    const delay =
      Math.min(RECONNECT_BASE_MS * 2 ** attempts, RECONNECT_MAX_MS) *
      (0.8 + Math.random() * 0.4);
    attempts++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void connect();
    }, delay);
    reconnectTimer.unref?.();
  };

  const handlePairIncoming = async (
    message: Extract<RelayServerMessage, { type: "pair-incoming" }>,
  ) => {
    const { request } = message;
    const valid = verifyDeviceMessage(
      request.requester.publicKey,
      pairingRequestSigningPayload(request.requester),
      request.signature,
    );
    if (!valid || !options.onPairingRequest) {
      send({
        type: "pair-resolve",
        pairRequestId: message.pairRequestId,
        accept: false,
      });
      return;
    }
    if (
      !isPairedDeviceProductCompatible(ZCODE_PRODUCT_ID, request.requester.productId)
    ) {
      // 方案 §4.7：经中继的跨产品配对同样拒绝，不进入用户确认弹窗。
      options.logger.warn(
        `[paired-devices][relay] rejected product mismatch device=${request.requester.deviceId}`,
      );
      send({
        type: "pair-resolve",
        pairRequestId: message.pairRequestId,
        accept: false,
      });
      return;
    }
    const existing = await createPairedDeviceStore().resolveRecord(
      request.requester.deviceId,
    );
    if (existing && existing.clientRole !== request.requester.clientRole) {
      // 角色绑定公钥身份；重复申请不能静默扩大或改写既有授权。
      options.logger.warn(
        `[paired-devices][relay] rejected role change device=${request.requester.deviceId}`,
      );
      send({
        type: "pair-resolve",
        pairRequestId: message.pairRequestId,
        accept: false,
      });
      return;
    }
    options.onPairingRequest({
      request,
      resolve: async (accept, device) => {
        if (accept) {
          // 被申请方不知道对端的局域网地址；经中继配对的设备默认走中继。
          await createPairedDeviceStore().upsert({
            ...request.requester,
            pairedAt: Date.now(),
          });
        }
        // 先落库再宣告成功，防止发起端立即建连时目标端还无法鉴权。
        send({
          type: "pair-resolve",
          pairRequestId: message.pairRequestId,
          accept,
          ...(accept && device ? { device } : {}),
        });
      },
    });
  };

  const handleMessage = (
    message: RelayServerMessage,
    onPong: (clientTs: number) => void,
  ) => {
    switch (message.type) {
      case "auth_ack": {
        attempts = 0;
        for (const entry of onlineWaiters) entry.resolve(undefined);
        onlineWaiters.clear();
        options.logger.info(
          `[paired-devices][relay] online device=${message.deviceId}`,
        );
        options.onOnline?.();
        return;
      }
      case "pong":
        onPong(message.clientTs);
        return;
      case "pair-code":
        settle(`code:${message.requestId}`, (entry) =>
          entry.resolve({ code: message.code, expiresAt: message.expiresAt }),
        );
        return;
      case "pair-result":
        if (message.outcome === "delivered") return;
        settle(
          `pair:${message.pairRequestId ?? message.requestId}`,
          (entry) => {
            if (message.outcome === "accepted" && message.peer)
              entry.resolve(message.peer);
            else
              entry.reject(new Error(`paired-device.pair.${message.outcome}`));
          },
        );
        return;
      case "pair-incoming":
        void handlePairIncoming(message).catch((error: unknown) => {
          options.logger.warn(
            "[paired-devices][relay] pair-incoming failed",
            error,
          );
        });
        return;
      case "presence":
        options.onPresence?.(message.deviceId, message.online);
        return;
      case "p2p-capability-ack":
        return;
      case "p2p-signal":
        options.onP2PSignal?.(message);
        return;
      case "release-upload-capability":
        options.onReleaseUploadCapability?.(message);
        return;
      case "release-upload-signal":
        options.onReleaseUploadSignal?.(message);
        return;
      case "revoked": {
        // 根因：此前撤销单台设备时直接清空全部 streams，多设备互联下会误杀其余在线设备。
        // 按 peerDeviceId 精准关闭被撤销设备的流，保持其他设备连接不断。
        for (const [streamId, entry] of Array.from(streams)) {
          if (entry.peerDeviceId !== message.byDeviceId) continue;
          streams.delete(streamId);
          entry.stream.remoteClosed();
        }
        options.onRevoked?.(message.byDeviceId);
        return;
      }
      case "stream-open": {
        const stream = new RelayStream(message.streamId, send, () =>
          streams.delete(message.streamId),
        );
        streams.set(message.streamId, {
          stream,
          peerDeviceId: message.sourceDeviceId,
        });
        if (options.onIncomingStream)
          options.onIncomingStream(stream, message.sourceDeviceId);
        else stream.destroy();
        return;
      }
      case "stream-frame":
        streams.get(message.streamId)?.stream.receive(message.data);
        return;
      case "stream-close":
        streams.get(message.streamId)?.stream.remoteClosed();
        streams.delete(message.streamId);
        return;
      case "error": {
        // 开流被拒时中继以 streamId 作为 requestId 回错：必须终止对应的流并带上原因，
        // 否则握手方只会等到超时（2026-11-29 真机：局域网配对的设备被拒 NOT_PAIRED 却表现为握手超时）。
        const requestId = message.error.requestId;
        if (requestId) options.onP2PError?.(requestId, message.error.code);
        options.onReleaseUploadError?.(message.error);
        const stream = requestId ? streams.get(requestId)?.stream : undefined;
        if (stream && requestId) {
          streams.delete(requestId);
          // destroy(error) 会 emit("error")；没有监听者的 EventEmitter 会因此抛出，此时只关流。
          stream.destroy(
            stream.listenerCount("error") > 0
              ? new Error(`paired-device.relay.${message.error.code}`)
              : undefined,
          );
        }
        if (requestId) {
          settle(`code:${requestId}`, (entry) =>
            entry.reject(
              new Error(`paired-device.relay.${message.error.code}`),
            ),
          );
        }
        options.logger.warn(
          `[paired-devices][relay] error code=${message.error.code} message=${message.error.message}`,
        );
        return;
      }
    }
  };

  const connect = async () => {
    if (stopped) return;
    const generation = ++connectionGeneration;
    let identity: PairedDeviceIdentity;
    let current: WebSocket;
    try {
      identity = await options.identity();
      if (stopped || generation !== connectionGeneration) return;
      current = new WebSocket(options.url);
    } catch (error) {
      if (stopped || generation !== connectionGeneration) return;
      options.logger.warn("[paired-devices][relay] connect failed", error);
      scheduleReconnect();
      return;
    }
    socket = current;
    const unconfirmedPings: { clientTs: number; sentAt: number }[] = [];
    let lastPingTs = 0;
    const isCurrent = () =>
      generation === connectionGeneration && socket === current;

    current.on("open", () => {
      if (!isCurrent()) return;
      // 鉴权：设备私钥对固定文本签名；首次出现的设备由中继用签名里的公钥登记。
      const nonce = randomBytes(16).toString("base64");
      const timestamp = Date.now();
      const auth: RelayClientMessage = {
        type: "auth",
        deviceId: identity.deviceId,
        role: options.role,
        nonce,
        timestamp,
        signature: signDeviceMessage(
          identity.privateKey,
          relayAuthSigningPayload(identity.deviceId, nonce, timestamp),
        ),
        device: {
          displayName: identity.displayName,
          platform: identity.platform,
          appVersion: identity.appVersion,
          publicKey: identity.publicKey,
        },
      };
      current.send(JSON.stringify(auth));
      // 握手后 10 秒内没有 auth_ack 视为失败并重连。
      clearAuthTimer();
      authTimer = setTimeout(() => {
        authTimer = undefined;
        if (isCurrent() && authenticatedSocket !== current) current.terminate();
      }, ONLINE_WAIT_MS);
      clearHeartbeat();
      heartbeat = setInterval(() => {
        if (!isCurrent()) return;
        const now = performance.now();
        const earliestUnconfirmed = unconfirmedPings[0];
        if (
          earliestUnconfirmed &&
          now - earliestUnconfirmed.sentAt >= RELAY_PING_TIMEOUT_MS
        ) {
          options.logger.warn("[paired-devices][relay] heartbeat timeout");
          clearHeartbeat();
          current.terminate();
          return;
        }
        if (current.readyState === WebSocket.OPEN && authenticatedSocket === current) {
          try {
            // 时钟校准不能导致回显键重复，超时使用单调时间。
            lastPingTs = Math.max(Date.now(), lastPingTs + 1);
            current.send(
              JSON.stringify({
                type: "ping",
                clientTs: lastPingTs,
              } satisfies RelayClientMessage),
            );
            unconfirmedPings.push({ clientTs: lastPingTs, sentAt: now });
          } catch {
            clearHeartbeat();
            current.terminate();
          }
        }
      }, RELAY_PING_INTERVAL_MS);
      heartbeat.unref?.();
    });
    current.on("message", (data) => {
      if (!isCurrent()) return;
      const parsed = relayServerMessageSchema.safeParse(
        JSON.parse(String(data)),
      );
      if (!parsed.success) {
        // 只记录类型与出错字段的路径，不记录消息内容。
        options.logger.warn(
          `[paired-devices][relay] malformed message ignored keys=${Object.keys((JSON.parse(String(data)) as object) ?? {}).join(",")} issues=${parsed.error.issues.map((issue) => `${issue.path.join(".")}:${issue.code}`).join(",")}`,
        );
        return;
      }
      if (parsed.data.type === "auth_ack") {
        clearAuthTimer();
        authenticatedSocket = current;
        // 能力只绑定刚完成鉴权的这条 WebSocket 代际，重连后重新签名声明。
        const capability = {
          type: "p2p-capability",
          version: 1,
          signature: signDeviceMessage(
            identity.privateKey,
            p2pCapabilitySigningPayload(
              identity.deviceId,
              1,
              PAIRED_DEVICE_RELAY_PRODUCT_ID,
              options.role,
            ),
          ),
        } satisfies RelayClientMessage;
        current.send(JSON.stringify(capability));
      }
      try {
        handleMessage(parsed.data, (clientTs) => {
          // 只按已发戳精确匹配；不匹配的 pong（或旧代次 pong）不确认任何 ping。
          const index = unconfirmedPings.findIndex((ping) => ping.clientTs === clientTs);
          if (index !== -1) unconfirmedPings.splice(index, 1);
        });
      } catch (error) {
        options.logger.warn(
          "[paired-devices][relay] message handling failed",
          error,
        );
      }
    });
    const onDown = () => {
      // 旧代次迟到的 close/error 不得清理当前连接的心跳或再触发一轮重连。
      if (generation !== connectionGeneration) return;
      clearHeartbeat();
      clearAuthTimer();
      if (socket !== current) return;
      socket = undefined;
      authenticatedSocket = undefined;
      failAll(new Error("paired-device.relay.disconnected"));
      options.onOffline?.();
      scheduleReconnect();
    };
    current.on("close", onDown);
    current.on("error", () => {
      if (isCurrent()) current.terminate();
    });
  };

  const assertReleaseUploadSource = (
    identity: PairedDeviceIdentity,
    fields: { sourceDeviceId: PairedDeviceId; role: "main" | "host" },
  ): void => {
    if (fields.sourceDeviceId !== identity.deviceId) {
      throw new Error("paired-device.relay.sourceMismatch");
    }
    if (fields.role !== options.role) {
      throw new Error("paired-device.relay.roleMismatch");
    }
  };

  const api: RelayClient = {
    start() {
      if (!stopped) return;
      stopped = false;
      // 身份读取失败、WebSocket 构造失败等首连错误也在 connect 内走同一退避重连。
      void connect();
    },
    stop() {
      stopped = true;
      connectionGeneration++;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      clearAuthTimer();
      clearHeartbeat();
      const current = socket;
      socket = undefined;
      authenticatedSocket = undefined;
      failAll(new Error("paired-device.relay.stopped"));
      if (current) options.onOffline?.();
      current?.terminate();
    },
    async whenOnline() {
      if (authenticatedSocket?.readyState === WebSocket.OPEN) return;
      if (stopped) throw new Error("paired-device.relay.stopped");
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          onlineWaiters.delete(entry);
          reject(new Error("paired-device.relay.timeout"));
        }, ONLINE_WAIT_MS);
        const entry: Pending = {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error instanceof Error ? error : new Error(String(error)));
          },
        };
        onlineWaiters.add(entry);
      });
    },
    get online() {
      return authenticatedSocket?.readyState === WebSocket.OPEN;
    },
    async createPairingCode(options = {}) {
      await this.whenOnline();
      const requestId = randomUUID();
      return (await new Promise<unknown>((resolve, reject) => {
        pending.set(`code:${requestId}`, { resolve, reject });
        try {
          send({ type: "pair-code-create", requestId, persistent: options.persistent === true });
        } catch (error) {
          pending.delete(`code:${requestId}`);
          reject(error);
        }
      })) as { code: string; expiresAt: number };
    },
    async requestPair(code, pairingToken) {
      await this.whenOnline();
      const identity = await options.identity();
      const requester = {
        deviceId: identity.deviceId,
        displayName: identity.displayName,
        platform: identity.platform,
        appVersion: identity.appVersion,
        publicKey: identity.publicKey,
        productId: identity.productId ?? ZCODE_PRODUCT_ID,
      };
      const request: PairingRequest = {
        ...(pairingToken ? { pairingToken } : {}),
        pairRequestId: randomUUID(),
        requester,
        requestedAt: Date.now(),
        signature: signDeviceMessage(
          identity.privateKey,
          pairingRequestSigningPayload(requester),
        ),
      };
      const peer = (await new Promise<unknown>((resolve, reject) => {
        pending.set(`pair:${request.pairRequestId}`, { resolve, reject });
        try {
          send({
            type: "pair-request",
            requestId: request.pairRequestId,
            code,
            request: {
              ...(pairingToken ? { pairingToken } : {}),
              pairRequestId: request.pairRequestId,
              requester,
              requestedAt: request.requestedAt,
              signature: request.signature,
            },
          });
        } catch (error) {
          pending.delete(`pair:${request.pairRequestId}`);
          reject(error);
        }
      })) as PairedDeviceRecord;
      if (
        !isPairedDeviceProductCompatible(
          identity.productId ?? ZCODE_PRODUCT_ID,
          peer.productId,
        )
      ) {
        throw new Error("paired-device.pair.productMismatch");
      }
      return peer;
    },
    revoke(targetDeviceId) {
      send({ type: "revoke", targetDeviceId });
    },
    syncPair(targetDeviceId) {
      try {
        send({ type: "pair-sync", targetDeviceId });
      } catch {
        // 中继未连上：不阻塞本机的配对流程，上线后全量同步会补上。
      }
    },
    async sendP2PSignal(targetDeviceId, fields) {
      await api.whenOnline();
      const identity = await options.identity();
      const signedFields = {
        ...fields,
        productId: PAIRED_DEVICE_RELAY_PRODUCT_ID,
        role: options.role,
      };
      send({
        type: "p2p-signal",
        targetDeviceId,
        ...fields,
        signature: signDeviceMessage(
          identity.privateKey,
          p2pSignalSigningPayload(identity.deviceId, targetDeviceId, signedFields),
        ),
      });
    },
    async sendReleaseUploadCapability(targetDeviceId, fields) {
      const connection = authenticatedSocket;
      const identity = await options.identity();
      if (!connection || connection !== authenticatedSocket || connection.readyState !== WebSocket.OPEN) {
        throw new Error("paired-device.relay.disconnected");
      }
      assertReleaseUploadSource(identity, fields);
      const unsigned = {
        type: "release-upload-capability",
        version: 1,
        requestId: fields.requestId,
        sourceDeviceId: identity.deviceId,
        targetDeviceId,
        role: options.role,
        relayProductId: PAIRED_DEVICE_RELAY_PRODUCT_ID,
        applicationProductId: fields.applicationProductId,
        purpose: "release-upload",
        nonce: fields.nonce,
        issuedAt: fields.issuedAt,
        expiresAt: fields.expiresAt,
        kind: fields.kind,
        ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
      } satisfies Omit<ReleaseUploadCapability, "signature">;
      send({
        ...unsigned,
        signature: signDeviceMessage(
          identity.privateKey,
          releaseUploadCapabilitySigningPayload(unsigned),
        ),
      });
    },
    async sendReleaseUploadSignal(targetDeviceId, fields) {
      const connection = authenticatedSocket;
      const identity = await options.identity();
      if (!connection || connection !== authenticatedSocket || connection.readyState !== WebSocket.OPEN) {
        throw new Error("paired-device.relay.disconnected");
      }
      assertReleaseUploadSource(identity, fields);
      const unsigned = {
        type: "release-upload-signal",
        transcriptVersion: 2,
        sourceDeviceId: identity.deviceId,
        targetDeviceId,
        role: options.role,
        relayProductId: PAIRED_DEVICE_RELAY_PRODUCT_ID,
        applicationProductId: fields.applicationProductId,
        purpose: "release-upload",
        negotiationId: fields.negotiationId,
        nonce: fields.nonce,
        kind: fields.kind,
        sequence: fields.sequence,
        issuedAt: fields.issuedAt,
        expiresAt: fields.expiresAt,
        payload: fields.payload,
      } satisfies Omit<ReleaseUploadSignal, "signature">;
      send({
        ...unsigned,
        signature: signDeviceMessage(
          identity.privateKey,
          releaseUploadSignalSigningPayload(unsigned),
        ),
      });
    },
    openStream(targetDeviceId) {
      const stream = new RelayStream(randomUUID(), send, () =>
        streams.delete(stream?.streamId),
      );
      streams.set(stream.streamId, { stream, peerDeviceId: targetDeviceId });
      try {
        send({
          type: "stream-open",
          streamId: stream.streamId,
          targetDeviceId,
        });
      } catch (error) {
        stream.destroy(
          error instanceof Error ? error : new Error(String(error)),
        );
        throw error;
      }
      return stream;
    },
  };
  return api;
}
