import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import { hostname, userInfo } from "node:os";
import {
  ChannelClient,
  MessagePortProtocol,
  type MessagePortLike,
  type MessagePortPayload,
} from "@zcode/rpc";
import { RemoteServiceAccess } from "@zcode/client";
import { createServiceLogger } from "@zcode/services/node";
import {
  SERVER_REMOTE_PROTOCOL_VERSION,
  ZCODE_COMPATIBILITY_MANIFEST,
  ZCODE_PRODUCT_ID,
  ZCODE_VERSION,
  type ServerConnectOptions,
  type ServerRemoteInfo,
} from "@zcode/shared";
import {
  DEVICE_SESSION_REJECTED_ERROR_PREFIX,
  deviceSessionHelloRejectFrameSchema,
  deviceSessionRejectedErrorCode,
  isDeviceSessionRejectedError,
  parsePairedDeviceServerTarget,
  type PairedDeviceId,
  type PairedDeviceRecord,
  type PairedDeviceTransport,
} from "@zcode/shared/paired-devices";
import {
  PAIRED_DEVICE_RELAY_PRODUCT_ID,
  resolvePairedDeviceRecordProductId,
} from "@zcode/shared/paired-devices";
import type { ServerRemoteConnection } from "./serverRemoteConnection.js";
import { registerPairedTransport } from "./paired-wsl/index.js";
import {
  completeDeviceSession,
  createDeviceSessionHandshake,
  createFrameDecoder,
  createPairedDeviceStore,
  createRelayClient,
  encodeFrame,
  getOrCreateDeviceIdentity,
  getPairedDeviceRelayUrl,
  verifyDeviceMessage,
  type ByteStream,
  type PairedDevicePeerSession,
  type RelayClient,
} from "../shared/paired-devices/index.js";
import {
  createSelfHostedStunUrl,
  createPairedDeviceP2pService,
  PairedDeviceP2pError,
  type PairedDeviceP2pService,
} from "../shared/paired-devices/p2p/index.js";
import { createHostReleaseUpload } from "../shared/paired-devices/release-upload/index.js";

const HANDSHAKE_TIMEOUT_MS = 15_000;
/** 局域网直连的建连时限：对端不在同一网段时很快失败，然后回退到中继。 */
const LAN_CONNECT_TIMEOUT_MS = 1_500;
/**
 * 局域网直连的握手里限：连接建好后必须在这段时间内收到对端 hello 才算直连可用。
 * 本地虚拟网卡（如 Clash TUN）会就地应答连接请求，连接成功不代表对端可达，所以可用
 * 与否只能以握手结果为准。真局域网内握手毫秒级完成；假连接要数秒后才被代理关闭。
 */
const LAN_HANDSHAKE_TIMEOUT_MS = LAN_CONNECT_TIMEOUT_MS;
/** 探测帧往返时限：探测只是握手前一帧的回显，超过它就按该承载不可用处理（docs/paired-devices §4）。 */
const PROBE_TIMEOUT_MS = 3_000;
/** 活跃会话的字节累计快照周期；连接关闭时仍会额外输出一次最终汇总。 */
const SESSION_BYTE_SUMMARY_INTERVAL_MS = 60 * 60 * 1_000;

/**
 * 重试结果恒定的连接失败（docs/paired-devices §7.3「永久错误不重试」）：
 * 目标串非法、目标不在配对目录、目标就是本机自己、中继明确拒绝（未配对 / 已撤销），
 * 以及端到端握手里的产品不符与签名无效。
 * 退避重试只对瞬时失败有意义（对端离线、网络抖动、握手超时）；对永久错误重试只会
 * 让残留条目以 30 s 间隔永久打转（4.0.8 真机）。中继错误码与
 * relayErrorSchema（@zcode/shared/paired-devices/relay）的 NOT_PAIRED / REVOKED 对应。
 *
 * 握手两类（productMismatch / badSignature）：只在**本端校验对端 hello** 失败时出现，即对端先回了
 * hello、本端在 completeDeviceSession 里拒绝它。
 *
 * 目标端的拒绝（2026-12-20，方案 §8.4 D1）：目标端校验本端 hello 失败时先回一帧
 * `{ type: "hello-reject", reason }` 再关流，本端据此抛 `paired-device.handshake.rejected.<reason>`，
 * 前缀整体在清单内。此前目标端直接关流、不写任何字节，本端只能看到 LAN 握手超时后回落中继的
 * 结果（实测 relay.notConfigured，中继可用时是 stream.closed），把明确的拒绝当成瞬时故障无限重试。
 * 旧目标端不发拒绝帧，对它仍按瞬时错误重试——两端可分别升级，不需要同时更新。
 * docs/paired-devices §7.3。
 */
