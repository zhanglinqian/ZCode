import { connect, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import {
  decodeLanPairingCode,
  decodeUnifiedPairingCode,
  isPairedDeviceProductCompatible,
  lanPairServerFrameSchema,
  lanRevokeClientFrameSchema,
  normalizePairingCodeInput,
  pairingRequestSigningPayload,
  revokeSigningMessage,
  type LanPairingCodePayload,
  type PersistentLanPairingCodePayload,
  type PairedDeviceRecord,
  type PairedDeviceId,
  type UnifiedPairingCodePayload,
} from "@zcode/shared/paired-devices";
import { ZCODE_PRODUCT_ID } from "@zcode/shared";
import {
  createFrameDecoder,
  createPairedDeviceStore,
  encodeFrame,
  getOrCreateDeviceIdentity,
  signDeviceMessage,
  verifyDeviceMessage,
} from "./index.js";

/** 发起方等待对端用户批准的时限略长于目标端的批准时限，保证能收到明确的 rejected。 */
const PAIR_RESULT_TIMEOUT_MS = 65_000;

/** 接受一串配对码输入：返回它的种类与解析结果。 */
export type ParsedPairingCode =
  | { kind: "unified"; payload: UnifiedPairingCodePayload }
  | { kind: "lan"; payload: LanPairingCodePayload }
  | { kind: "relay"; code: string };

export function parsePairingCodeInput(input: string): ParsedPairingCode | null {
  const unified = decodeUnifiedPairingCode(input);
  if (unified) return { kind: "unified", payload: unified };
  const lan = decodeLanPairingCode(input);
  if (lan) return { kind: "lan", payload: lan };
  const relay = normalizePairingCodeInput(input);
  if (relay) return { kind: "relay", code: relay };
  return null;
}

/**
 * 向另一台设备发起配对。发起方只提供配对码：
 * - 局域网卡：码里带着目标端的地址候选，逐个尝试；
 * - 中继码：经中枢殿中继转交（未配置中继时明确报错）。
 */
export async function requestPairedDevicePairing(params: {
  /** 对端展示的配对码（局域网长码或中继短码）。 */
  code?: string;
  /** 局域网里发现的设备：直接按地址发起，对方仍需批准。 */
  host?: string;
  port?: number;
  viaRelay?: (code: string, pairingToken?: string) => Promise<PairedDeviceRecord>;
}): Promise<PairedDeviceRecord> {
  if (params.code === undefined && params.host && params.port) {
    return requestPairedDeviceOverLan({
      host: params.host,
      port: params.port,
      code: undefined,
    });
  }
  if (!params.code) throw new Error("paired-device.pair.invalidCode");
  const parsed = parsePairingCodeInput(params.code);
  if (!parsed) throw new Error("paired-device.pair.invalidCode");
  if (parsed.kind === "unified") {
    let deviceId: string;
    let token: string;
    let relayCode: string | undefined;
    let lanCode: LanPairingCodePayload | PersistentLanPairingCodePayload;
    if (parsed.payload.v === 3) {
      deviceId = parsed.payload.deviceId;
      token = parsed.payload.token;
      relayCode = parsed.payload.relayCode;
      lanCode = { v: 3, deviceId, hosts: parsed.payload.hosts, port: parsed.payload.port, token };
    } else {
      if (parsed.payload.expiresAt <= Date.now()) throw new Error("paired-device.pair.expiredCode");
      deviceId = parsed.payload.lan.deviceId;
      token = parsed.payload.lan.token;
      relayCode = parsed.payload.relayCode;
      lanCode = parsed.payload.lan;
    }
    try {
      return await requestPairedDeviceOverLan({ lanCode });
    } catch (error) {
      // 仅在尚未发出申请的连接失败时换承载；拒绝或等待超时后换路由会造成重复审批。
      if (
        !(error instanceof PairingTransportUnavailable) ||
        !relayCode ||
        !params.viaRelay
      )
        throw error;
      const device = await params.viaRelay(relayCode, token);
      if (device.deviceId !== deviceId)
        throw new Error("paired-device.pair.identityMismatch");
      await createPairedDeviceStore().upsert(device);
      return device;
    }
  }
  if (parsed.kind === "relay") {
    if (!params.viaRelay) throw new Error("paired-device.pair.relayUnavailable");
    const device = await params.viaRelay(parsed.code);
    await createPairedDeviceStore().upsert(device);
    return device;
  }
  // 旧 LAN 码不包含中继路由；保留旧输入的行为。
  return requestPairedDeviceOverLan({ lanCode: parsed.payload });
}

/**
 * 局域网配对：带码时按码里的地址候选逐个尝试；按发现发起时用给定地址。
 * 两种情况目标端都会要求本机用户批准。
 */
async function requestPairedDeviceOverLan(params: {
  host?: string;
  port?: number;
  code?: LanPairingCodePayload | PersistentLanPairingCodePayload;
  lanCode?: LanPairingCodePayload | PersistentLanPairingCodePayload;
}): Promise<PairedDeviceRecord> {
  const identity = await getOrCreateDeviceIdentity();
  const requester = {
    deviceId: identity.deviceId,
    displayName: identity.displayName,
    platform: identity.platform,
    appVersion: identity.appVersion,
    publicKey: identity.publicKey,
    productId: identity.productId ?? ZCODE_PRODUCT_ID,
  };
  const request = {
    pairRequestId: randomUUID(),
    requester,
    requestedAt: Date.now(),
    signature: signDeviceMessage(identity.privateKey, pairingRequestSigningPayload(requester)),
  };
  const candidates = params.lanCode
    ? params.lanCode.hosts.map((host) => ({ host, port: params.lanCode!.port }))
    : [{ host: params.host!, port: params.port! }];
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const device = await pairOverLan({
        ...candidate,
        request,
        code: params.lanCode ?? params.code,
      });
      const stored: PairedDeviceRecord = {
        ...device,
        // 发起方连得上的地址就是 LAN 直连入口；对方换网后由发现/中继更新。
        lanEndpoint: { host: candidate.host, port: candidate.port },
      };
      await createPairedDeviceStore().upsert(stored);
      return stored;
    } catch (error) {
      if (!(error instanceof PairingTransportUnavailable)) throw error;
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("paired-device.pair.failed");
}

class PairingTransportUnavailable extends Error {
  constructor(cause: unknown) {
    super("paired-device.pair.transportUnavailable", { cause });
  }
}

function connectPairingSocket(host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    // 这是发出配对申请前的路由可达性界限，批准等待仍使用原有独立时限。
    const timer = setTimeout(() => socket.destroy(new Error("paired-device.lan.timeout")), 1500);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(new PairingTransportUnavailable(error));
    });
  });
}

