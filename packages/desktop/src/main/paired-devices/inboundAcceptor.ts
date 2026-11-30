import { MessageChannelMain, type MessagePortMain, type UtilityProcess } from "electron";
import { createServer } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import { HostMessageTypes, type PairedDeviceId, type PairedDevicePublicKey } from "@zcode/shared";
import {
  encodeLanPairingCode,
  lanPairClientFrameSchema,
  lanPairServerFrameSchema,
  pairingRequestSigningPayload,
  type LanPairingCodePayload,
  type PairingRequest,
  type PairedDeviceRecord,
} from "@zcode/shared/paired-devices";
import {
  completeDeviceSession,
  createDeviceSessionHandshake,
  createFrameDecoder,
  encodeFrame,
  handleIncomingRevoke,
  verifyDeviceMessage,
  type ByteStream,
} from "../../shared/paired-devices/index.js";
import type { PairedDeviceInboundAcceptor, PairedDeviceInboundPeer } from "./contract.js";
import type {
  PairedDeviceIdentity,
  PairedDevicePeerSession,
} from "../../shared/paired-devices/index.js";

type TransportFrame =
  | { type: "hello"; hello: unknown }
  | { type: "data"; payload: string }
  | { type: "control"; state: "saturated" | "drained" }
  | { type: "pair-request"; request: unknown; code: unknown }
  | {
      type: "revoke";
      deviceId: unknown;
      timestamp: unknown;
      signature: unknown;
    };

const isFlowControl = (value: unknown): value is { state: "saturated" | "drained" } =>
  typeof value === "object" &&
  value !== null &&
  (value as { __zcodeRpcControl?: unknown }).__zcodeRpcControl === "connection-flow-v1" &&
  ((value as { state?: unknown }).state === "saturated" ||
    (value as { state?: unknown }).state === "drained");

interface ActivePeer {
  deviceId: PairedDeviceId;
  socket: ByteStream;
  session: PairedDevicePeerSession;
  port: MessagePortMain | undefined;
}

export interface InboundAcceptorDependencies {
  identity: () => Promise<PairedDeviceIdentity>;
  /** 只有已配对（且未被撤销）的设备公钥才能通过握手；返回 undefined 即拒绝。 */
  resolvePeerPublicKey: (deviceId: PairedDeviceId) => Promise<PairedDevicePublicKey | undefined>;
  /** 主窗口的 Host 进程；为空表示当前没有可被 attach 的窗口，连接将被关闭。 */
  getPrimaryHostProcess: () => UtilityProcess | undefined;
  /** 监听端口；0 表示由系统分配。 */
  port?: number;
  /** 用户批准配对后把发起方写入已配对设备目录。 */
  savePeer?: (record: PairedDeviceRecord) => Promise<void>;
  /** 收到未配对设备的配对申请时触发；resolve(true) 表示用户批准。未提供时一律拒绝。 */
  onPairingRequest?: (pending: {
    request: PairingRequest;
    resolve(accept: boolean): Promise<boolean>;
  }) => void;
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  };
}

const HANDSHAKE_TIMEOUT_MS = 15_000;
/** 等待本机用户批准配对的时限；超时关闭连接，发起方会收到 rejected。 */
const PAIRING_APPROVAL_TIMEOUT_MS = 60_000;
/** 局域网配对码的有效期；过期后目标端不再接受，发起方需要请对方重新生成。 */
const PAIRING_CODE_TTL_MS = 5 * 60_000;

/**
 * 目标端入站入口：接收控制端连接 → 设备签名握手 → 请求主窗口 Host 挂 paired-device attachment
 * → 在密文流与 MessagePort 之间双向转发。本模块不读取任何 RPC 载荷明文以外的业务语义。
 */