const PERMANENT_CONNECT_ERROR_PATTERNS = [
  "paired-device.target.invalid",
  "paired-device.notPaired",
  "paired-device.selfTarget",
  "paired-device.controllerTarget",
  "paired-device.handshake.productMismatch",
  "paired-device.handshake.badSignature",
  "paired-device.handshake.malformed",
  "paired-device.handshake.expectedHello",
  "paired-device.session.expectedFrame",
  "paired-device.session.expectedData",
  "paired-device.relay.NOT_PAIRED",
  "paired-device.relay.REVOKED",
  // 目标端经拒绝帧回传的七类原因（paired-device.handshake.rejected.<reason>）整体恒定。
  DEVICE_SESSION_REJECTED_ERROR_PREFIX,
] as const;

export function isPermanentPairedDeviceConnectError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return PERMANENT_CONNECT_ERROR_PATTERNS.some((pattern) => message.includes(pattern));
}

function pairedP2pAttemptFailureReason(error: unknown): string {
  if (error instanceof PairedDeviceP2pError) {
    const code = error.message.split(":", 1)[0] ?? "";
    return /^paired-device\.p2p\.[a-zA-Z0-9.-]+$/.test(code)
      ? code
      : "paired-device.p2p.connectivityFailure";
  }
  return isDeviceSessionRejectedError(error)
    ? "paired-device.handshake.rejected"
    : "paired-device.sessionFailure";
}

/** Host 进程自己的中继客户端；地址变化时重建，同一地址复用同一条连接。 */
let hostRelay: { url: string; client: RelayClient } | undefined;
let hostP2P: PairedDeviceP2pService | undefined;
const hostRelayLogger = {
  info: (...args: unknown[]) =>
    process.stderr.write(`[paired-devices][relay][host] ${args.join(" ")}\n`),
  warn: (...args: unknown[]) =>
    process.stderr.write(`[paired-devices][relay][host] ${args.join(" ")}\n`),
};

