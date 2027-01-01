/**
 * Main 侧配对服务：把入口里内联的配对逻辑收进所属模块（四端互联方案 §6.1 第一步）。
 *
 * 本文件是 acceptor、监听端口、局域网发现、Main 角色中继客户端、长期邀请码凭据与入站审批队列的
 * 唯一所有者；入口只负责构造、挂载与释放。抽取时只挪位置、不改行为：取主窗口的既有口径
 * （三种，见方案 §8.4 D2）原样保留；此后逐项修复的缺陷在对应位置注明，未修的记在方案 §8.4。
 *
 * 前置/后置与幂等性：
 * - `mount` 只调用一次；沿用抽取前的时序，可在模块求值期执行（早于 `app.whenReady()`），
 *   无窗口时取不到 Host 的容错不变。
 * - 端口冲突时一次性回退到系统分配端口；仍失败只记录，不影响应用其余功能。
 * - `dispose` 幂等：停局域网发现、中继客户端与 acceptor。
 */
import { BrowserWindow, ipcMain } from "electron";
import type { UtilityProcess } from "electron";
import { randomBytes, randomUUID } from "node:crypto";
import { createCredentialService } from "@zcode/services/node";
import {
  HostMessageTypes,
  PlatformChannels,
  ZCODE_PRODUCT_FLAVOR,
  ZCODE_PRODUCT_ID,
  encodeUnifiedPairingCode,
  hostPairedDeviceRevokedResultResponseSchema,
  type PairedDeviceRecord,
  type PairingRequest,
} from "@zcode/shared";
import {
  createPairedDeviceStore,
  createRelayClient,
  getOrCreateDeviceIdentity,
  getPairedDeviceRelayUrl,
  renamePairedDevice,
  verifyDeviceMessage,
  requestPairedDevicePairing,
  revokePairedDevice,
  setPairedDeviceRelayUrl,
  type RelayClient,
} from "../../shared/paired-devices/index.js";
import { createLanDiscovery, type LanDiscovery } from "./lanDiscovery.js";
import { createReleaseUploadEndpoint, type ReleaseUploadEndpoint } from "../../shared/paired-devices/release-upload/index.js";
import { startInboundPairedDeviceAcceptor } from "./inboundAcceptor.js";
import type { InboundAcceptorDependencies } from "./inboundAcceptor.js";
import {
  PAIRED_DEVICE_RELAY_PRODUCT_ID,
  resolvePairedDeviceRecordProductId,
  type PairedDeviceId,
} from "@zcode/shared/paired-devices";
import type { PairedDeviceInboundAcceptor } from "./contract.js";
import {
  createSelfHostedStunUrl,
  createPairedDeviceP2pService,
  type PairedDeviceP2pService,
} from "../../shared/paired-devices/p2p/index.js";

export interface PairedDeviceServiceDependencies {
  /** 手机 v2 入站会话；留在入口实现（与官方远控共用窗口 Host attachment），经依赖注入交给服务。 */
  onMobileSession?: InboundAcceptorDependencies["onMobileSession"];
  /** 主窗口 Host 的定位方式；入站挂载沿用 BrowserWindow.getAllWindows()[0] 的既有口径。 */
  getPrimaryHostProcess: (webContentsId: number) => UtilityProcess | undefined;
  /** 本机存活 Window Host 列表；配对撤销只通知这些本机进程（docs/paired-devices §7.3.5）。 */
  getLocalHostProcesses: () => Iterable<UtilityProcess>;
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
}

export interface PairedDeviceService {
  /** 启动入站 acceptor（含端口回退）、局域网发现与 Main 角色中继客户端。IPC 在构造时注册。 */
  mount(): void;
  /** 应用退出时释放；幂等。 */
  dispose(): void;
}