async function pairOverLan(params: {
  host: string;
  port: number;
  request: unknown;
  code?: LanPairingCodePayload | PersistentLanPairingCodePayload;
}): Promise<PairedDeviceRecord> {
  const socket = await connectPairingSocket(params.host, params.port);
  socket.setNoDelay(true);
  try {
    const result = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("paired-device.pair.timeout")),
        PAIR_RESULT_TIMEOUT_MS,
      );
      const settle = (error?: unknown, value?: unknown) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      const decoder = createFrameDecoder((raw) => settle(undefined, raw));
      socket.on("data", (chunk: Buffer) => {
        try {
          decoder.push(chunk);
        } catch (error) {
          settle(error);
        }
      });
      socket.once("error", settle);
      socket.once("close", () => settle(new Error("paired-device.pair.connectionClosed")));
      socket.write(
        encodeFrame({
          type: "pair-request",
          request: params.request,
          code: params.code,
        }),
      );
    });
    const parsed = lanPairServerFrameSchema.safeParse(result);
    const pairRequestId = (params.request as { pairRequestId: string }).pairRequestId;
    if (!parsed.success || parsed.data.pairRequestId !== pairRequestId) {
      throw new Error("paired-device.pair.invalidResponse");
    }
    if (!parsed.data.accepted || !parsed.data.device) {
      throw new Error("paired-device.pair.rejected");
    }
    const localIdentity = await getOrCreateDeviceIdentity();
    if (
      !isPairedDeviceProductCompatible(
        localIdentity.productId ?? ZCODE_PRODUCT_ID,
        parsed.data.device.productId,
      )
    ) {
      // 方案 §4.7：对端设备记录的产品不同，拒绝把跨产品设备落库。
      throw new Error("paired-device.pair.productMismatch");
    }
    return parsed.data.device;
  } finally {
    socket.destroy();
  }
}