async function getHostRelayClient(): Promise<RelayClient> {
  const url = await getPairedDeviceRelayUrl();
  if (!url) throw new Error("paired-device.relay.notConfigured");
  if (hostRelay?.url !== url) {
    hostP2P?.dispose();
    hostP2P = undefined;
    hostReleaseUpload.resetRelay();
    hostRelay?.client.stop();
    const client = createRelayClient({
      url,
      // Host 只发起出站连接；入站由主进程那条连接负责。
      role: "host",
      identity: getOrCreateDeviceIdentity,
      logger: hostRelayLogger,
      onReleaseUploadCapability: (message) => hostReleaseUpload.handleCapability(message),
      onReleaseUploadSignal: (message) => hostReleaseUpload.handleSignal(message),
      onReleaseUploadError: (error) => hostReleaseUpload.handleError(error),
      onOffline: () => hostReleaseUpload.resetRelay(),
      onP2PSignal: (message) => hostP2P?.handleSignal(message),
      onP2PError: (negotiationId, code) => hostP2P?.handleError(negotiationId, code),
      onRevoked: (byDeviceId) => {
        // Host 自己的中继连接收到 revoked 时与 Main 的撤销通知复用同一关闭入口（docs/paired-devices §7.3.5）。
        void closeHostPairedDevice(byDeviceId).catch((error: unknown) => {
          hostRelayLogger.warn(
            `failed to apply remote revoked device=${byDeviceId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
      },
    });
    client.start();
    hostRelay = { url, client };
  }
  await hostRelay.client.whenOnline();
  return hostRelay.client;
}

/**
 * Host 侧配对撤销的唯一入口：先 reload 配对目录使进程缓存失效，再关闭该 peer 的 ordinary P2P owner。
 * 传入 revokedPairedAt 时按配对记录代次隔离：同一 peer 已重新配对（当前记录 pairedAt 不同）则忽略，
 * 迟到的旧代撤销不得关闭新一代 owner。返回 false 表示未应用，true 表示已应用。
 * release-upload owner/CONNECT/descriptor 的关闭后续接入同一入口，本阶段不创建占位实现。
 */
export async function closeHostPairedDevice(
  deviceId: PairedDeviceId,
  revokedPairedAt?: number,
): Promise<boolean> {
  let current: PairedDeviceRecord | undefined;
  try {
    const records = await createPairedDeviceStore().reload();
    current = records.find((record) => record.deviceId === deviceId);
  } catch (error) {
    hostRelayLogger.warn(
      `failed to reload paired device store before closing device=${deviceId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (
    revokedPairedAt !== undefined &&
    current &&
    current.pairedAt !== revokedPairedAt
  ) {
    // 目录里已有重新配对的新一代记录：迟到的旧代撤销不得关闭新 owner。
    return false;
  }
  hostP2P?.closePeer(deviceId);
  await hostReleaseUpload.revokePeer(deviceId);
  return true;
}

const hostReleaseUpload = createHostReleaseUpload({
  pairedDeviceProductId: ZCODE_PRODUCT_ID,
  getRelayUrl: getPairedDeviceRelayUrl,
  getRelay: getHostRelayClient,
  getIdentity: getOrCreateDeviceIdentity,
  verifyPeerSignature: verifyDeviceMessage,
  warn: hostRelayLogger.warn,
  async resolvePeer(deviceId) {
    return (await createPairedDeviceStore().reload()).find((record) => record.deviceId === deviceId);
  },
  getStunUrls(url) {
    const stunUrl = createSelfHostedStunUrl(url);
    return stunUrl ? [stunUrl] : [];
  },
});
export const mountHostReleaseUpload = hostReleaseUpload.mount;
export const disposeHostReleaseUpload = hostReleaseUpload.dispose;

async function getHostP2PService(
  identity: Awaited<ReturnType<typeof getOrCreateDeviceIdentity>>,
): Promise<PairedDeviceP2pService> {
  const relay = await getHostRelayClient();
  if (!hostP2P) {
    hostP2P = createPairedDeviceP2pService({
      role: "host",
      pairedDeviceProductId: identity.productId ?? ZCODE_PRODUCT_ID,
      relayProductId: PAIRED_DEVICE_RELAY_PRODUCT_ID,
      async getLocalDeviceId() {
        return (await getOrCreateDeviceIdentity()).deviceId;
      },
      async resolvePeer(deviceId) {
        const record = await createPairedDeviceStore().resolveRecord(deviceId);
        // 本地记录缺 productId（2026-12-20 前落库）按本机产品解析，旧配对升级后不必重配（见 contract 注释）。
        return record
          ? {
              publicKey: record.publicKey,
              productId: resolvePairedDeviceRecordProductId(record.productId, ZCODE_PRODUCT_ID),
            }
          : undefined;
      },
      verifyPeerSignature: verifyDeviceMessage,
      async getStunUrls() {
        const relayUrl = await getPairedDeviceRelayUrl();
        const stunUrl = relayUrl ? createSelfHostedStunUrl(relayUrl) : undefined;
        return stunUrl ? [stunUrl] : [];
      },
      sendSignal(targetDeviceId, fields) {
        return relay.sendP2PSignal(targetDeviceId, fields);
      },
      onIncomingStream() {},
    });
  }
  return hostP2P;
}

/**
 * 建立一条到对端入站端口的局域网 TCP 连接（快、不过服务器）。
 * 只负责连接阶段；这条连接是否真的通到对端，由调用方用握手结果判断。
 */
async function connectLan(host: string, port: number): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const attempt = connect({ host, port });
    const timer = setTimeout(() => {
      attempt.destroy();
      reject(new Error("paired-device.lan.timeout"));
    }, LAN_CONNECT_TIMEOUT_MS);
    attempt.once("connect", () => {
      clearTimeout(timer);
      resolve(attempt);
    });
    attempt.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** 等一个结果，超过时限先执行 onExpire 再以 timeout 失败；正常落定时清掉计时器。 */
async function settleWithin<T>(
  result: Promise<T>,
  timeoutMs: number,
  onExpire: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onExpire();
      reject(new Error("paired-device.lan.handshake.timeout"));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([result, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** 会话失活属于生产可用事件，与 rpc:call 同一出口落盘，便于按设备 id 对照重连日志。 */
const pairedSessionLogger = createServiceLogger("paired-device-session");

/** 会话心跳间隔与单次回包时限（docs/paired-devices §7.3.1「会话活性」）。 */
export const PAIRED_SESSION_HEARTBEAT_INTERVAL_MS = 10_000;
export const PAIRED_SESSION_HEARTBEAT_TIMEOUT_MS = 15_000;
/** 连续超时达到该次数才销毁连接；单次超时可能只是慢链路上的排队。 */
export const PAIRED_SESSION_HEARTBEAT_FAILURES = 2;

export interface PairedSessionHeartbeatOptions {
  /** 在已认证会话上发一次轻量 RPC；成功与错误回包都证明对端会话仍在处理请求。 */
  call: () => Promise<unknown>;
  /** 连续超时达到 failures 次：只触发一次，此后心跳停止，由调用方销毁连接。 */
  onUnresponsive: () => void;
  /** 每次超时（含触发 onUnresponsive 的那次）回调累计的连续超时次数。 */
  onTimeout?: (consecutiveTimeouts: number) => void;
  intervalMs?: number;
  timeoutMs?: number;
  failures?: number;
}

/**
 * 已认证会话的心跳：活性证据只来自当前会话自身。
 *
 * 根因（2026-12-29 真机）：Mac↔550w 的 P2P DataChannel 在对端换网后静默失活，readyState 一直是
 * open，没有任何 close/error 事件；周期探测又因为「当前 P2P 占着对端唯一的协商槽」不能实测自己，
 * 于是这条连接永远被当作在线，经它发出的 readDirectory 永不回包，手机首页与侧栏一起挂死。
 * 修复依据：已认证会话的帧协议只认 hello/control/data/probe，新增 wire 级 ping 会被旧对端当作
 * 非法帧断连，所以复用会话内已有的轻量 RPC（system.info，只返回 homedir/platform）做心跳。
 * 任何回包（成功或 RPC 错误）都说明对端会话活着，只有超时无回包才累计失活证据；连续两次即销毁
 * 连接，交给既有 onClose 重连瀑布，挂起的 RPC 由 client.dispose 拒绝而解除。
 * 心跳帧与业务 RPC 共用发送队列，会被大队列挡住：P2P 用户态队列上限 8 MiB + SCTP 512 KiB，中继
 * 无上限。单次时限 15 s 按「8.5 MiB 积压在 ≥ 570 KiB/s 的链路上能排空」取，且要连续两次超时，
 * 慢链路上的大传输不会被误杀；连续两次仍无回包即视为会话失活。
 */
export function createPairedSessionHeartbeat(options: PairedSessionHeartbeatOptions) {
  const intervalMs = options.intervalMs ?? PAIRED_SESSION_HEARTBEAT_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? PAIRED_SESSION_HEARTBEAT_TIMEOUT_MS;
  const failures = options.failures ?? PAIRED_SESSION_HEARTBEAT_FAILURES;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let consecutive = 0;

  const schedule = (): void => {
    timer = setTimeout(() => void tick(), intervalMs);
    timer.unref?.();
  };

  /** 只有时限内没有任何回包才返回 false；call 同步抛错也按有回包处理。 */
  const probe = async (): Promise<boolean> => {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<false>((resolve) => {
      deadline = setTimeout(() => resolve(false), timeoutMs);
      deadline.unref?.();
    });
    const responded = Promise.resolve()
      .then(options.call)
      .then(
        () => true,
        () => true,
      );
    try {
      return await Promise.race([responded, expired]);
    } finally {
      clearTimeout(deadline);
    }
  };

  const tick = async (): Promise<void> => {
    timer = undefined;
    if (stopped) return;
    const responded = await probe();
    if (stopped) return;
    consecutive = responded ? 0 : consecutive + 1;
    if (!responded) options.onTimeout?.(consecutive);
    if (consecutive >= failures) {
      stopped = true;
      options.onUnresponsive();
      return;
    }
    schedule();
  };

  return {
    start(): void {
      if (stopped || timer) return;
      schedule();
    },
    checkNow(): void {
      // 换网只提前已有定时器，探测在途时没有 timer，避免并发计入两次超时。
      if (stopped || !timer) return;
      clearTimeout(timer);
      void tick();
    },
    stop(): void {
      stopped = true;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

/**
 * 会话之上的传输帧。对端是桌面 Host 的 MessagePort：RPC 消息本身带边界，
 * 这里只区分「RPC 字节」与 MessagePort 的流控控制对象，不解析 RPC 内容。
 */
type TransportFrame =
  | { type: "hello"; hello: unknown }
  | { type: "data"; payload: string }
  | { type: "control"; state: "saturated" | "drained" }
  | { type: "probe"; nonce: string }
  | { type: "probe-ack"; nonce: string };

const isFlowControl = (value: unknown): value is { state: "saturated" | "drained" } =>
  typeof value === "object" &&
  value !== null &&
  (value as { __zcodeRpcControl?: unknown }).__zcodeRpcControl === "connection-flow-v1" &&
  ((value as { state?: unknown }).state === "saturated" ||
    (value as { state?: unknown }).state === "drained");

/**
 * 控制端连接一台已配对设备：TCP 直连 → 设备签名握手 → 端到端会话 → 其上的 RPC 通道。
 *
 * 对端是桌面 Host 在 MessagePort 上暴露的服务，因此这里用 MessagePortProtocol（消息自带边界、
 * 不加帧头），并把端到端会话适配成 MessagePortLike。返回形状与 Source Server 连接一致
 * （serverInfo + services），使服务集合、registry 与 attachment 装配沿用同一条路径。
 * serverInfo 在本地合成：对端是桌面 Host，没有 Core 的 /api/server-info。
 */
/** 把成功分支的承载标在连接上，供设备列表展示（docs/paired-devices §7.1「连接方式的展示」）。 */
type PairedConnection = ServerRemoteConnection & { checkHeartbeat: () => void };

function withTransport(
  connection: PairedConnection,
  transport: PairedDeviceTransport,
): PairedConnection {
  return { ...connection, transport };
}

// 主机 URL 是注册时的快照，可能一直是 relay:0。探测和建连都要优先使用本轮重读的配对地址。
function resolveLanEndpoint(target: { host: string; port: number }, peer: PairedDeviceRecord) {
  return peer.lanEndpoint ?? (target.host === "relay" ? undefined : target);
}

export async function connectPairedDevice(
  target: ServerConnectOptions,
  options: {
    signal?: AbortSignal;
    onClose?: () => void;
    /** 只用指定承载建连，失败不降级（传输切换用）；缺省仍按 LAN → P2P → 中继逐级降级。 */
    transport?: PairedDeviceTransport;
  } = {},
): Promise<PairedConnection> {
  const paired = parsePairedDeviceServerTarget(target);
  if (!paired) throw new Error("paired-device.target.invalid");
  options.signal?.throwIfAborted();
  const identity = await getOrCreateDeviceIdentity();
  // Bug 原因（4.0.8 真机）：远程目录里可能残留「指向本机自己」的配对主机条目，对它建连注定
  // 失败（配对目录不可能包含自己）。在查配对目录之前先比较设备 id，让这类条目走永久错误
  // 路径（isPermanentPairedDeviceConnectError，不重试），而不是每次白付一次凭据解密 + 中继往返。
  if (paired.deviceId === identity.deviceId) throw new Error("paired-device.selfTarget");
  // 目录写入只发生在 Main 进程；Host 是只读方，连接前必须重读而不是信长驻缓存
  // （否则 Host 启动后新配对的设备会被判 notPaired，docs/paired-devices §7.3.2）。
  const peer = (await createPairedDeviceStore().reload()).find(
    (record) => record.deviceId === paired.deviceId,
  );
  if (!peer) throw new Error("paired-device.notPaired");
  // controller 身份只能发起受限手机 attachment，禁止通过残留/手工目标连接其Host服务。
  if (peer.clientRole === "controller") throw new Error("paired-device.controllerTarget");

  // 一条字节流 → 设备签名握手 → 端到端会话 → RPC 通道。局域网与中继两种承载各调用一次，
  // 对会话层完全相同。返回即代表握手完成且 RPC 通道已就绪。
  const openSession = async (
    socket: ByteStream,
    transport: PairedDeviceTransport,
  ): Promise<PairedConnection> => {
    socket.setNoDelay();
    const connectionId = randomUUID();
    let sentBytes = 0;
    let receivedBytes = 0;
    const own = createDeviceSessionHandshake({
      identity,
      peerDeviceId: paired.deviceId as PairedDeviceId,
    });
    let session: PairedDevicePeerSession | undefined;
    let resolveReady: () => void = () => undefined;
    let rejectReady: (error: unknown) => void = () => undefined;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let connectionPublished = false;
    const handshakeTimer = setTimeout(() => {
      rejectReady(new Error("paired-device.handshake.timeout"));
      socket.destroy();
    }, HANDSHAKE_TIMEOUT_MS);
    // 握手完成前流就断了（中继拒绝开流、对端立刻关闭）：立即失败并带上原因，不等握手超时。
    // 握手已成功时 ready 已落定，这里的 reject 是空操作。
    socket.once("close", () => {
      clearTimeout(handshakeTimer);
      rejectReady(new Error("paired-device.stream.closed"));
      // 失败尝试归调用方现有重试循环处理；尚未发布就通知 onClose 会再启动一条竞争重连。
      if (connectionPublished) options.onClose?.();
    });

    // 协议层订阅之前到达的消息必须排队：对端会在回 hello 的同一时刻开始发 RPC 初始化，
    // 丢弃其中任何一条都会让后续请求永久挂起。
    const listener: {
      current: ((event: { data: MessagePortPayload }) => void) | undefined;
    } = {
      current: undefined,
    };
    const inboundBeforeListener: MessagePortPayload[] = [];
    let rpcListenerReady = false;
    const deliver = (data: MessagePortPayload): void => {
      if (rpcListenerReady && listener.current) listener.current({ data });
      else inboundBeforeListener.push(data);
    };
    const fail = (error: unknown) =>
      socket.destroy(error instanceof Error ? error : new Error(String(error)));

    const decoder = createFrameDecoder((raw) => {
      const frame = raw as TransportFrame;
      try {
        if (!session) {
          // 目标端在握手阶段明确拒绝（未配对 / 产品不符 / 签名无效…）：带着原因立即失败。
          // Bug 原因（2026-12-20 实测）：此前这里只认 hello，拒绝帧尚不存在时对端直接关流，
          // 本端只能看到握手超时后回落中继的结果，把明确的拒绝当成瞬时故障无限重试。
          // 未认证的拒绝帧只用于放弃：不改变信任状态、不换路（对端可达且明确说不，换路无意义）。
          const reject = deviceSessionHelloRejectFrameSchema.safeParse(frame);
          if (reject.success) {
            clearTimeout(handshakeTimer);
            rejectReady(new Error(deviceSessionRejectedErrorCode(reject.data.reason)));
            socket.destroy();
            return;
          }
          // 对端 hello 之前只可能出现握手帧；其余帧留到会话就绪后再处理会自然失败，这里直接终止。
          if (frame.type !== "hello") throw new Error("paired-device.handshake.expectedHello");
          session = completeDeviceSession({
            identity,
            peer: {
              deviceId: paired.deviceId as PairedDeviceId,
              publicKey: peer.publicKey,
            },
            own,
            peerHello: frame.hello,
          });
          clearTimeout(handshakeTimer);
          resolveReady();
          return;
        }
        if (frame.type === "control") {
          deliver({
            __zcodeRpcControl: "connection-flow-v1",
            state: frame.state,
          });
          return;
        }
        if (frame.type !== "data") throw new Error("paired-device.session.expectedFrame");
        // 解密失败（含重放）只终止这条连接；握手后的任何错误都不回落到明文。
        const payload = Uint8Array.from(session.open(frame.payload));
        receivedBytes += payload.byteLength;
        deliver(payload);
      } catch (error) {
        fail(error);
      }
    });
    socket.on("data", (chunk: Buffer) => {
      try {
        decoder.push(chunk);
      } catch (error) {
        fail(error);
      }
    });
    socket.on("error", (error) => {
      // 中继以带原因的 destroy 终止被拒的流（如 NOT_PAIRED）；把原因交给等待握手的调用方。
      rejectReady(error instanceof Error ? error : new Error(String(error)));
      socket.destroy();
    });
    socket.write(
      encodeFrame({
        type: "hello",
        hello: own.hello,
        ...(options.transport ? { waitForHost: true } : {}),
      }),
    );
    await ready;
    const sessionStartedAt = Date.now();
    // hello 与关流可能在同批中继消息中到达；ready 已 resolve 后 reject 不会再生效。
    // 不能把目标 Host 尚未就绪时已经关闭的流发布为 online。
    if (socket.destroyed) throw new Error("paired-device.stream.closed");

    const send = (frame: TransportFrame): boolean => {
      if (socket.destroyed || !session) return false;
      socket.write(encodeFrame(frame));
      return true;
    };
    const portLike: MessagePortLike = {
      addEventListener: (_type, handler) => {
        listener.current = handler;
      },
      removeEventListener: () => {
        listener.current = undefined;
      },
      postMessage: (message) => {
        if (isFlowControl(message)) {
          send({ type: "control", state: message.state });
          return;
        }
        // 只有真实字节数据才封装；其它未知对象与对端 Host 的处理一致，直接丢弃。
        if (message instanceof Uint8Array && session) {
          const payload = Buffer.from(message);
          if (send({ type: "data", payload: session.seal(payload) }))
            sentBytes += payload.byteLength;
        }
      },
      start: () => undefined,
      close: () => socket.destroy(),
    };
    const protocol = new MessagePortProtocol(portLike);
    const client = new ChannelClient(protocol);
    const logSessionByteSummary = (trigger: "interval" | "close") => {
      pairedSessionLogger.info(undefined, "paired device session byte summary", {
        deviceId: paired.deviceId,
        connectionId,
        transport,
        trigger,
        sentBytes,
        receivedBytes,
        durationMs: Date.now() - sessionStartedAt,
      });
    };
    let byteSummaryTimer: ReturnType<typeof setInterval> | undefined;
    socket.once("close", () => {
      if (byteSummaryTimer) clearInterval(byteSummaryTimer);
      logSessionByteSummary("close");
      // 物理连接关闭时同步终结 RPC client：未完成的请求立即拒绝，而不是永久 pending。
      client.dispose();
      protocol.disconnect();
    });
    // 长时间在线连接可能数小时不关闭，只在关闭时输出无法观测小时级承载字节占比；
    // 存活期间按固定周期输出累计快照，关闭时仍输出最终汇总（同一 connectionId 为累计值）。
    byteSummaryTimer = setInterval(() => {
      if (!socket.destroyed) logSessionByteSummary("interval");
    }, SESSION_BYTE_SUMMARY_INTERVAL_MS);
    byteSummaryTimer.unref?.();
    // 根因：hello 与 Initialize 同批到达时，端口监听在 Protocol 构造期注册，早于 ChannelClient。
    // 此时同步清空缓存会丢掉 Initialize，连接虽在线但所有 RPC 永久等待；消费者注册后才交付。
    rpcListenerReady = true;
    for (const data of inboundBeforeListener.splice(0)) deliver(data);
    if (socket.destroyed) {
      client.dispose();
      protocol.disconnect();
      throw new Error("paired-device.stream.closed");
    }
    connectionPublished = true;

    const serverInfo: ServerRemoteInfo = {
      // 与目标端 resolveWorkspace 使用的 authority 完全一致，两端派生出同一 workspace identity。
      serverId: target.serverId?.trim() || `paired-device-${paired.deviceId}`,
      version: ZCODE_VERSION,
      protocolVersion: SERVER_REMOTE_PROTOCOL_VERSION,
      authRequired: true,
      workspaces: [],
      compatibility: ZCODE_COMPATIBILITY_MANIFEST,
      identity: {
        osUser: userInfo().username || "unknown",
        hostname: hostname(),
      },
      capabilities: {
        desktopContinuous: true,
        websocketRpc: true,
        virtualProjects: true,
        processResourceTelemetry: false,
        remoteConversationTelemetry: false,
      },
    };
    const services = new RemoteServiceAccess(client);
    const release = registerPairedTransport(services, client);
    socket.once("close", release);
    // 会话失活由当前会话自己的回包证明（见 createPairedSessionHeartbeat）；destroy 触发上面的
    // close 处理：client.dispose 拒绝挂起 RPC、释放投影、onClose 进入既有重连瀑布。
    const heartbeat = createPairedSessionHeartbeat({
      call: () => services.systemService.info(),
      onTimeout: (consecutiveTimeouts) =>
        pairedSessionLogger.warn(undefined, "paired device session heartbeat timeout", {
          deviceId: paired.deviceId,
          transport,
          consecutiveTimeouts,
        }),
      onUnresponsive: () => {
        pairedSessionLogger.warn(undefined, "paired device session unresponsive, reconnecting", {
          deviceId: paired.deviceId,
          transport,
        });
        socket.destroy();
      },
    });
    socket.once("close", heartbeat.stop);
    heartbeat.start();
    return {
      checkHeartbeat: heartbeat.checkNow,
      serverInfo,
      services,
      dispose() {
        clearTimeout(handshakeTimer);
        client.dispose();
        protocol.disconnect();
        socket.destroy();
      },
    };
  };

  // Bug 原因（4.0.26 真机）：此前只看「连接阶段是否报错或 1.5 秒超时」来决定要不要回落中继。
  // 控制端开着 Clash TUN 且不在目标局域网时，TUN 就地应答连接请求，到目标局域网地址的
  // connect 0 毫秒就成功，旧实现据此认定直连可用、不再回落；随后代理约 5 秒才关闭这条
  // 假连接，Host 日志每 35 秒一条 paired-device.stream.closed，连续 300 次以上，开流请求
  // 从未到达中继（中继服务器回环口抓包无任何 stream-open）。
  // 修复依据：局域网「可用」的判据改为对端握手 hello——真局域网内毫秒级返回，TUN 假连接
  // 约 5 秒后才关，1.5 秒的握手里限足以区分。握手里限内没有完成（未收到 hello、提前关闭、
  // 出错、超时）的局域网连接一律销毁并回落中继，不向上报错；握手完成后的断开不在此列，
  // 仍由调用方的退避重连处理。docs/paired-devices §4「承载选择」。
  const only = options.transport;
  let lanError: unknown;
  options.signal?.throwIfAborted();
  const endpoint = resolveLanEndpoint(paired, peer);
  if (!endpoint && only === "lan") throw new Error("paired-device.lan.noEndpoint");
  if (endpoint && (!only || only === "lan")) {
    let lan: Socket | undefined;
    try {
      lan = await connectLan(endpoint.host, endpoint.port);
    } catch (error) {
      lanError = error;
    }
    if (lan) {
      try {
        return withTransport(
          await settleWithin(openSession(lan, "lan"), LAN_HANDSHAKE_TIMEOUT_MS, () =>
            lan?.destroy(),
          ),
          "lan",
        );
      } catch (error) {
        // 目标端的明确拒绝不换路：对端可达、已经说了「不」，经中继到的是同一台设备、同一个拒绝。
        // 方案 §4「已认证拒绝不换路」；回落只会把原因换成中继侧的错误码并多付一次往返。
        if (isDeviceSessionRejectedError(error) || isPermanentPairedDeviceConnectError(error))
          throw error;
        // 尚未发布，onClose 不会被触发；丢掉这条承载，改走中继。
        lanError ??= error;
        options.signal?.throwIfAborted();
      }
    }
    // 指定承载：失败不降级，把该承载的原因交给调用方（切换失败时保留旧连接）。
    if (only === "lan") throw lanError ?? new Error("paired-device.lan.unavailable");
  }
  const shouldTryP2p = !only || only === "p2p";
  const p2pAttemptStartedAt = Date.now();
  let p2pError: unknown;
  const p2p = shouldTryP2p
    ? await getHostP2PService(identity).catch((error: unknown) => {
        p2pError = error;
        return undefined;
      })
    : undefined;
  if (p2p) {
    try {
      const connection = await p2p.connect(
        paired.deviceId as PairedDeviceId,
        peer.publicKey,
        options.signal,
      );
      const remote = await openSession(connection.stream, "p2p");
      connection.markAuthenticated();
      pairedSessionLogger.info(undefined, "paired device p2p attempt succeeded", {
        deviceId: paired.deviceId,
        durationMs: Date.now() - p2pAttemptStartedAt,
      });
      return withTransport(remote, "p2p");
    } catch (error) {
      const terminal =
        isDeviceSessionRejectedError(error) ||
        isPermanentPairedDeviceConnectError(error) ||
        (error instanceof PairedDeviceP2pError && error.terminal);
      pairedSessionLogger.info(undefined, "paired device p2p attempt failed", {
        deviceId: paired.deviceId,
        durationMs: Date.now() - p2pAttemptStartedAt,
        reason: pairedP2pAttemptFailureReason(error),
        terminal,
      });
      if (terminal) throw error;
      p2pError = error;
      options.signal?.throwIfAborted();
    }
    if (only === "p2p") throw p2pError ?? new Error("paired-device.p2p.unavailable");
  } else if (shouldTryP2p) {
    pairedSessionLogger.info(undefined, "paired device p2p attempt failed", {
      deviceId: paired.deviceId,
      durationMs: Date.now() - p2pAttemptStartedAt,
      reason: p2pError ? pairedP2pAttemptFailureReason(p2pError) : "paired-device.p2p.unavailable",
      terminal: false,
    });
  }
  const relay = await getHostRelayClient().catch(() => undefined);
  // 中继未配置：沿用已有失败优先级，把 LAN 原因留给调用方；没有 LAN 错误时返回 P2P 原因。
  if (!relay) throw lanError ?? p2pError ?? new Error("paired-device.relay.notConfigured");
  return withTransport(
    await openSession(await relay.openStream(paired.deviceId), "relay"),
    "relay",
  );
}

export interface PairedDeviceTransportProbeResult {
  transport: PairedDeviceTransport;
  ok: boolean;
  /** probe → probe-ack 的往返毫秒数；不含建连与 P2P 协商耗时。 */
  rttMs?: number;
  error?: string;
}

/**
 * 对指定承载做一次只探测不 attach 的往返测量（docs/paired-devices §4「周期探测与切换」）。
 * 每种承载各建一条临时连接（LAN TCP / P2P DataChannel / 中继流），发一帧 probe、等 probe-ack
 * 后销毁；不调用 openSession，目标端不会为探测建 attachment。
 */
export async function probePairedDeviceTransport(
  target: ServerConnectOptions,
  transport: PairedDeviceTransport,
  options: { signal?: AbortSignal } = {},
): Promise<PairedDeviceTransportProbeResult> {
  const fail = (error: unknown): PairedDeviceTransportProbeResult => ({
    transport,
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  });
  const paired = parsePairedDeviceServerTarget(target);
  if (!paired) return fail(new Error("paired-device.target.invalid"));
  const peer = (await createPairedDeviceStore().reload()).find(
    (record) => record.deviceId === paired.deviceId,
  );
  if (!peer) return fail(new Error("paired-device.notPaired"));
  let stream: ByteStream;
  try {
    if (transport === "lan") {
      const endpoint = resolveLanEndpoint(paired, peer);
      if (!endpoint) return fail(new Error("paired-device.lan.noEndpoint"));
      stream = await connectLan(endpoint.host, endpoint.port);
    } else if (transport === "p2p") {
      const p2p = await getHostP2PService(await getOrCreateDeviceIdentity());
      const connection = await p2p.connect(
        paired.deviceId as PairedDeviceId,
        peer.publicKey,
        options.signal,
      );
      // 协商阶段有 5 s 总时限；通道建好后先标记已认证，否则时限会把刚建好的探测通道当作未使用关掉。
      connection.markAuthenticated();
      stream = connection.stream;
    } else {
      stream = await (await getHostRelayClient()).openStream(paired.deviceId);
    }
  } catch (error) {
    return fail(error);
  }
  try {
    const measured = await measureProbeRtt(stream, PROBE_TIMEOUT_MS, options.signal);
    return measured.ok
      ? { transport, ok: true, rttMs: measured.rttMs }
      : fail(new Error(measured.error));
  } finally {
    stream.destroy();
  }
}

type ProbeMeasurement = { ok: true; rttMs: number } | { ok: false; error: string };

/** 导出给工程测试复现真实 TCP 流的发起端测量（本轮回归：移除监听丢 this 导致 Promise 永不落定）。 */
export async function measureProbeRtt(
  stream: ByteStream,
  timeoutMs: number = PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ProbeMeasurement> {
  return new Promise((resolve) => {
    const nonce = randomUUID();
    let settled = false;
    const finish = (result: ProbeMeasurement): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      // 根因：曾把 stream.off 取成独立函数再调用，丢失 this 后在 Readable 内部访问
      // this._readableState 抛 TypeError；resolve 执行不到且 settled 已置位，Promise 永不落定，
      // 调用方 transportProbeInFlight 永远为 true。ByteStream.off 的形参只按 data 事件声明，
      // error/close 监听器只能绕过签名移除，但必须带着 stream 调用。
      const off = stream.off as unknown as (
        event: string,
        listener: (...args: never[]) => void,
      ) => void;
      off.call(stream, "data", onData);
      off.call(stream, "error", onError);
      off.call(stream, "close", onClose);
      resolve(result);
    };
    const decoder = createFrameDecoder((raw) => {
      const frame = raw as TransportFrame;
      if (frame.type === "probe-ack" && frame.nonce === nonce)
        finish({ ok: true, rttMs: Math.round(performance.now() - started) });
      // 旧目标端不认识探测帧，会回拒绝帧或直接关流；都按该承载不可用处理。
      else finish({ ok: false, error: "paired-device.probe.unexpectedFrame" });
    });
    const onData = (chunk: Buffer): void => {
      try {
        decoder.push(chunk);
      } catch (error) {
        finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    };
    const onError = (error: Error): void => finish({ ok: false, error: error.message });
    const onClose = (): void => finish({ ok: false, error: "paired-device.probe.closed" });
    function onAbort(): void {
      finish({ ok: false, error: "paired-device.probe.aborted" });
    }
    const timer = setTimeout(
      () => finish({ ok: false, error: "paired-device.probe.timeout" }),
      timeoutMs,
    );
    timer.unref?.();
    stream.on("data", onData);
    stream.on("error", onError);
    stream.on("close", onClose);
    // Host 释放连接时立即结束测量并由 probe 的 finally 关闭流，不等 3 秒测量 deadline。
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    stream.setNoDelay();
    const started = performance.now();
    try {
      stream.write(encodeFrame({ type: "probe", nonce }));
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
}