export function createPairedDeviceService(
  deps: PairedDeviceServiceDependencies,
): PairedDeviceService {
  // 配对设备入站入口（多设备统一管理）。桌面端默认开启：没有它本机就不能被其他设备配对。
  // 固定端口让已配对的对端在重启后仍能直连；端口被占用时退回系统分配端口（配对码里会带实际端口）。
  // 焚诀用独立默认端口，避免与同机官方实例抢占同一端口后互相挤占（方案 §4.7）。
  const DEFAULT_PAIRED_DEVICE_PORT = ZCODE_PRODUCT_FLAVOR === "fenjue" ? 47311 : 47310;
  const pairedDeviceStore = createPairedDeviceStore();
  const pairedDeviceInviteCredentials = createCredentialService();
  const PAIRED_DEVICE_INVITE_KEY = "paired-devices:invite:v3";
  type StoredPairedDeviceInvite = { token: string; code: string };
  let inviteWriteChain: Promise<unknown> = Promise.resolve();
  async function readStoredPairedDeviceInvite(): Promise<StoredPairedDeviceInvite | null> {
    const values = await pairedDeviceInviteCredentials.loadMany([PAIRED_DEVICE_INVITE_KEY]);
    if (!values[PAIRED_DEVICE_INVITE_KEY]) return null;
    try {
      const value: unknown = JSON.parse(values[PAIRED_DEVICE_INVITE_KEY]!);
      if (typeof value === "object" && value !== null &&
        typeof (value as StoredPairedDeviceInvite).token === "string" &&
        typeof (value as StoredPairedDeviceInvite).code === "string") return value as StoredPairedDeviceInvite;
    } catch { /* 损坏凭据将触发新码生成 */ }
    return null;
  }
  const configuredPairedDevicePort = Number.parseInt(
    process.env["ZCODE_PAIRED_DEVICES_INBOUND_PORT"] ?? "",
    10,
  );
  /**
   * 入站对端（控制端连入本机）的在线状态只属于 acceptor。这里不缓存、不派生第二份状态：
   * 事件不带载荷，界面收到后用 ListPairedDeviceInboundPeers 读当前快照（docs/paired-devices §6.2）。
   */
  function broadcastPairedDeviceInboundPeersChanged(): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed())
        win.webContents.send(PlatformChannels.PairedDeviceInboundPeersChanged);
    }
  }

  const PAIRED_DEVICE_REVOKED_CONFIRM_TIMEOUT_MS = 5_000;

  function notifyLocalHostPairedDeviceRevoked(
    host: UtilityProcess,
    deviceId: PairedDeviceId,
    pairedAt: number,
  ): Promise<void> {
    if (!host.pid) return Promise.resolve();
    const requestId = randomUUID();
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        host.off("message", onMessage);
        host.off("exit", onExit);
        if (error) {
          deps.logger.warn(
            `[paired-devices] local host pid=${host.pid ?? "unknown"} did not confirm revocation device=${deviceId}`,
            error,
          );
        }
        resolve();
      };
      const onMessage = (raw: unknown) => {
        const parsed = hostPairedDeviceRevokedResultResponseSchema.safeParse(raw);
        if (
          !parsed.success ||
          parsed.data.requestId !== requestId ||
          parsed.data.deviceId !== deviceId
        ) {
          return;
        }
        finish();
      };
      const onExit = () =>
        finish(new Error("paired-device.hostExitedBeforeConfirm"));
      timer = setTimeout(
        () => finish(new Error("paired-device.hostConfirmTimeout")),
        PAIRED_DEVICE_REVOKED_CONFIRM_TIMEOUT_MS,
      );
      timer.unref?.();
      host.on("message", onMessage);
      host.once("exit", onExit);
      try {
        host.postMessage({
          type: HostMessageTypes.PairedDeviceRevoked,
          requestId,
          deviceId,
          pairedAt,
        });
      } catch (error) {
        finish(error);
      }
    });
  }

  async function notifyLocalHostsPairedDeviceRevoked(
    deviceId: PairedDeviceId,
    pairedAt: number,
  ): Promise<void> {
    // 只通知本机存活的 Window Host（入口注入 windowHostProcessMap），不涉及其它设备或远控连接。
    const hosts = [...deps.getLocalHostProcesses()];
    await Promise.all([
      releaseUpload?.revokePeer(deviceId),
      ...hosts.map((host) => notifyLocalHostPairedDeviceRevoked(host, deviceId, pairedAt)),
    ]);
  }

  function createPairedDeviceAcceptor(port: number): PairedDeviceInboundAcceptor {
    const acceptor = startInboundPairedDeviceAcceptor({
      // 手机 v2 会话依赖入口的手机会话管理，留在入口实现并注入（docs/paired-devices §7.3.1）。
      onMobileSession: deps.onMobileSession,
      identity: getOrCreateDeviceIdentity,
      resolvePeerRecord: pairedDeviceStore.resolveRecord,
      isPairingTokenValid: async (token, deviceId) => {
        const invite = await readStoredPairedDeviceInvite();
        if (!invite || invite.token !== token) return false;
        const identity = await getOrCreateDeviceIdentity();
        return identity.deviceId === deviceId;
      },
      savePeer: (record) =>
        pairedDeviceStore.upsert(record).then(() => {
          // 局域网配对不经中继：本机落库后向中继声明这条配对关系（docs/paired-devices §7.2）。
          syncPairedDeviceToRelay(record.deviceId);
        }),
      onPairingRequest: (pending) =>
        presentIncomingPairedDevicePairing(pending.request, pending.resolve),
      onPeerRevoked: (record) =>
        notifyLocalHostsPairedDeviceRevoked(record.deviceId, record.pairedAt),
      getPrimaryHostProcess: () => {
        const [primaryWindow] = BrowserWindow.getAllWindows();
        return primaryWindow
          ? deps.getPrimaryHostProcess(primaryWindow.webContents.id)
          : undefined;
      },
      port,
      logger: deps.logger,
    });
    acceptor.onPeerAttached(broadcastPairedDeviceInboundPeersChanged);
    acceptor.onPeerDetached(broadcastPairedDeviceInboundPeersChanged);
    return acceptor;
  }
  const pairedDeviceInboundAcceptor = createPairedDeviceAcceptor(
    Number.isInteger(configuredPairedDevicePort) && configuredPairedDevicePort > 0
      ? configuredPairedDevicePort
      : DEFAULT_PAIRED_DEVICE_PORT,
  );
  // 端口冲突回退后 acceptor 实例会更换，所有入口都经这个引用取当前实例。
  const pairedDeviceInboundAcceptorRef: { current: PairedDeviceInboundAcceptor } =
    {
      current: pairedDeviceInboundAcceptor,
    };
  let pairedDeviceInboundPortValue: number | null = null;
  // 等待用户裁决的配对申请；acceptor 的 60 秒超时会自行清理并关闭连接，这里只做幂等删除。
  const incomingPairingResolvers = new Map<
    string,
    (accept: boolean) => Promise<boolean>
  >();
  // 局域网发现：广播本机的直连端口，并跟踪已配对设备的当前地址（换网/换 IP 后直连仍然可用）。
  let pairedDeviceLanDiscovery: LanDiscovery | undefined;
  function startPairedDeviceLanDiscovery(port: number): void {
    if (pairedDeviceLanDiscovery) return;
    void getOrCreateDeviceIdentity()
      .then((identity) => {
        pairedDeviceLanDiscovery = createLanDiscovery({ identity, logger: deps.logger });
        pairedDeviceLanDiscovery.advertise(port);
        pairedDeviceLanDiscovery.onUpdated(() => {
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed())
              win.webContents.send(
                PlatformChannels.DiscoveredPairedDevicesChanged,
              );
          }
          // 已配对设备出现在局域网里：更新它的直连地址，连接时优先直连。
          const found = pairedDeviceLanDiscovery?.list() ?? [];
          if (!found.length) return;
          void pairedDeviceStore
            .refreshLanEndpoints(found)
            .catch((error: unknown) =>
              deps.logger.warn("[paired-devices] lan endpoint refresh failed", error),
            );
        });
        return pairedDeviceLanDiscovery;
      })
      .catch((error: unknown) => {
        deps.logger.warn("[paired-devices] lan discovery unavailable", error);
      });
  }
  ipcMain.handle(PlatformChannels.ListDiscoveredPairedDevices, () =>
    (pairedDeviceLanDiscovery?.list() ?? []).map((item) => ({ ...item })),
  );
  ipcMain.handle(PlatformChannels.ListPairedDeviceInboundPeers, () => ({
    // 同一设备可能同时有桌面与手机连接；界面只关心「这台设备有没有连入」。
    deviceIds: [
      ...new Set(
        pairedDeviceInboundAcceptorRef.current
          .listPeers()
          .map((peer) => peer.deviceId),
      ),
    ],
  }));

  // 配对设备的 renderer ↔ main 通道。Main 只做设备目录、配对裁决与 acceptor 的转发，不持业务状态。
  ipcMain.handle(PlatformChannels.ListPairedDevices, () =>
    pairedDeviceStore.list(),
  );
  // 中枢殿中继客户端（Main 侧）：承担「被配对」与「被连接」的入站方向；发起方的出站连接由 Host 自己的客户端完成。
  let pairedDeviceRelay: RelayClient | undefined;
  let releaseUpload: ReleaseUploadEndpoint | undefined;
  const pairedDeviceP2p: PairedDeviceP2pService = createPairedDeviceP2pService({
    role: "main",
    pairedDeviceProductId: ZCODE_PRODUCT_ID,
    relayProductId: PAIRED_DEVICE_RELAY_PRODUCT_ID,
    async getLocalDeviceId() {
      return (await getOrCreateDeviceIdentity()).deviceId;
    },
    async resolvePeer(deviceId) {
      const record = await pairedDeviceStore.resolveRecord(deviceId);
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
      if (!pairedDeviceRelay) throw new Error("paired-device.relay.offline");
      return pairedDeviceRelay.sendP2PSignal(targetDeviceId, fields);
    },
    onIncomingStream(stream, sourceDeviceId, markAuthenticated) {
      pairedDeviceInboundAcceptorRef.current.handleP2PStream(
        stream,
        sourceDeviceId,
        markAuthenticated,
      );
    },
  });
  /** 把一条已在本机落库的配对关系声明给中继；两侧都声明后中继才放行字节流。中继未连上时静默跳过。 */
  function syncPairedDeviceToRelay(
    deviceId: PairedDeviceRecord["deviceId"],
  ): void {
    pairedDeviceRelay?.syncPair(deviceId);
  }
  function startPairedDeviceRelay(): void {
    pairedDeviceRelay?.stop();
    void releaseUpload?.dispose();
    releaseUpload = undefined;
    pairedDeviceRelay = undefined;
    void getPairedDeviceRelayUrl()
      .then((url) => {
        if (!url) return;
        const client = createRelayClient({
          url,
          role: "main",
          identity: getOrCreateDeviceIdentity,
          logger: deps.logger,
          onOnline: () => {
            // 声明表只在中继内存里：每次鉴权成功（含重连、中继重启）都把本机配对目录全量重新声明。
            void pairedDeviceStore
              .list()
              .then((records) => {
                for (const record of records)
                  syncPairedDeviceToRelay(record.deviceId);
              })
              .catch((error: unknown) =>
                deps.logger.warn(
                  "[paired-devices] failed to sync pairs to relay",
                  error,
                ),
              );
          },
          onReleaseUploadCapability: (message) => releaseUpload?.handleCapability(message),
          onReleaseUploadSignal: (message) => releaseUpload?.handleSignal(message),
          onReleaseUploadError: (error) => releaseUpload?.handleError(error),
          onOffline: () => releaseUpload?.resetRelay(),
          onP2PSignal: (message) => pairedDeviceP2p.handleSignal(message),
          onP2PError: (negotiationId, code) => pairedDeviceP2p.handleError(negotiationId, code),
          onIncomingStream: (stream) =>
            pairedDeviceInboundAcceptorRef.current.handleRelayStream(stream),
          onPairingRequest: (pending) => {
            // 中继只转发长期令牌；Main 凭据中的同一令牌是唯一校验事实源。
            void readStoredPairedDeviceInvite()
              .then((invite) => {
                if (!invite || invite.token !== pending.request.pairingToken) {
                  void pending.resolve(false);
                  return;
                }
                void presentRelayPairingRequest(pending).catch(
                  (error: unknown) => {
                    deps.logger.warn(
                      "[paired-devices] relay pairing request failed",
                      error,
                    );
                    void pending.resolve(false);
                  },
                );
              })
              .catch((error: unknown) => {
                deps.logger.warn(
                  "[paired-devices] pairing invite validation failed",
                  error,
                );
                void pending.resolve(false);
              });
          },
          onRevoked: (byDeviceId) => {
            // 对端撤销了配对：只删除本机记录，不再回传撤销（否则两端会互相通知个不停）。
            deps.logger.info(
              `[paired-devices] pairing revoked by remote device=${byDeviceId}`,
            );
            void (async () => {
              // 目录是唯一事实源：先落盘删除，再断开入站连接并通知本机 Host 关闭 ordinary P2P owner。
              let record: PairedDeviceRecord | undefined;
              try {
                record = await pairedDeviceStore.resolveRecord(byDeviceId);
              } catch (error: unknown) {
                deps.logger.warn(
                  "[paired-devices] failed to read revoked pairing record",
                  error,
                );
              }
              try {
                await pairedDeviceStore.remove(byDeviceId);
              } catch (error: unknown) {
                pairedDeviceInboundAcceptorRef.current.disconnectDevice(byDeviceId);
                deps.logger.warn(
                  "[paired-devices] failed to apply remote revoke",
                  error,
                );
                return;
              }
              pairedDeviceInboundAcceptorRef.current.disconnectDevice(byDeviceId);
              if (record) {
                await notifyLocalHostsPairedDeviceRevoked(
                  record.deviceId,
                  record.pairedAt,
                );
              }
            })().catch((error: unknown) => {
              deps.logger.warn(
                "[paired-devices] failed to propagate remote revoke",
                error,
              );
            });
          },
        });
        pairedDeviceRelay = client;
        const interfaceName = process.env.FENJUE_RELEASE_UPLOAD_INTERFACE;
        if (ZCODE_PRODUCT_ID === "fenjue" && interfaceName && url.startsWith("wss://") &&
            process.env.FENJUE_RELEASE_UPLOAD_RECEIVE === "1") {
          releaseUpload = createReleaseUploadEndpoint({
            role: "main", pairedDeviceProductId: ZCODE_PRODUCT_ID, relay: client,
            getIdentity: getOrCreateDeviceIdentity, verifyPeerSignature: verifyDeviceMessage,
            interfaceName, receiveUploads: true,
            enableSctpGapAckDelay: process.env.FENJUE_RELEASE_UPLOAD_SCTP_GAP_ACK === "1",
            async resolvePeer(deviceId) {
              return (await pairedDeviceStore.reload()).find((record) => record.deviceId === deviceId);
            },
            async getStunUrls() {
              const stunUrl = createSelfHostedStunUrl(url);
              return stunUrl ? [stunUrl] : [];
            },
          });
        }
        client.start();
      })
      .catch((error: unknown) => {
        deps.logger.warn("[paired-devices] failed to read relay url", error);
      });
  }
  /** 经中继收到的配对申请：与局域网申请走同一个用户裁决弹窗，批准时把本机记录带回给发起方。 */
  async function presentRelayPairingRequest(pending: {
    request: PairingRequest;
    resolve: (accept: boolean, device?: PairedDeviceRecord) => Promise<void>;
  }): Promise<void> {
    presentIncomingPairedDevicePairing(pending.request, async (accept) => {
      if (!accept) {
        await pending.resolve(false);
        return false;
      }
      const identity = await getOrCreateDeviceIdentity();
      await pending.resolve(true, {
        deviceId: identity.deviceId,
        displayName: identity.displayName,
        platform: identity.platform,
        appVersion: identity.appVersion,
        publicKey: identity.publicKey,
        // Bug 原因（2026-12-20，方案 §8.4 D4）：此前经中继批准的回执不带 productId，局域网路径的回执带。
        // 发起方收到回执后校验对端产品，焚诀端对「缺字段」fail-closed——两端同为焚诀时，
        // 批准后必然报 pair.productMismatch，中继配对对焚诀用户不可用。与 LAN 路径同写法补上。
        productId: identity.productId ?? ZCODE_PRODUCT_ID,
        pairedAt: Date.now(),
      });
      return true;
    });
  }

  ipcMain.handle(PlatformChannels.GetPairedDeviceSelf, async () => {
    const identity = await getOrCreateDeviceIdentity();
    return {
      deviceId: identity.deviceId,
      displayName: identity.displayName,
      platform: identity.platform,
      publicKey: identity.publicKey,
      inboundPort: pairedDeviceInboundPortValue,
      relayUrl: (await getPairedDeviceRelayUrl()) ?? null,
      relayOnline: pairedDeviceRelay?.online === true,
    };
  });
  type PairedDevicePairingCodeResult =
    | { success: true; code: string; expiresAt: number }
    | { success: false; error: string };
  let pairingCodeGeneration: Promise<PairedDevicePairingCodeResult> | null = null;
  
  async function createPairedDevicePairingCode(refresh: boolean): Promise<PairedDevicePairingCodeResult> {
    try {
      const saved = await readStoredPairedDeviceInvite();
      if (saved && !refresh) return { success: true, code: saved.code, expiresAt: Number.MAX_SAFE_INTEGER };
      const token = randomBytes(16).toString("hex");
      const lan = await pairedDeviceInboundAcceptorRef.current.createPairingCode(token);
      const relayCode = pairedDeviceRelay?.online
        ? await Promise.race([
            pairedDeviceRelay.createPairingCode({ persistent: true }).catch(() => null),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
          ])
        : null;
      return {
        success: true,
        code: encodeUnifiedPairingCode({
          ...lan,
          ...(relayCode ? { relayCode: relayCode.code } : {}),
        }),
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  
  ipcMain.handle(
    PlatformChannels.CreatePairedDevicePairingCode,
    async (_event, options: { refresh?: boolean } = {}) => {
      // 修复依据：设置面板会随导航卸载；让 Main 持有当前码，避免重进设置时暗中轮换已分享的码。
      if (pairingCodeGeneration) return pairingCodeGeneration;
  
      const generation = inviteWriteChain.then(async () => {
        const result = await createPairedDevicePairingCode(options.refresh === true);
        if (result.success) {
          const decoded = result.code;
          // 持久化完整可分享码及校验令牌；凭据服务使用系统安全存储。
          const payload = JSON.parse(Buffer.from(decoded.slice(4), "base64url").toString("utf8")) as { token: string };
          await pairedDeviceInviteCredentials.updateMany({
            [PAIRED_DEVICE_INVITE_KEY]: JSON.stringify({ token: payload.token, code: result.code }),
          });
        }
        return result;
      });
      pairingCodeGeneration = generation;
      try {
        return await generation;
      } finally {
        inviteWriteChain = generation.catch(() => undefined);
        if (pairingCodeGeneration === generation) pairingCodeGeneration = null;
      }
    },
  );
  ipcMain.handle(
    PlatformChannels.SetPairedDeviceRelayUrl,
    async (_event, payload: { url: string }) => {
      if (payload.url.trim() && !/^wss?:\/\//i.test(payload.url.trim())) {
        return { success: false, error: "paired-device.relay.invalidUrl" };
      }
      try {
        await setPairedDeviceRelayUrl(payload.url);
        startPairedDeviceRelay();
        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
  ipcMain.handle(
    PlatformChannels.RequestPairedDevicePairing,
    async (_event, payload: { code?: string; host?: string; port?: number }) => {
      try {
        const relay = pairedDeviceRelay;
        const device = await requestPairedDevicePairing({
          code: payload.code,
          host: payload.host,
          port: payload.port,
          viaRelay: relay
            ? async (code, pairingToken) => {
                await relay.whenOnline();
                return relay.requestPair(code, pairingToken);
              }
            : undefined,
        });
        // 发起方配对成功：本机已落库，向中继声明（经中继配对时中继已直接登记，这里的声明是幂等的）。
        syncPairedDeviceToRelay(device.deviceId);
        return { success: true, device };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        deps.logger.warn(`[paired-devices] pair request failed error=${message}`);
        return { success: false, error: message };
      }
    },
  );
  ipcMain.handle(
    PlatformChannels.ResolvePairedDevicePairing,
    async (_event, payload: { pairRequestId: string; accept: boolean }) => {
      const resolve = incomingPairingResolvers.get(payload.pairRequestId);
      if (!resolve) return { resolved: false };
      incomingPairingResolvers.delete(payload.pairRequestId);
      return { resolved: await resolve(payload.accept === true) };
    },
  );
  ipcMain.handle(
    PlatformChannels.RenamePairedDevice,
    async (_event, payload: { deviceId: string; displayName: string }) => {
      try {
        await renamePairedDevice(payload.deviceId, payload.displayName);
        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
  ipcMain.handle(
    PlatformChannels.RemovePairedDevice,
    async (_event, payload: { deviceId: string }) => {
      await revokePairedDevice(payload.deviceId, async (record) => {
        pairedDeviceInboundAcceptorRef.current.disconnectDevice(payload.deviceId);
        // 本机记录已先在 revokePairedDevice 内持久化失效，再经中继通知对端；
        // 对端不在线时中继仍删除配对关系，中继这一步失败不阻止本机撤销。
        if (pairedDeviceRelay?.online) {
          try {
            pairedDeviceRelay.revoke(payload.deviceId);
          } catch (error) {
            deps.logger.warn("[paired-devices] relay revoke failed", error);
          }
        }
        if (record) {
          await notifyLocalHostsPairedDeviceRevoked(record.deviceId, record.pairedAt);
        }
      });
    },
  );
  function presentIncomingPairedDevicePairing(
    request: PairingRequest,
    resolve: (accept: boolean) => Promise<boolean>,
  ): void {
    const [primaryWindow] = BrowserWindow.getAllWindows();
    if (!primaryWindow || primaryWindow.isDestroyed()) {
      // 没有窗口就没有人能批准；立即拒绝，不让发起方等到超时。
      void resolve(false);
      return;
    }
    incomingPairingResolvers.set(request.pairRequestId, resolve);
    const timer = setTimeout(
      () => incomingPairingResolvers.delete(request.pairRequestId),
      65_000,
    );
    timer.unref();
    primaryWindow.webContents.send(
      PlatformChannels.PairedDevicePairingRequested,
      request,
    );
  }

  function dispose(): void {
    void releaseUpload?.dispose();
    releaseUpload = undefined;
    pairedDeviceP2p.dispose();
    pairedDeviceLanDiscovery?.stop();
    // 修复原因（2026-12-20，方案 §8.4 D6）：此前中继客户端在退出时不停，连接靠进程退出回收。
    // stop() 幂等：清掉重连与心跳定时器、让挂起的等待以 relay.stopped 失败、断开连接。
    // 不停的重连定时器会在退出阶段继续尝试拨号，白白拖长退出并让对端看到异常断开。
    pairedDeviceRelay?.stop();
    pairedDeviceRelay = undefined;
    void pairedDeviceInboundAcceptorRef.current.stop();
  }

  function mount(): void {
    void pairedDeviceInboundAcceptor
      .start()
      .catch(async (error: unknown) => {
        deps.logger.warn(
          `[paired-devices] default port unavailable, falling back to an OS-assigned port: ${error instanceof Error ? error.message : String(error)}`,
        );
        // 端口冲突：换成系统分配端口再启动一次；仍失败只记录，不影响应用其余功能。
        await pairedDeviceInboundAcceptor.stop();
        const retry = createPairedDeviceAcceptor(0);
        pairedDeviceInboundAcceptorRef.current = retry;
        return retry.start();
      })
      .then((result) => {
        pairedDeviceInboundPortValue = result?.port ?? null;
        if (pairedDeviceInboundPortValue)
          startPairedDeviceLanDiscovery(pairedDeviceInboundPortValue);
      })
      .catch((error: unknown) => {
        deps.logger.error("[paired-devices] failed to start inbound acceptor", error);
      });
    startPairedDeviceRelay();
  }

  return { mount, dispose };
}
