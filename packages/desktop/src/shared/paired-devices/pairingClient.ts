import { connect } from "node:net";
import { randomUUID } from "node:crypto";
import {
  decodeLanPairingCode,
  lanPairServerFrameSchema,
  lanRevokeClientFrameSchema,
  normalizePairingCodeInput,
  pairingRequestSigningPayload,
  revokeSigningMessage,
  type LanPairingCodePayload,
  type PairedDeviceRecord,
  type PairedDeviceId,
} from "@zcode/shared/paired-devices";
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
  | { kind: "lan"; payload: LanPairingCodePayload }
  | { kind: "relay"; code: string };

export function parsePairingCodeInput(input: string): ParsedPairingCode | null {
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
  viaRelay?: (code: string) => Promise<PairedDeviceRecord>;
}): Promise<PairedDeviceRecord> {
  if (params.code === undefined && params.host && params.port) {
    return requestPairedDeviceOverLan({ host: params.host, port: params.port, code: undefined });
  }
  if (!params.code) throw new Error("paired-device.pair.invalidCode");
  const parsed = parsePairingCodeInput(params.code);
  if (!parsed) throw new Error("paired-device.pair.invalidCode");
  if (parsed.kind === "relay") {
    if (!params.viaRelay) throw new Error("paired-device.pair.relayUnavailable");
    const device = await params.viaRelay(parsed.code);
    await createPairedDeviceStore().upsert(device);
    return device;
  }
  // 局域网卡与中继短码是两套码，局域网卡失败时不回落到中继。
  return requestPairedDeviceOverLan({ lanCode: parsed.payload });
}

/**
 * 局域网配对：带码时按码里的地址候选逐个尝试；按发现发起时用给定地址。
 * 两种情况目标端都会要求本机用户批准。
 */
async function requestPairedDeviceOverLan(params: {
  host?: string;
  port?: number;
  code?: LanPairingCodePayload;
  lanCode?: LanPairingCodePayload;
}): Promise<PairedDeviceRecord> {
  const identity = await getOrCreateDeviceIdentity();
  const requester = {
    deviceId: identity.deviceId,
    displayName: identity.displayName,
    platform: identity.platform,
    appVersion: identity.appVersion,
    publicKey: identity.publicKey,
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
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("paired-device.pair.failed");
}

async function pairOverLan(params: {
  host: string;
  port: number;
  request: unknown;
  code?: LanPairingCodePayload;
}): Promise<PairedDeviceRecord> {
  const socket = await connect({ host: params.host, port: params.port });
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
        encodeFrame({ type: "pair-request", request: params.request, code: params.code }),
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
export async function handleIncomingRevoke(rawFrame: unknown): Promise<boolean> {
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
  return true;
}

/**
 * 撤销一台设备的配对：先尽力通知对端删除本机记录（直连可达时），无论通知是否成功
 * 都删除本机记录——撤销的本机语义不能依赖对端在线。
 */
export async function revokePairedDevice(deviceId: string): Promise<void> {
  const store = createPairedDeviceStore();
  const record = (await store.list()).find((item) => item.deviceId === deviceId);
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
  await store.remove(deviceId as PairedDeviceId);
}
