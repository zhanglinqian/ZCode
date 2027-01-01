import {
  MessageChannelMain,
  type MessagePortMain,
  type UtilityProcess,
} from "electron";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import { HostMessageTypes, ZCODE_PRODUCT_ID, type PairedDeviceId } from "@zcode/shared";
import {
  deviceSessionHelloRejectFrameSchema,
  helloRejectReasonForError,
  isPairedDeviceProductCompatible,
  lanPairClientFrameSchema,
  lanPairServerFrameSchema,
  pairingRequestSigningPayload,
  mobileDeviceSessionRevokedSchema,
  mobileDeviceSessionPingSchema,
  mobileDeviceSessionPongSchema,
  type PersistentLanPairingCodePayload,
  type PairingRequest,
  type PairedDeviceRecord,
} from "@zcode/shared/paired-devices";
import {
  completeDeviceSession,
  completeMobileDeviceSession,
  createMobileDeviceSessionHandshake,
  createDeviceSessionHandshake,
  createFrameDecoder,
  encodeFrame,
  handleIncomingRevoke,
  verifyDeviceMessage,
  type ByteStream,
} from "../../shared/paired-devices/index.js";
import {
  createMobileSessionEndpointsFrame,
  lanEndpointCandidates,
} from "./mobileSessionEndpoints.js";
import type {
  PairedDeviceInboundAcceptor,
  PairedDeviceInboundPeer,
} from "./contract.js";
import type {
  PairedDeviceIdentity,
  PairedDevicePeerSession,
} from "../../shared/paired-devices/index.js";

type TransportFrame =
  | { type: "hello"; hello: unknown; waitForHost?: boolean }
  | { type: "data"; payload: string }
  | { type: "control"; state: "saturated" | "drained" }
  | { type: "pair-request"; request: unknown; code: unknown }
  | { type: "probe"; nonce: unknown }
  | {
      type: "revoke";
      deviceId: unknown;
      timestamp: unknown;
      signature: unknown;
    };

const isFlowControl = (
  value: unknown,
): value is { state: "saturated" | "drained" } =>
  typeof value === "object" &&
  value !== null &&
  (value as { __zcodeRpcControl?: unknown }).__zcodeRpcControl ===
    "connection-flow-v1" &&
  ((value as { state?: unknown }).state === "saturated" ||
    (value as { state?: unknown }).state === "drained");

interface ActivePeer {
  closed?: boolean;
  deviceId: PairedDeviceId;
  /** 接入会话标识；接入与离线通知用同一个值，调用方可据此对上同一条连接。 */
  sessionId: string;
  socket: ByteStream;
  session: PairedDevicePeerSession;
  port: MessagePortMain | undefined;
  mobile?: { acceptPayload(value: unknown): void; dispose(): Promise<void> };
}

export interface InboundAcceptorDependencies {
  /** 仅在目录公钥和手机v2签名验证后调用；未装配时拒绝手机接入。 */
  onMobileSession?: (params: {
    deviceId: PairedDeviceId;
    sessionId: string;
    send(value: unknown): boolean;
  }) => Promise<{
    acceptPayload(value: unknown): void;
    dispose(): Promise<void>;
  }>;

  identity: () => Promise<PairedDeviceIdentity>;
  /** 公钥与授权来自同一份Main目录记录；未配对或已撤销返回undefined。 */
  resolvePeerRecord: (
    deviceId: PairedDeviceId,
  ) => Promise<PairedDeviceRecord | undefined>;
  /** 稳定邀请码的持久事实源由 Main 凭据存储负责。 */
  isPairingTokenValid: (token: string, deviceId: string) => Promise<boolean>;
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
  /** 对端经 LAN 撤销且本机记录删除后触发（record 是被删记录）；用于向本机 Window Host 传播撤销。 */
  onPeerRevoked?: (record: PairedDeviceRecord) => void | Promise<void>;
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  };
}

const HANDSHAKE_TIMEOUT_MS = 15_000;
/** 等待本机用户批准配对的时限；超时关闭连接，发起方会收到 rejected。 */
const PAIRING_APPROVAL_TIMEOUT_MS = 60_000;

