import { connect, type Socket } from "node:net";
import { hostname, userInfo } from "node:os";
import {
  ChannelClient,
  MessagePortProtocol,
  type MessagePortLike,
  type MessagePortPayload,
} from "@zcode/rpc";
import { RemoteServiceAccess } from "@zcode/client";
import {
  SERVER_REMOTE_PROTOCOL_VERSION,
  ZCODE_COMPATIBILITY_MANIFEST,
  ZCODE_VERSION,
  type ServerConnectOptions,
  type ServerRemoteInfo,
} from "@zcode/shared";
import {
  parsePairedDeviceServerTarget,
  type PairedDeviceId,
} from "@zcode/shared/paired-devices";
import type { ServerRemoteConnection } from "./serverRemoteConnection.js";
import {
  completeDeviceSession,
  createDeviceSessionHandshake,
  createFrameDecoder,
  createPairedDeviceStore,
  createRelayClient,
  encodeFrame,
  getOrCreateDeviceIdentity,
  getPairedDeviceRelayUrl,
  type ByteStream,
  type PairedDevicePeerSession,
  type RelayClient,
} from "../shared/paired-devices/index.js";

const HANDSHAKE_TIMEOUT_MS = 15_000;
/** 局域网直连的建连时限：对端不在同一网段时很快失败，然后回退到中继。 */
const LAN_CONNECT_TIMEOUT_MS = 1_500;

/**
 * 重试结果恒定的连接失败（docs/paired-devices §7.3「永久错误不重试」）：
 * 目标串非法、目标不在配对目录、目标就是本机自己、中继明确拒绝（未配对 / 已撤销）。
 * 退避重试只对瞬时失败有意义（对端离线、网络抖动、握手超时）；对永久错误重试只会
 * 让残留条目以 30 s 间隔永久打转（4.0.8 真机）。中继错误码与
 * relayErrorSchema（@zcode/shared/paired-devices/relay）的 NOT_PAIRED / REVOKED 对应。
 */
const PERMANENT_CONNECT_ERROR_PATTERNS = [
  "paired-device.target.invalid",
  "paired-device.notPaired",
  "paired-device.selfTarget",
  "paired-device.controllerTarget",
  "paired-device.relay.NOT_PAIRED",
  "paired-device.relay.REVOKED",
] as const;

export function isPermanentPairedDeviceConnectError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return PERMANENT_CONNECT_ERROR_PATTERNS.some((pattern) =>
    message.includes(pattern),
  );
}

/** Host 进程自己的中继客户端；地址变化时重建，同一地址复用同一条连接。 */
let hostRelay: { url: string; client: RelayClient } | undefined;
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
    hostRelay?.client.stop();
    const client = createRelayClient({
      url,
      // Host 只发起出站连接；入站由主进程那条连接负责。
      role: "host",
      identity: getOrCreateDeviceIdentity,
      logger: hostRelayLogger,
    });
    client.start();
    hostRelay = { url, client };
  }
  await hostRelay.client.whenOnline();
  return hostRelay.client;
}

/**
 * 打开一条到配对设备的字节流：同一局域网时直连（快、不过服务器），
 * 直连不了或该设备只能经中继到达时走中枢殿。两种承载对上层完全相同。
 */
async function openPairedDeviceStream(
  paired: { deviceId: PairedDeviceId; host: string; port: number },
  signal?: AbortSignal,
): Promise<ByteStream> {
  if (paired.host !== "relay") {
    try {
      const socket = await new Promise<Socket>((resolve, reject) => {
        const attempt = connect({ host: paired.host, port: paired.port });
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
      return socket;
    } catch (error) {
      const relay = await getHostRelayClient().catch(() => undefined);
      if (!relay) throw error;
    }
  }
  signal?.throwIfAborted();
  return (await getHostRelayClient()).openStream(paired.deviceId);
}

/**
 * 会话之上的传输帧。对端是桌面 Host 的 MessagePort：RPC 消息本身带边界，
 * 这里只区分「RPC 字节」与 MessagePort 的流控控制对象，不解析 RPC 内容。
 */
type TransportFrame =
  | { type: "hello"; hello: unknown }
  | { type: "data"; payload: string }
  | { type: "control"; state: "saturated" | "drained" };

const isFlowControl = (
  value: unknown,
): value is { state: "saturated" | "drained" } =>
  typeof value === "object" &&
  value !== null &&
  (value as { __zcodeRpcControl?: unknown }).__zcodeRpcControl ===
    "connection-flow-v1" &&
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
export async function connectPairedDevice(
  target: ServerConnectOptions,
  options: { signal?: AbortSignal; onClose?: () => void } = {},
): Promise<ServerRemoteConnection> {
  const paired = parsePairedDeviceServerTarget(target);
  if (!paired) throw new Error("paired-device.target.invalid");
  options.signal?.throwIfAborted();
  const identity = await getOrCreateDeviceIdentity();
  // Bug 原因（4.0.8 真机）：远程目录里可能残留「指向本机自己」的配对主机条目，对它建连注定
  // 失败（配对目录不可能包含自己）。在查配对目录之前先比较设备 id，让这类条目走永久错误
  // 路径（isPermanentPairedDeviceConnectError，不重试），而不是每次白付一次凭据解密 + 中继往返。
  if (paired.deviceId === identity.deviceId)
    throw new Error("paired-device.selfTarget");
  // 目录写入只发生在 Main 进程；Host 是只读方，连接前必须重读而不是信长驻缓存
  // （否则 Host 启动后新配对的设备会被判 notPaired，docs/paired-devices §7.3.2）。
  const peer = (await createPairedDeviceStore().reload()).find(
    (record) => record.deviceId === paired.deviceId,
  );
  if (!peer) throw new Error("paired-device.notPaired");
  // controller 身份只能发起受限手机 attachment，禁止通过残留/手工目标连接其Host服务。
  if (peer.clientRole === "controller")
    throw new Error("paired-device.controllerTarget");

  const socket = await openPairedDeviceStream(paired, options.signal);
  socket.setNoDelay();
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
        // 对端 hello 之前只可能出现握手帧；其余帧留到会话就绪后再处理会自然失败，这里直接终止。
        if (frame.type !== "hello")
          throw new Error("paired-device.handshake.expectedHello");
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
      if (frame.type !== "data")
        throw new Error("paired-device.session.expectedFrame");
      // 解密失败（含重放）只终止这条连接；握手后的任何错误都不回落到明文。
      deliver(Uint8Array.from(session.open(frame.payload)));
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
  socket.write(encodeFrame({ type: "hello", hello: own.hello }));
  await ready;
  // hello 与关流可能在同批中继消息中到达；ready 已 resolve 后 reject 不会再生效。
  // 不能把目标 Host 尚未就绪时已经关闭的流发布为 online。
  if (socket.destroyed) throw new Error("paired-device.stream.closed");

  const send = (frame: TransportFrame): void => {
    if (socket.destroyed || !session) return;
    socket.write(encodeFrame(frame));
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
        send({ type: "data", payload: session.seal(Buffer.from(message)) });
      }
    },
    start: () => undefined,
    close: () => socket.destroy(),
  };
  const protocol = new MessagePortProtocol(portLike);
  const client = new ChannelClient(protocol);
  socket.once("close", () => {
    // 物理连接关闭时同步终结 RPC client：未完成的请求立即拒绝，而不是永久 pending。
    client.dispose();
    protocol.disconnect();
  });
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
  return {
    serverInfo,
    services: new RemoteServiceAccess(client),
    dispose() {
      clearTimeout(handshakeTimer);
      client.dispose();
      protocol.disconnect();
      socket.destroy();
    },
  };
}