export function startInboundPairedDeviceAcceptor(
  dependencies: InboundAcceptorDependencies,
): PairedDeviceInboundAcceptor {
  let server: ReturnType<typeof createServer> | undefined;
  let listeningPort = 0;
  let active: ActivePeer | undefined;
  /** 本机生成、尚未过期且未使用的配对码令牌；只在内存里，重启即失效。 */
  const issuedPairingCodes = new Map<string, { deviceId: string; expiresAt: number }>();
  let nextSessionId = 0;
  const listeners = new Set<(peer: PairedDeviceInboundPeer) => void>();
  const pendingPairings = new Map<
    string,
    { socket: ByteStream; resolve(accept: boolean): Promise<boolean> }
  >();

  const closePeer = (peer: ActivePeer | undefined, reason: string) => {
    if (!peer) return;
    if (active === peer) active = undefined;
    try {
      peer.port?.close();
    } catch {
      // 端口可能已随 Host 关闭；无事可做。
    }
    peer.socket.destroy();
    dependencies.logger.info(
      `[paired-devices] peer detached device=${peer.deviceId} reason=${reason}`,
    );
  };

  const handleConnection = (socket: ByteStream) => {
    socket.setNoDelay();
    const sessionId = `paired-inbound-${++nextSessionId}`;
    let peer: ActivePeer | undefined;
    const handshakeTimer = setTimeout(() => {
      if (!peer) {
        dependencies.logger.warn(`[paired-devices] handshake timeout session=${sessionId}`);
        socket.destroy();
      }
    }, HANDSHAKE_TIMEOUT_MS);
    handshakeTimer.unref();

    const fail = (error: unknown) => {
      clearTimeout(handshakeTimer);
      const message = error instanceof Error ? error.message : String(error);
      dependencies.logger.warn(
        `[paired-devices] inbound session failed session=${sessionId} error=${message}`,
      );
      closePeer(
        peer ?? {
          deviceId: "" as PairedDeviceId,
          socket,
          session: undefined as never,
          port: undefined,
        },
        "error",
      );
      socket.destroy();
    };

    const decoder = createFrameDecoder(async (raw) => {
      const frame = raw as TransportFrame;
      try {
        if (!peer && frame.type === "revoke") {
          // 撤销不需要会话：对端用配对时记录的设备私钥签名，验签通过即删除其记录。
          const removed = await handleIncomingRevoke(frame);
          socket.write(encodeFrame({ type: "revoke-result", removed }));
          socket.end();
          return;
        }
        if (!peer && frame.type === "pair-request") {
          // 配对批准另有 60 秒时限，不能被会话握手的 15 秒计时提前中断。
          clearTimeout(handshakeTimer);
          await handlePairRequest({ request: frame.request, code: frame.code }, socket);
          return;
        }
        if (!peer) {
          if (frame.type !== "hello") throw new Error("paired-device.handshake.expectedHello");
          peer = await attachPeer(frame.hello, sessionId, socket);
          return;
        }
        if (frame.type === "control") {
          // MessagePort 的流控控制对象原样转给 Host，不解析也不改变语义。
          peer.port?.postMessage({
            __zcodeRpcControl: "connection-flow-v1",
            state: frame.state,
          });
          return;
        }
        if (frame.type !== "data") throw new Error("paired-device.session.expectedData");
        const plaintext = peer.session.open(frame.payload);
        // Host 侧端口包装只接受 Uint8Array（`e.data instanceof Uint8Array`）；用 Uint8Array.from
        // 复制出一段独立内存，不携带 Buffer 的池视图。
        peer.port?.postMessage(Uint8Array.from(plaintext));
      } catch (error) {
        fail(error);
      }
    });

    // 定义在 handleConnection 闭包内：需要共用 fail / handshakeTimer / peer。
    async function attachPeer(
      rawHello: unknown,
      sessionId: string,
      socket: ByteStream,
    ): Promise<ActivePeer> {
      const identity = await dependencies.identity();
      const hello = rawHello as { deviceId?: unknown };
      if (typeof hello?.deviceId !== "string") throw new Error("paired-device.handshake.malformed");
      const deviceId = hello.deviceId as PairedDeviceId;
      const peerPublicKey = await dependencies.resolvePeerPublicKey(deviceId);
      if (!peerPublicKey) throw new Error("paired-device.handshake.notPaired");
      const own = createDeviceSessionHandshake({
        identity,
        peerDeviceId: deviceId,
      });
      const session = completeDeviceSession({
        identity,
        peer: { deviceId, publicKey: peerPublicKey },
        own,
        peerHello: rawHello,
      });
      const hostProcess = dependencies.getPrimaryHostProcess();
      if (!hostProcess) throw new Error("paired-device.hostUnavailable");

      // 首期只允许一个控制端：新对端就绪后关闭旧连接，旧连接的迟到数据不会写到新端口。
      closePeer(active, "superseded");

      const { port1, port2 } = new MessageChannelMain();
      // MessagePortMain 不会因为添加 message 监听而自动开始投递；不 start 则 Host 发来的
      // RPC 初始化消息一直排队，对端客户端也因收不到初始化而永不发请求，整条链路静默挂起。
      port1.start();
      const next: ActivePeer = { deviceId, socket, session, port: port1 };
      const attachRequestId = randomUUID();
      hostProcess.postMessage(
        {
          type: HostMessageTypes.AttachServicePort,
          requestId: attachRequestId,
          attachmentId: attachRequestId,
          clientMode: "desktop-continuous",
          scope: {
            kind: "paired-device",
            deviceId,
            // 身份 authority 取「被访问设备」：控制端按 paired-device-<本机 id> 派生，
            // 目标端必须用同一个 id，否则两端算出的 workspace identity 不一致。
            localDeviceId: identity.deviceId,
          },
        },
        [port2],
      );
      port1.on("message", (event) => {
        if (active !== next || socket.destroyed) return;
        try {
          const data: unknown = event.data;
          if (isFlowControl(data)) {
            socket.write(encodeFrame({ type: "control", state: data.state }));
            return;
          }
          // 只有真实字节数据才是 RPC 消息；其它未知对象与 MessagePortProtocol 的接收侧一致，直接丢弃。
          if (!(data instanceof Uint8Array)) return;
          socket.write(
            encodeFrame({
              type: "data",
              payload: session.seal(Buffer.from(data)),
            }),
          );
        } catch (error) {
          fail(error);
        }
      });
      port1.on("close", () => closePeer(next, "port-closed"));
      active = next;
      clearTimeout(handshakeTimer);
      socket.write(encodeFrame({ type: "hello", hello: own.hello }));
      dependencies.logger.info(
        `[paired-devices] peer attached device=${deviceId} session=${sessionId}`,
      );
      for (const listener of listeners) listener({ deviceId, sessionId });
      return next;
    }

    socket.on("data", (chunk: Buffer) => {
      try {
        decoder.push(chunk);
      } catch (error) {
        fail(error);
      }
    });
    socket.on("error", () => closePeer(peer, "socket-error"));
    socket.on("close", () => {
      clearTimeout(handshakeTimer);
      closePeer(peer, "socket-closed");
    });
  };

  /** 生成本机的局域网配对码：带着本机地址、监听端口与一枚短时一次性令牌。 */
  async function createPairingCode(): Promise<{
    code: string;
    expiresAt: number;
  }> {
    if (!server || !listeningPort) throw new Error("paired-device.acceptorNotStarted");
    const identity = await dependencies.identity();
    const hosts = Object.values(networkInterfaces())
      .flatMap((addresses) => addresses ?? [])
      .filter((address) => address.family === "IPv4" && !address.internal)
      .map((address) => address.address);
    const expiresAt = Date.now() + PAIRING_CODE_TTL_MS;
    const payload: LanPairingCodePayload = {
      v: 1,
      deviceId: identity.deviceId,
      hosts: hosts.length > 0 ? hosts.slice(0, 8) : ["127.0.0.1"],
      port: listeningPort,
      token: randomBytes(16).toString("hex"),
      expiresAt,
    };
    // 一份统一码对应一枚有效令牌；刷新不能留下仍可从另一承载使用的旧码。
    issuedPairingCodes.clear();
    issuedPairingCodes.set(payload.token, {
      deviceId: payload.deviceId,
      expiresAt,
    });
    return { code: encodeLanPairingCode(payload), expiresAt };
  }

  function claimPairingCode(token: string): boolean {
    const issued = issuedPairingCodes.get(token);
    issuedPairingCodes.delete(token);
    return Boolean(issued && issued.expiresAt > Date.now());
  }

  /**
   * 收到未配对设备的配对申请：先核对配对码（必须有效且未用过，否则直接拒绝、不打扰用户），
   * 再验证申请签名，最后交给本机用户裁决，期间保持这条连接。
   */
  async function handlePairRequest(
    rawFrame: { request: unknown; code: unknown },
    socket: ByteStream,
  ) {
    const frame = lanPairClientFrameSchema.safeParse({
      type: "pair-request",
      ...rawFrame,
    });
    if (!frame.success) throw new Error("paired-device.pair.malformed");
    const { request, code } = frame.data;
    // 一次性：无论用户是否批准，这枚令牌都不再可用。
    const valid = verifyDeviceMessage(
      request.requester.publicKey,
      pairingRequestSigningPayload(request.requester),
      request.signature,
    );
    if (!valid) throw new Error("paired-device.pair.badSignature");
    // 带配对码：码必须有效且未用过（无效直接拒绝，不打扰用户）。
    // 不带码（局域网发现发起）：进入用户裁决，由本机用户决定是否配对。
    const codeValid =
      code === undefined ||
      (() => {
        const issued = issuedPairingCodes.get(code.token);
        const valid =
          Boolean(issued) && issued!.deviceId === code.deviceId && issued!.expiresAt > Date.now();
        return valid && code.expiresAt > Date.now() && claimPairingCode(code.token);
      })();
    if (!codeValid) {
      dependencies.logger.warn(
        `[paired-devices] pair request rejected: invalid or used pairing code device=${request.requester.deviceId}`,
      );
      socket.write(
        encodeFrame(
          lanPairServerFrameSchema.parse({
            type: "pair-result",
            pairRequestId: request.pairRequestId,
            accepted: false,
          }),
        ),
      );
      socket.end();
      return;
    }
    if (!dependencies.savePeer || !dependencies.onPairingRequest) {
      // 可选依赖漏传时会被静默拒绝（类型检查发现不了），必须留下明确日志。
      dependencies.logger.warn(
        `[paired-devices] pair request rejected: acceptor is not configured for pairing device=${request.requester.deviceId}`,
      );
      socket.write(
        encodeFrame(
          lanPairServerFrameSchema.parse({
            type: "pair-result",
            pairRequestId: request.pairRequestId,
            accepted: false,
          }),
        ),
      );
      socket.end();
      return;
    }
    const existingKey = await dependencies.resolvePeerPublicKey(request.requester.deviceId);
    let completeApproval!: (accepted: boolean) => void;
    const committed = new Promise<boolean>((resolve) => {
      completeApproval = resolve;
    });
    const outcome = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), PAIRING_APPROVAL_TIMEOUT_MS);
      timer.unref();
      const finish = (accept: boolean) => {
        clearTimeout(timer);
        pendingPairings.delete(request.pairRequestId);
        resolve(accept);
      };
      pendingPairings.set(request.pairRequestId, {
        socket,
        resolve: async (accept) => {
          finish(accept);
          return committed;
        },
      });
      socket.once("close", () => finish(false));
      Promise.resolve(
        dependencies.onPairingRequest!({
          request,
          resolve: async (accept) => {
            const pending = pendingPairings.get(request.pairRequestId);
            if (!pending) return false;
            finish(accept);
            return committed;
          },
        }),
      ).catch(() => finish(false));
    });
    // 发起方此前已配对且公钥未变时无需用户再次批准，直接回 accepted 让对方恢复目录。
    const accepted = outcome || Boolean(existingKey);
    try {
      if (accepted && !existingKey) {
        // 被申请方不知道对端的入站端口（请求里只带身份），LAN 入口留空，首次由对端发起连接。
        await dependencies.savePeer({
          ...request.requester,
          pairedAt: Date.now(),
        });
      }
      const identity = await dependencies.identity();
      socket.write(
        encodeFrame(
          lanPairServerFrameSchema.parse({
            type: "pair-result",
            pairRequestId: request.pairRequestId,
            accepted,
            ...(accepted
              ? {
                  device: {
                    deviceId: identity.deviceId,
                    displayName: identity.displayName,
                    platform: identity.platform,
                    appVersion: identity.appVersion,
                    publicKey: identity.publicKey,
                    pairedAt: Date.now(),
                  },
                }
              : {}),
          }),
        ),
      );
      socket.end();
      dependencies.logger.info(
        `[paired-devices] pair request device=${request.requester.deviceId} accepted=${accepted}`,
      );
      completeApproval(accepted);
    } finally {
      // 读取目录的 Renderer 必须等 Main 持久化完成，不能靠延时刷新碰运气。
      completeApproval(false);
    }
  }

  return {
    async resolvePairing(pairRequestId, accept) {
      const pending = pendingPairings.get(pairRequestId);
      if (!pending) return false;
      return pending.resolve(accept);
    },
    async start() {
      if (server) throw new Error("paired-device.acceptorAlreadyStarted");
      server = createServer(handleConnection);
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(dependencies.port ?? 0, "0.0.0.0", () => {
          server!.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      listeningPort = typeof address === "object" && address ? address.port : 0;
      dependencies.logger.info(`[paired-devices] inbound acceptor listening port=${listeningPort}`);
      return { port: listeningPort };
    },
    createPairingCode,
    claimPairingCode,
    /** 经中枢殿中继打开的入站字节流：与局域网 TCP 连接走同一套握手与转发逻辑。 */
    handleRelayStream(stream: ByteStream) {
      handleConnection(stream);
    },
    async stop() {
      const current = server;
      server = undefined;
      listeningPort = 0;
      issuedPairingCodes.clear();
      for (const [pairRequestId, pending] of Array.from(pendingPairings)) {
        pendingPairings.delete(pairRequestId);
        pending.socket.destroy();
      }
      closePeer(active, "acceptor-stopped");
      if (!current) return;
      await new Promise<void>((resolve) => current.close(() => resolve()));
    },
    onPeerAttached(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