/**
 * 目标端入站入口：接收控制端连接 → 设备签名握手 → 请求主窗口 Host 挂 paired-device attachment
 * → 在密文流与 MessagePort 之间双向转发。本模块不读取任何 RPC 载荷明文以外的业务语义。
 */
export function startInboundPairedDeviceAcceptor(
  dependencies: InboundAcceptorDependencies,
): PairedDeviceInboundAcceptor {
  let server: ReturnType<typeof createServer> | undefined;
  let listeningPort = 0;
  // 按 deviceId 隔离并发桌面控制端，不设连接数量上限；仅同 deviceId 重连时替换旧连接。
  const desktopPeers = new Map<PairedDeviceId, ActivePeer>();
  const candidates = new Map<PairedDeviceId, ActivePeer>();
  const mobilePeers = new Set<ActivePeer>();
  const admissionEpochs = new Map<string, number>();
  let nextSessionId = 0;
  const listeners = new Set<(peer: PairedDeviceInboundPeer) => void>();
  const detachedListeners = new Set<(peer: PairedDeviceInboundPeer) => void>();
  const pendingPairings = new Map<
    string,
    { socket: ByteStream; resolve(accept: boolean): Promise<boolean> }
  >();

  const closePeer = (peer: ActivePeer | undefined, reason: string) => {
    if (!peer || peer.closed) return;
    peer.closed = true;
    // 只有真正接入过的对端才算「离线」：握手阶段失败的连接从未对外可见。
    const wasAttached =
      desktopPeers.get(peer.deviceId) === peer || mobilePeers.has(peer);
    if (desktopPeers.get(peer.deviceId) === peer) {
      desktopPeers.delete(peer.deviceId);
    }
    if (candidates.get(peer.deviceId) === peer) candidates.delete(peer.deviceId);
    mobilePeers.delete(peer);
    if (wasAttached) {
      for (const listener of detachedListeners) {
        listener({ deviceId: peer.deviceId, sessionId: peer.sessionId });
      }
    }
    const notifyMobileRevoke =
      reason === "revoked" && peer.mobile !== undefined;
    if (notifyMobileRevoke) {
      try {
        // 撤销不能伪装普通断线；使用当前已认证密文通道，重放由会话counter拒绝。
        peer.socket.write(
          encodeFrame({
            type: "data",
            payload: peer.session.seal(
              Buffer.from(
                JSON.stringify(
                  mobileDeviceSessionRevokedSchema.parse({
                    zcode_type: "paired-device-session-revoked",
                  }),
                ),
                "utf8",
              ),
            ),
          }),
        );
      } catch {
        peer.socket.destroy();
      }
    }
    if (peer.mobile) {
      void peer.mobile
        .dispose()
        .catch(() =>
          dependencies.logger.warn("[paired-devices] mobile cleanup failed"),
        );
      peer.mobile = undefined;
    }
    try {
      peer.port?.close();
    } catch {
      // 端口可能已随 Host 关闭；无事可做。
    }
    if (notifyMobileRevoke && !peer.socket.destroyed) peer.socket.end();
    else peer.socket.destroy();
    dependencies.logger.info(
      `[paired-devices] peer detached device=${peer.deviceId} reason=${reason}`,
    );
  };

  const handleConnection = (
    socket: ByteStream, transport: "lan" | "relay" | "p2p",
    expectedDeviceId?: PairedDeviceId, onAuthenticated?: () => void,
  ) => {
    socket.setNoDelay();
    const sessionId = `paired-inbound-${++nextSessionId}`;
    let peer: ActivePeer | undefined;
    const handshakeTimer = setTimeout(() => {
      if (!peer || candidates.get(peer.deviceId) === peer) {
        dependencies.logger.warn(
          `[paired-devices] handshake timeout session=${sessionId}`,
        );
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
      // 握手完成前（peer 尚未建立）的拒绝把原因回传给发起端，然后半关闭让帧先发出去。
      // Bug 原因（2026-12-20 实测，docs/paired-devices §7.3）：此前一律直接 destroy、不写任何字节，
      // 发起端等不到 hello，只能看到握手超时后回落中继的结果，把明确的拒绝当成瞬时故障无限重试。
      // 只回传清单内的七类「重试结果恒定」的拒绝；内部错误仍直接关流，不泄露状态。
      // 这里不经过 closePeer：它会对占位 peer 调 socket.destroy()，帧就发不出去了。
      if (!peer) {
        const reason = helloRejectReasonForError(error);
        if (reason) {
          try {
            socket.write(
              encodeFrame(
                deviceSessionHelloRejectFrameSchema.parse({ type: "hello-reject", reason }),
              ),
            );
            socket.end();
            return;
          } catch {
            // 写帧失败（对端已先关）时落到下面的 destroy。
          }
        }
      }
      closePeer(
        peer ?? {
          deviceId: "" as PairedDeviceId,
          sessionId,
          socket,
          session: undefined as never,
          port: undefined,
        },
        "error",
      );
      socket.destroy();
    };

    const handleFrame = async (raw: unknown): Promise<void> => {
      if (peer?.closed) return;
      const frame = raw as TransportFrame;
      try {
        if (!peer && frame.type === "probe") {
          // 周期探测（docs/paired-devices §4「周期探测与切换」）：发起端每 5 分钟对三种承载各发一帧，
          // 用来证明该承载可达并测往返。只回显 nonce，不 attach、不认证、不改任何状态，回完即半关闭；
          // 否则每次探测都会在目标端建一个 attachment，入端列表随探测抖动。未认证回显是已知边界：
          // 只回显调用方自己给的值、不泄露状态。旧发起端不会发该帧，不受影响。
          clearTimeout(handshakeTimer);
          if (typeof frame.nonce !== "string" || frame.nonce.length < 8 || frame.nonce.length > 80)
            throw new Error("paired-device.handshake.malformed");
          socket.write(encodeFrame({ type: "probe-ack", nonce: frame.nonce }));
          socket.end();
          return;
        }
        if (!peer && frame.type === "revoke") {
          // 撤销不需要会话：对端用配对时记录的设备私钥签名，验签通过即删除其记录。
          const removed = await handleIncomingRevoke(frame, dependencies.onPeerRevoked);
          socket.write(encodeFrame({ type: "revoke-result", removed }));
          socket.end();
          return;
        }
        if (!peer && frame.type === "pair-request") {
          // 配对批准另有 60 秒时限，不能被会话握手的 15 秒计时提前中断。
          clearTimeout(handshakeTimer);
          await handlePairRequest(
            { request: frame.request, code: frame.code },
            socket,
          );
          return;
        }
        if (!peer) {
          if (frame.type !== "hello")
            throw new Error("paired-device.handshake.expectedHello");
          peer = await attachPeer(frame.hello, sessionId, socket, frame.waitForHost === true);
          return;
        }
        if (candidates.get(peer.deviceId) === peer)
          throw new Error("paired-device.handshake.expectedHello");
        if (frame.type === "control") {
          // MessagePort 的流控控制对象原样转给 Host，不解析也不改变语义。
          peer.port?.postMessage({
            __zcodeRpcControl: "connection-flow-v1",
            state: frame.state,
          });
          return;
        }
        if (frame.type !== "data")
          throw new Error("paired-device.session.expectedData");
        const plaintext = peer.session.open(frame.payload);
        // Host 侧端口包装只接受 Uint8Array（`e.data instanceof Uint8Array`）；用 Uint8Array.from
        // 复制出一段独立内存，不携带 Buffer 的池视图。
        if (peer.mobile) {
          const payload = JSON.parse(plaintext.toString("utf8"));
          if (payload?.zcode_type === "paired-device-session-ping") {
            // 静默丢包不会触发Socket EOF，手机保活必须在连接边界应答，不能轮询Host业务。
            const ping = mobileDeviceSessionPingSchema.parse(payload);
            socket.write(
              encodeFrame({
                type: "data",
                payload: peer.session.seal(
                  Buffer.from(
                    JSON.stringify(
                      mobileDeviceSessionPongSchema.parse({
                        zcode_type: "paired-device-session-pong",
                        nonce: ping.nonce,
                      }),
                    ),
                    "utf8",
                  ),
                ),
              }),
            );
          } else peer.mobile.acceptPayload(payload);
        } else peer.port?.postMessage(Uint8Array.from(plaintext));
      } catch (error) {
        fail(error);
      }
    };
    let incoming = Promise.resolve();
    let queuedBytes = 0;
    const decoder = createFrameDecoder((raw) => {
      const bytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
      if (queuedBytes + bytes > 32 * 1024 * 1024) {
        fail(new Error("paired-device.receiveQueueOverflow"));
        return;
      }
      queuedBytes += bytes;
      // 解码回调不能并发跨越await握手；否则首批业务帧会再次被当成hello。
      incoming = incoming
        .then(async () => {
          try {
            if (!socket.destroyed) await handleFrame(raw);
          } finally {
            queuedBytes -= bytes;
          }
        })
        .catch(fail);
    });

    // 定义在 handleConnection 闭包内：需要共用 fail / handshakeTimer / peer。
    async function attachPeer(
      rawHello: unknown,
      sessionId: string,
      socket: ByteStream,
      waitForHost: boolean,
    ): Promise<ActivePeer> {
      const identity = await dependencies.identity();
      const hello = rawHello as { deviceId?: unknown };
      if (typeof hello?.deviceId !== "string")
        throw new Error("paired-device.handshake.malformed");
      const deviceId = hello.deviceId as PairedDeviceId;
      if (expectedDeviceId && deviceId !== expectedDeviceId) throw new Error("paired-device.handshake.identityMismatch");
      const admissionEpoch = admissionEpochs.get(deviceId) ?? 0;
      const peerRecord = await dependencies.resolvePeerRecord(deviceId);
      if ((admissionEpochs.get(deviceId) ?? 0) !== admissionEpoch)
        throw new Error("paired-device.handshake.revoked");
      if (!peerRecord) throw new Error("paired-device.handshake.notPaired");
      const protocolVersion = (rawHello as { protocolVersion?: unknown })
        .protocolVersion;
      // controller 角色由已批准的签名公钥记录决定，v1 不得先创建桌面 Host attachment。
      if (peerRecord.clientRole === "controller" && protocolVersion !== 2)
        throw new Error("paired-device.controller.desktopAttachmentDenied");
      // v2 是手机受限协议；没有显式批准的 controller 角色也不能以旧手机身份接入。
      if (protocolVersion === 2 && peerRecord.clientRole !== "controller")
        throw new Error("paired-device.mobile.roleRequired");
      if ((rawHello as { protocolVersion?: unknown }).protocolVersion === 2) {
        if (!dependencies.onMobileSession)
          throw new Error("paired-device.mobileUnavailable");
        const own = createMobileDeviceSessionHandshake({
          identity,
          peerDeviceId: deviceId,
        });
        const session = completeMobileDeviceSession({
          identity,
          peer: { deviceId, publicKey: peerRecord.publicKey },
          own,
          peerHello: rawHello,
        });
        const next: ActivePeer = { deviceId, sessionId, socket, session, port: undefined };
        // 手机只进入Web app payload调度，不能继承桌面受信Host中继端口。
        next.mobile = await dependencies.onMobileSession({
          deviceId,
          sessionId,
          send(value) {
            if (socket.destroyed || !mobilePeers.has(next)) return false;
            socket.write(
              encodeFrame({
                type: "data",
                payload: session.seal(
                  Buffer.from(JSON.stringify(value), "utf8"),
                ),
              }),
            );
            return true;
          },
        });
        if (
          socket.destroyed ||
          (admissionEpochs.get(deviceId) ?? 0) !== admissionEpoch
        ) {
          await next.mobile.dispose();
          throw new Error("paired-device.stream.closed");
        }
        mobilePeers.add(next);
        clearTimeout(handshakeTimer);
        socket.write(encodeFrame({ type: "hello", hello: own.hello })); onAuthenticated?.();
        // 地址通告（docs/paired-devices §4「局域网地址是候选，不是事实」）：握手完成后把本机
        // 当前的可达地址告诉手机，它下一次连接就能先试局域网。
        const endpointsFrame = createMobileSessionEndpointsFrame(session, listeningPort);
        if (endpointsFrame) socket.write(endpointsFrame);
        // 与桌面 v1 分支一致地对外宣告接入。此前只有 v1 触发，手机连入后订阅方收不到任何
        // 状态变化，设置页因此把正在使用的手机显示成「未连接」（docs/paired-devices §6.2）。
        dependencies.logger.info(
          `[paired-devices] peer attached device=${deviceId} session=${sessionId} role=controller transport=${transport}`,
        );
        for (const listener of listeners) listener({ deviceId, sessionId });
        return next;
      }
      const own = createDeviceSessionHandshake({
        identity,
        peerDeviceId: deviceId,
      });
      const session = completeDeviceSession({
        identity,
        peer: { deviceId, publicKey: peerRecord.publicKey },
        own,
        peerHello: rawHello,
      });
      const hostProcess = dependencies.getPrimaryHostProcess();
      if (!hostProcess) throw new Error("paired-device.hostUnavailable");
      if (
        socket.destroyed ||
        (admissionEpochs.get(deviceId) ?? 0) !== admissionEpoch
      ) {
        throw new Error("paired-device.stream.closed");
      }

      // 旧连接保留到候选 Host 发出初始化帧，避免端口尚未就绪就踢掉健康连接。
      closePeer(candidates.get(deviceId), "candidate-replaced");
      const { port1, port2 } = new MessageChannelMain();
      // MessagePortMain 不会因为添加 message 监听而自动开始投递；不 start 则 Host 发来的
      // RPC 初始化消息一直排队，对端客户端也因收不到初始化而永不发请求，整条链路静默挂起。
      port1.start();
      const next: ActivePeer = { deviceId, sessionId, socket, session, port: port1 };
      candidates.set(deviceId, next);
      peer = next;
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
      const publish = () => {
        if (next.closed || socket.destroyed || candidates.get(deviceId) !== next) return;
        clearTimeout(handshakeTimer);
        socket.write(encodeFrame({ type: "hello", hello: own.hello }));
        if (socket.destroyed || next.closed) return;
        candidates.delete(deviceId);
        closePeer(desktopPeers.get(deviceId), "superseded");
        desktopPeers.set(deviceId, next);
        onAuthenticated?.();
        dependencies.logger.info(
          `[paired-devices] peer attached device=${deviceId} session=${sessionId} transport=${transport}`,
        );
        for (const listener of listeners) listener({ deviceId, sessionId });
      };
      port1.on("message", (event) => {
        if (candidates.get(deviceId) === next) {
          if (!(event.data instanceof Uint8Array)) return;
          try {
            publish();
          } catch (error) {
            fail(error);
            return;
          }
        }
        if (
          desktopPeers.get(deviceId) !== next ||
          next.closed ||
          socket.destroyed
        )
          return;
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
      if (!waitForHost) publish();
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

  /** 为持久邀请码提供本机地址和监听端口；稳定令牌由 Main 从系统凭据提供。 */
  async function createPairingCode(token: string): Promise<PersistentLanPairingCodePayload> {
    if (!server || !listeningPort)
      throw new Error("paired-device.acceptorNotStarted");
    const identity = await dependencies.identity();
    const hosts = lanEndpointCandidates();
    return {
      v: 3,
      deviceId: identity.deviceId,
      hosts: hosts.length > 0 ? hosts.slice(0, 8) : ["127.0.0.1"],
      port: listeningPort,
      token,
    };
  }

  /** 收到未配对设备申请：验证签名及邀请码后交给本机用户裁决，期间保持这条连接。 */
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
    const valid = verifyDeviceMessage(
      request.requester.publicKey,
      pairingRequestSigningPayload(request.requester),
      request.signature,
    );
    if (!valid) throw new Error("paired-device.pair.badSignature");
    if (
      !isPairedDeviceProductCompatible(ZCODE_PRODUCT_ID, request.requester.productId)
    ) {
      // 方案 §4.7：产品归属不同（或焚诀端遇到无 productId 的旧端）不进入用户裁决，直接拒绝。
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
    if (
      request.requester.platform === "android" &&
      !request.requester.clientRole
    ) {
      // 旧手机配对没有签名角色；阻止新桌面把它落成可走v1的legacy主机身份。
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
    // 带配对码：稳定令牌需与本机设备及凭据存储一致；每次申请仍需用户批准。
    // 不带码（局域网发现发起）：进入用户裁决，由本机用户决定是否配对。
    let codeValid = code === undefined;
    if (code) {
      const issued = await dependencies.isPairingTokenValid(
        code.token,
        code.deviceId,
      );
      codeValid = issued && (code.v === 3 || code.expiresAt > Date.now());
    }
    if (!codeValid) {
      dependencies.logger.warn(
        `[paired-devices] pair request rejected: invalid pairing code device=${request.requester.deviceId}`,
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
    const existingRecord = await dependencies.resolvePeerRecord(
      request.requester.deviceId,
    );
    if (
      existingRecord &&
      existingRecord.clientRole !== request.requester.clientRole
    ) {
      dependencies.logger.warn(
        `[paired-devices] pair request rejected: role change requires revoke and re-pair device=${request.requester.deviceId}`,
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
    let completeApproval!: (accepted: boolean) => void;
    const committed = new Promise<boolean>((resolve) => {
      completeApproval = resolve;
    });
    const outcome = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(
        () => resolve(false),
        PAIRING_APPROVAL_TIMEOUT_MS,
      );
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
    const accepted = outcome || Boolean(existingRecord);
    try {
      if (accepted && !existingRecord) {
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
                    productId: identity.productId ?? ZCODE_PRODUCT_ID,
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
      server = createServer((socket) => handleConnection(socket, "lan"));
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(dependencies.port ?? 0, "0.0.0.0", () => {
          server!.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      listeningPort = typeof address === "object" && address ? address.port : 0;
      dependencies.logger.info(
        `[paired-devices] inbound acceptor listening port=${listeningPort}`,
      );
      return { port: listeningPort };
    },
    createPairingCode,
    /** 经中枢殿中继打开的入站字节流：与局域网 TCP 连接走同一套握手与转发逻辑。 */
    handleRelayStream(stream: ByteStream) {
      handleConnection(stream, "relay");
    },
    handleP2PStream(stream: ByteStream, sourceDeviceId: PairedDeviceId, onAuthenticated: () => void) {
      handleConnection(stream, "p2p", sourceDeviceId, onAuthenticated);
    },
    disconnectDevice(deviceId: string) {
      // 拒绝撤销前已开始、await后才完成的桌面/手机attachment，防止迟到连接重新发布。
      admissionEpochs.set(deviceId, (admissionEpochs.get(deviceId) ?? 0) + 1);
      closePeer(candidates.get(deviceId as PairedDeviceId), "revoked");
      closePeer(desktopPeers.get(deviceId as PairedDeviceId), "revoked");
      for (const mobile of mobilePeers) {
        if (mobile.deviceId === deviceId) closePeer(mobile, "revoked");
      }
    },
    async stop() {
      const current = server;
      server = undefined;
      listeningPort = 0;
      for (const [pairRequestId, pending] of Array.from(pendingPairings)) {
        pendingPairings.delete(pairRequestId);
        pending.socket.destroy();
      }
      for (const candidate of candidates.values()) closePeer(candidate, "acceptor-stopped");
      for (const desktop of Array.from(desktopPeers.values())) {
        closePeer(desktop, "acceptor-stopped");
      }
      for (const mobile of Array.from(mobilePeers)) {
        closePeer(mobile, "acceptor-stopped");
      }
      if (!current) return;
      await new Promise<void>((resolve) => current.close(() => resolve()));
    },
    onPeerDetached(listener) {
      detachedListeners.add(listener);
      return () => detachedListeners.delete(listener);
    },
    listPeers() {
      return [...desktopPeers.values(), ...mobilePeers].map((peer) => ({
        deviceId: peer.deviceId,
        sessionId: peer.sessionId,
      }));
    },
    onPeerAttached(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