/** 本机给已配对设备改显示名；只改本机目录，不影响对端。 */
export async function renamePairedDevice(deviceId: string, displayName: string): Promise<void> {
  const name = displayName.trim();
  if (!name) throw new Error("paired-device.rename.emptyName");
  const store = createPairedDeviceStore();
  const record = (await store.list()).find((item) => item.deviceId === deviceId);
  if (!record) throw new Error("paired-device.rename.notPaired");
  await store.upsert({ ...record, displayName: name.slice(0, 80) });
}

/** 处理对端发来的撤销请求：验签通过后把对端从本机目录删除。 */
export async function handleIncomingRevoke(
  rawFrame: unknown,
  onLocalRevoke?: (record: PairedDeviceRecord) => void | Promise<void>,
): Promise<boolean> {
  const frame = lanRevokeClientFrameSchema.safeParse(rawFrame);
  if (!frame.success) return false;
  const { deviceId, timestamp, signature } = frame.data;
  if (Math.abs(Date.now() - timestamp) > 5 * 60_000) return false;
  const store = createPairedDeviceStore();
  const record = (await store.list()).find((item) => item.deviceId === deviceId);
  if (!record) return false;
  if (
    !verifyDeviceMessage(record.publicKey, revokeSigningMessage(deviceId, timestamp), signature)
  ) {
    return false;
  }
  await store.remove(deviceId as PairedDeviceId);
  // 目录已持久化失效后再关闭连接/通知，调用方据此向本机 Host 传播撤销。
  await onLocalRevoke?.(record);
  return true;
}

/**
 * 撤销一台设备的配对：先尽力通知对端删除本机记录（直连可达时），无论通知是否成功
 * 都删除本机记录——撤销的本机语义不能依赖对端在线。
 */
export async function revokePairedDevice(
  deviceId: string,
  onLocalRevoke?: (record: PairedDeviceRecord | undefined) => void | Promise<void>,
): Promise<void> {
  const store = createPairedDeviceStore();
  const record = (await store.list()).find((item) => item.deviceId === deviceId);
  // 目录是admission唯一事实源：先持久化失效，再关闭现有连接/通知，避免重连窗口。
  await store.remove(deviceId as PairedDeviceId);
  await onLocalRevoke?.(record);
  if (record?.lanEndpoint) {
    try {
      const identity = await getOrCreateDeviceIdentity();
      const timestamp = Date.now();
      const frame = lanRevokeClientFrameSchema.parse({
        type: "revoke",
        deviceId: identity.deviceId,
        timestamp,
        signature: signDeviceMessage(
          identity.privateKey,
          revokeSigningMessage(identity.deviceId, timestamp),
        ),
      });
      const socket = await connect({
        host: record.lanEndpoint.host,
        port: record.lanEndpoint.port,
      });
      socket.setNoDelay(true);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 3000);
        const decoder = createFrameDecoder(() => {
          clearTimeout(timer);
          resolve();
        });
        socket.on("data", (chunk: Buffer) => {
          try {
            decoder.push(chunk);
          } catch {
            resolve();
          }
        });
        socket.once("error", () => resolve());
        socket.once("close", () => resolve());
        socket.write(encodeFrame(frame));
      });
      socket.destroy();
    } catch {
      // 对端不可达时只撤销本机记录。
    }
  }
}
