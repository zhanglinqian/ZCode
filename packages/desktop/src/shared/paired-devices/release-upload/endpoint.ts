import type { PairedDeviceId, PairedDeviceRecord } from "@zcode/shared/paired-devices";
import { Socket as UdpSocket } from "node:dgram";
import { isIPv4, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import type { RTCPeerConnection } from "werift";
import { PairedDeviceP2pError, type PairedDeviceP2pByteStream } from "../p2p/index.js";
import { authenticateReleaseUploadStream } from "./authenticate.js";
import { createReleaseUploadProxy, type ReleaseUploadProxy } from "./connectProxy.js";
import {
  createReleaseUploadCreditStream,
  ReleaseUploadCreditError,
  type ReleaseUploadCreditStream,
} from "./creditStream.js";
import { monitorReleaseUploadRoute, type VerifyReleaseUploadRoute } from "./directRoute.js";
import { createReleaseUploadLease, type ReleaseUploadLease } from "./lease.js";
import {
  createReleaseUploadNegotiator,
  type ReleaseUploadNegotiatorDependencies,
} from "./negotiation.js";
import { verifyReleaseUploadPhysicalSource, verifyReleaseUploadPlatformRoute } from "./platformRoute.js";
import { attachReleaseUploadTunnel, openReleasePublisherSocket } from "./tunnel.js";

/** gap-ack 策略的实例级计数快照（werift 补丁 `sctpGapAckStats()`）。 */
export interface ReleaseUploadGapAckStats {
  enabled: boolean;
  delayMs: number;
  maxTsns: number;
  gapsDelayed: number;
  gapsFilled: number;
  gapsExpired: number;
  chunksDelayed: number;
}

/** 一条上传连接结束时的单条遥测摘要；接收端带 gapAck，发送端带 sender 采样。 */
export interface ReleaseUploadTelemetry {
  role: "main" | "host";
  durationMs: number;
  dataBytes: number;
  gapAck?: ReleaseUploadGapAckStats;
  sender?: {
    cwndMin: number;
    cwndMax: number;
    cwndLast: number;
    cwndDrops: number;
    retransmitCountLast: number;
    samples: number;
  };
}

export interface ReleaseUploadEndpointOptions extends Omit<
  ReleaseUploadNegotiatorDependencies,
  "createStream" | "onIncomingStream" | "authorizeIncoming" | "getLocalDeviceId" | "resolveSourceIPv4"
> {
  getIdentity(): Promise<{
    deviceId: PairedDeviceId;
    privateKey: string;
    productId?: "zcode" | "fenjue";
  }>;
  interfaceName: string;
  receiveUploads: boolean;
  enableSctpGapAckDelay?: boolean;
  /** gap-ack 豁免窗口预算；默认 5ms/128 TSN（werift 补丁下限 1/1，上限 120ms/4096 TSN）。 */
  gapAckDelayMs?: number;
  gapAckMaxTsns?: number;
  /** 每条上传连接结束时的遥测回调；只读采样，不改变传输行为。 */
  onTelemetry?: (telemetry: ReleaseUploadTelemetry) => void;
  tuneUploadSocket?: boolean;
  verifyRoute?: VerifyReleaseUploadRoute;
  verifyPhysicalSource?: typeof verifyReleaseUploadPhysicalSource;
}

export interface ReleaseUploadRun {
  runId: string;
  peerDeviceId: PairedDeviceId;
  expiresAt: number;
  privateDirectory: string;
}

// 行渊实测上传突发流量使当前 UDP socket 出现 RcvbufErrors，独立上传连接单独扩容。
function tuneUploadSocket(connection: RTCPeerConnection) {
  const protocol = connection.sctpTransport?.dtlsTransport.iceTransport.connection.nominated?.protocol;
  if (!protocol || !("transport" in protocol)) return;
  const transport = protocol.transport;
  if (!transport || typeof transport !== "object" || !("socket" in transport)) return;
  const socket = transport.socket;
  if (!(socket instanceof UdpSocket)) return;
  const target = 2 * 1024 * 1024;
  const previous = socket.getRecvBufferSize();
  if (previous >= target) return;
  try {
    socket.setRecvBufferSize(target);
  } catch (error) {
    // 系统可能限制单个 socket 的接收缓存，保留可用的原始设置。
    if (socket.getRecvBufferSize() < previous) throw error;
  }
  if (socket.getRecvBufferSize() < previous) throw new Error("release-upload.receiveBufferReduced");
}

interface ActiveRun {
  run: ReleaseUploadRun;
  lease: ReleaseUploadLease;
  proxy?: ReleaseUploadProxy;
}

function classifyFailure(error: unknown): "terminal" | "connectivity" {
  if (error instanceof PairedDeviceP2pError || error instanceof ReleaseUploadCreditError) {
    return error.terminal ? "terminal" : "connectivity";
  }
  if (
    error instanceof Error &&
    ([
      "release-upload.tunnelIdle",
      "release-upload.tunnelClosed",
      "release-upload.dataChannelClosed",
      "release-upload.directRouteUnverified",
      "release-upload.directRouteChanged",
      "release-upload.nonDirectCandidatePair",
      "release-upload.sourceInterfaceChanged",
    ].includes(error.message) ||
      ["ECONNRESET", "ETIMEDOUT", "EPIPE"].includes(String((error as NodeJS.ErrnoException).code)))
  )
    return "connectivity";
  return "terminal";
}

export function createReleaseUploadEndpoint(options: ReleaseUploadEndpointOptions) {
  const connections = new WeakMap<
    PairedDeviceP2pByteStream,
    { stream: ReleaseUploadCreditStream; connection: RTCPeerConnection }
  >();
  let disposed = false;
  let activeRun: ActiveRun | undefined;
  const negotiator = createReleaseUploadNegotiator({
    ...options,
    async getLocalDeviceId() {
      return (await options.getIdentity()).deviceId;
    },
    async resolveSourceIPv4() {
      const { interfaceName } = options;
      const addresses = networkInterfaces()[interfaceName]?.filter(
        ({ address, internal }) =>
          !internal && isIPv4(address) && address !== "0.0.0.0" && !address.startsWith("10.9.0."),
      );
      const source = addresses?.[0];
      if (source && addresses?.length === 1) {
        const verify = options.verifyPhysicalSource ?? verifyReleaseUploadPhysicalSource;
        const signal = AbortSignal.timeout(250);
        if ((await verify(interfaceName, source.address, signal)) && !signal.aborted)
          return source.address;
      }
      throw new PairedDeviceP2pError("release-upload.sourceInterfaceChanged", false);
    },
    authorizeIncoming: () => (options.receiveUploads ? "allow" : "unsupported"),
    createStream(channel, connection, onClose) {
      const stream = createReleaseUploadCreditStream(channel, onClose);
      connections.set(stream, { stream, connection });
      return stream;
    },
    onIncomingStream(stream, peerDeviceId, markAuthenticated) {
      void accept(stream, peerDeviceId, markAuthenticated);
    },
  });

  async function currentPeer(
    peerDeviceId: PairedDeviceId,
    expectedKey?: string,
  ): Promise<PairedDeviceRecord> {
    const peer = await options.resolvePeer(peerDeviceId);
    if (
      disposed ||
      !peer ||
      peer.clientRole === "controller" ||
      peer.platform === "android" ||
      (peer.productId ?? options.pairedDeviceProductId) !== options.pairedDeviceProductId ||
      (expectedKey !== undefined && expectedKey !== peer.publicKey)
    ) {
      throw new PairedDeviceP2pError("release-upload.pairingChanged", true);
    }
    return peer;
  }

  async function watch(
    bytes: PairedDeviceP2pByteStream,
    signal: AbortSignal,
    onLost: (error: Error) => void,
  ) {
    const route = connections.get(bytes);
    if (!route) throw new Error("release-upload.connectionUnavailable");
    const stop = await monitorReleaseUploadRoute({
      connection: route.connection,
      interfaceName: options.interfaceName,
      signal,
      verifyRoute: options.verifyRoute ?? verifyReleaseUploadPlatformRoute,
      onLost,
    });
    if (bytes.destroyed) {
      stop();
      throw new Error("release-upload.dataChannelClosed");
    }
    bytes.once("close", stop);
    if (options.tuneUploadSocket) tuneUploadSocket(route.connection);
    return route.stream;
  }

  async function accept(
    bytes: PairedDeviceP2pByteStream,
    peerDeviceId: PairedDeviceId,
    markAuthenticated: () => void,
  ) {
    const lifetime = new AbortController();
    const abort = () => lifetime.abort();
    bytes.once("close", abort);
    const startedAt = performance.now();
    let upstream: Socket | undefined;
    let dataStream: ReleaseUploadCreditStream | undefined;
    try {
      if (!options.receiveUploads) throw new Error("release-upload.disabled");
      const peer = await currentPeer(peerDeviceId);
      const identity = await options.getIdentity();
      const result = await authenticateReleaseUploadStream({
        stream: bytes,
        role: "responder",
        identity,
        peer,
        signal: lifetime.signal,
        markAuthenticated,
        async beforeReady(signal) {
          dataStream = await watch(bytes, lifetime.signal, (error) => bytes.destroy(error));
          await currentPeer(peerDeviceId, peer.publicKey);
          const readySignal = AbortSignal.any([signal, lifetime.signal]);
          upstream = await openReleasePublisherSocket(readySignal);
          readySignal.throwIfAborted();
          if (options.enableSctpGapAckDelay) {
            const sctp = connections.get(bytes)?.connection.sctpTransport?.sctp;
            if (!sctp) throw new Error("release-upload.connectionUnavailable");
            // 短时乱序会让 SCTP 反复减窗，仅给当前已授权上传的缺口补齐时间；
            // 窗口预算可调（2027-01-02：发布上传的乱序深度常超 5ms/128，实测 0.4MiB/s）。
            sctp.enableGapAckDelay(options.gapAckDelayMs ?? 5, options.gapAckMaxTsns ?? 128);
          }
        },
      });
      if (!upstream || !dataStream || result.head.length)
        throw new Error("release-upload.unexpectedData");
      attachReleaseUploadTunnel(upstream, dataStream, Buffer.alloc(0), () => {});
    } catch {
      upstream?.destroy();
      bytes.destroy();
      abort();
    } finally {
      // 连接结束（无论成败）都输出一条只读遥测，供跨轮对比乱序/减窗证据。
      const sctp = connections.get(bytes)?.connection.sctpTransport?.sctp as
        | { sctpGapAckStats?: () => ReleaseUploadGapAckStats }
        | undefined;
      const gapAck = typeof sctp?.sctpGapAckStats === "function" ? sctp.sctpGapAckStats() : undefined;
      const dataBytes =
        (dataStream as unknown as { receivedBytes?: number } | undefined)?.receivedBytes ?? 0;
      options.onTelemetry?.({
        role: "main",
        durationMs: performance.now() - startedAt,
        dataBytes,
        ...(gapAck ? { gapAck } : {}),
      });
    }
  }

  async function openTunnel(
    peerDeviceId: PairedDeviceId,
    signal: AbortSignal,
    reportFailure: (error: Error) => void,
  ) {
    const peer = await currentPeer(peerDeviceId);
    const identity = await options.getIdentity();
    const established = await negotiator.connect(peerDeviceId, signal);
    try {
      const bytes = established.stream;
      const result = await authenticateReleaseUploadStream({
        stream: bytes,
        role: "initiator",
        identity,
        peer,
        signal,
        markAuthenticated: established.markAuthenticated,
      });
      if (result.head.length) throw new Error("release-upload.unexpectedData");
      const dataStream = await watch(bytes, signal, (error) => {
        reportFailure(error);
        bytes.destroy(error);
      });
      await currentPeer(peerDeviceId, peer.publicKey);
      signal.throwIfAborted();
      // 发送端每秒采样一次 cwnd / 重传队列（只读）：窗口下降次数近似乱序触发的减窗事件。
      const startedAt = performance.now();
      const sctp = connections.get(bytes)?.connection.sctpTransport?.sctp as
        | { cwnd?: number; retransmitCount?: number }
        | undefined;
      let cwndDrops = 0;
      let cwndLast = 0;
      let cwndMin = Number.POSITIVE_INFINITY;
      let cwndMax = 0;
      let samples = 0;
      const sampler = sctp
        ? setInterval(() => {
            const cwnd = sctp.cwnd;
            if (typeof cwnd !== "number") return;
            if (cwndLast > 0 && cwnd < cwndLast) cwndDrops++;
            cwndMin = Math.min(cwndMin, cwnd);
            cwndMax = Math.max(cwndMax, cwnd);
            cwndLast = cwnd;
            samples++;
          }, 1000)
        : undefined;
      sampler?.unref?.();
      bytes.once("close", () => {
        if (sampler) clearInterval(sampler);
        const sentBytes =
          (dataStream as unknown as { sentBytes?: number } | undefined)?.sentBytes ?? 0;
        options.onTelemetry?.({
          role: "host",
          durationMs: performance.now() - startedAt,
          dataBytes: sentBytes,
          ...(sctp && samples > 0
            ? {
                sender: {
                  cwndMin,
                  cwndMax,
                  cwndLast,
                  cwndDrops,
                  retransmitCountLast:
                    typeof sctp.retransmitCount === "number" ? sctp.retransmitCount : 0,
                  samples,
                },
              }
            : {}),
        });
      });
      return (socket: Parameters<typeof attachReleaseUploadTunnel>[0], head: Buffer) =>
        attachReleaseUploadTunnel(socket, dataStream, head, reportFailure);
    } catch (error) {
      established.stream.destroy();
      throw error;
    }
  }

  return {
    handleCapability: negotiator.handleCapability,
    handleSignal: negotiator.handleSignal,
    handleError: negotiator.handleError,
    resetRelay: negotiator.resetRelay,
    revokePeer(peerDeviceId: PairedDeviceId) {
      negotiator.revokePeer(peerDeviceId);
      if (activeRun?.run.peerDeviceId === peerDeviceId) return activeRun.lease.revoke();
      return Promise.resolve();
    },
    async prepare(run: ReleaseUploadRun): Promise<string> {
      if (disposed || options.role !== "host" || activeRun)
        throw new Error("release-upload.unavailable");
      const lease = await createReleaseUploadLease({
        ...run,
        close() {
          owner.proxy?.close();
          if (activeRun === owner) activeRun = undefined;
        },
      });
      const owner: ActiveRun = { run, lease };
      // 等待 ACL 时可能已关闭 endpoint，或另一请求已取得租约。
      if (disposed || activeRun) {
        await lease.revoke();
        throw new Error("release-upload.unavailable");
      }
      activeRun = owner;
      try {
        await currentPeer(run.peerDeviceId);
        const proxy = await createReleaseUploadProxy({
          runId: run.runId,
          capability: lease.getConnectCapability(),
          signal: lease.signal,
          isLeaseCurrent: lease.isCurrent,
          classifyFailure,
          openTunnel: (signal) =>
            openTunnel(run.peerDeviceId, signal, (error) => owner.proxy?.reportFailure(error)),
        });
        owner.proxy = proxy;
        return await lease.publish(proxy.endpoint);
      } catch (error) {
        await lease.revoke();
        throw error;
      }
    },
    async renew(runId: string): Promise<void> {
      if (!activeRun) throw new Error("release-upload.leaseUnavailable");
      await activeRun.lease.renew(runId);
    },
    async stop(runId: string): Promise<void> {
      await activeRun?.lease.stop(runId);
    },
    async dispose(): Promise<void> {
      disposed = true;
      negotiator.dispose();
      await activeRun?.lease.revoke();
    },
  };
}

export type ReleaseUploadEndpoint = ReturnType<typeof createReleaseUploadEndpoint>;
