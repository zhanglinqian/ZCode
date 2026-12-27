/** 配对设备之间（及经中继）的会话 wire：直连配对帧、端到端会话帧、在 RemoteTarget 中的表示。 */
import { z } from "zod";
import type { RemoteTarget, ServerConnectOptions } from "../remoteTarget.js";
import { parseRemoteWorkspaceIdentity } from "../remote-workspace-identity.js";
import {
  pairedDeviceIdSchema,
  pairedDeviceRecordSchema,
  pairingRequestSchema,
  type PairedDeviceId,
} from "./contract.js";
import { lanPairingCodePayloadSchema, persistentLanPairingCodePayloadSchema } from "./pairing-code.js";

/** 设备间直连（LAN）时在会话 hello 之前使用的配对帧；经中继时同样的内容放进 relay 消息。 */
export const lanPairClientFrameSchema = z
  .object({
    type: z.literal("pair-request"),
    request: pairingRequestSchema,
    /**
     * 目标端刚生成的局域网配对码内容；无效或已用过时目标端直接拒绝，不打扰用户。
     * 经局域网发现发起时可以不带码：这时一定需要目标端用户批准。
     */
    code: z.union([lanPairingCodePayloadSchema, persistentLanPairingCodePayloadSchema]).optional(),
  })
  .strict();
export const lanPairServerFrameSchema = z
  .object({
    type: z.literal("pair-result"),
    pairRequestId: z.string().min(8).max(80),
    accepted: z.boolean(),
    /** 仅 accepted 时出现：被申请方的设备记录，供发起方落库。 */
    device: pairedDeviceRecordSchema.optional(),
  })
  .strict();
export type LanPairServerFrame = z.infer<typeof lanPairServerFrameSchema>;

/** 撤销配对（直连）：一端通知对端删除自己的设备记录。签名对象为 revokeSigningMessage。 */
export const revokeSigningMessage = (deviceId: string, timestamp: number): string =>
  ["zcode-paired-revoke/v1", deviceId, String(timestamp)].join("\n");

export const lanRevokeClientFrameSchema = z
  .object({
    type: z.literal("revoke"),
    /** 发起撤销的设备。 */
    deviceId: pairedDeviceIdSchema,
    /** Unix 毫秒；目标端拒绝偏离当前时间超过 5 分钟的请求。 */
    timestamp: z.number().int().positive(),
    /** 发起方设备私钥对 revokeSigningMessage 的 Ed25519 签名（base64）。 */
    signature: z.string().min(1).max(200),
  })
  .strict();
export const lanRevokeServerFrameSchema = z
  .object({
    type: z.literal("revoke-result"),
    removed: z.boolean(),
  })
  .strict();

// ---------------------------------------------------------------------------
// 端到端会话（在 frame payload 内，中继不可见）
// ---------------------------------------------------------------------------

/**
 * 会话握手：X25519 临时公钥 + 设备签名，双方各自派生相同的 AEAD 密钥。
 * 签名对象为 `${ownDeviceId}\n${peerDeviceId}\n${ephemeralPublicKey}`，证明临时公钥归属。
 */
export const deviceSessionHelloSchema = z
  .object({
    protocolVersion: z.literal(1),
    deviceId: pairedDeviceIdSchema,
    peerDeviceId: pairedDeviceIdSchema,
    /** 产品归属；旧端缺省按官方处理，焚诀端据此拒绝跨产品会话。 */
    productId: z.enum(["zcode", "fenjue"]).optional(),
    /** X25519 临时公钥，base64。 */
    ephemeralPublicKey: z.string().min(32).max(64),
    /** Ed25519 签名，base64。 */
    signature: z.string().min(1).max(200),
  })
  .strict();
export type DeviceSessionHello = z.infer<typeof deviceSessionHelloSchema>;

/**
 * 握手拒绝：目标端在**回出自己 hello 之前**校验发起端 hello 失败时发出，然后关流。
 *
 * Bug 原因（2026-12-20 隔离实例实测，docs/paired-devices §7.3「目标端拒绝握手不回传原因」、
 * 方案 §8.4 D1）：此前目标端校验失败直接 `socket.destroy()`，不写任何字节。发起端等不到 hello，
 * 只能看到局域网握手超时后回落中继的结果（`relay.notConfigured` / `stream.closed`），与对端
 * 真掉线无法区分，于是以 1–30 秒退避无限重试（12 月重连风暴在发起端一侧的来源），每轮还多付
 * 局域网握手里限加中继连接的耗时。
 *
 * 设计约束：
 * - `reason` 是封闭枚举，不是自由文本；只收「重试结果恒定」的拒绝。内部错误（Host 不可用、
 *   端口异常等）不回传，保持直接关流，避免泄露内部状态。
 * - **不签名**。这条帧只让发起端**放弃**重试，不赋予任何权限：伪造它的最坏后果是让对方放弃
 *   这次连接，而能掐断流的攻击者本来就能做到同样的事。因此未认证帧只用于「放弃」，发起端
 *   收到后必须关流并失败，绝不能因它改变信任状态或换路。
 * - 向后兼容：旧发起端收到未知帧类型走既有的「期望 hello」分支失败，与此前行为一致；旧目标端
 *   不发拒绝帧，新发起端照旧等超时。两端可分别升级。
 */
export const deviceSessionHelloRejectReasonSchema = z.enum([
  "notPaired",
  "revoked",
  "productMismatch",
  "badSignature",
  "identityMismatch",
  "malformed",
  "unsupportedProtocol",
]);
export type DeviceSessionHelloRejectReason = z.infer<
  typeof deviceSessionHelloRejectReasonSchema
>;

export const deviceSessionHelloRejectFrameSchema = z
  .object({
    type: z.literal("hello-reject"),
    reason: deviceSessionHelloRejectReasonSchema,
  })
  .strict();
export type DeviceSessionHelloRejectFrame = z.infer<typeof deviceSessionHelloRejectFrameSchema>;

/** 发起端因拒绝帧失败时的错误码前缀；`rejected.*` 整体属于「重试结果恒定」的永久错误。 */
export const DEVICE_SESSION_REJECTED_ERROR_PREFIX = "paired-device.handshake.rejected.";

/** 拒绝原因 → 发起端抛出的错误码。 */
export function deviceSessionRejectedErrorCode(reason: DeviceSessionHelloRejectReason): string {
  return `${DEVICE_SESSION_REJECTED_ERROR_PREFIX}${reason}`;
}

/** 发起端的连接错误是否来自目标端的握手拒绝帧。 */
export function isDeviceSessionRejectedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith(DEVICE_SESSION_REJECTED_ERROR_PREFIX);
}

/**
 * 目标端握手失败的错误是否应当回传给发起端。
 * 只认这七类；其余（内部错误、Host 不可用等）返回 undefined，调用方保持直接关流。
 * 入参是目标端抛出的错误消息，按**整串相等**匹配——子串匹配会让一个恰好包含错误码的内部
 * 消息被当成可回传的拒绝。
 */
const HELLO_REJECT_REASONS_BY_ERROR: Readonly<Record<string, DeviceSessionHelloRejectReason>> = {
  "paired-device.handshake.notPaired": "notPaired",
  "paired-device.handshake.revoked": "revoked",
  "paired-device.handshake.productMismatch": "productMismatch",
  "paired-device.handshake.badSignature": "badSignature",
  "paired-device.handshake.identityMismatch": "identityMismatch",
  "paired-device.handshake.malformed": "malformed",
  "paired-device.handshake.unsupportedProtocol": "unsupportedProtocol",
  "paired-device.handshake.expectedHello": "unsupportedProtocol",
};
export function helloRejectReasonForError(error: unknown): DeviceSessionHelloRejectReason | undefined {
  const message = error instanceof Error ? error.message : String(error);
  return HELLO_REJECT_REASONS_BY_ERROR[message];
}

/** 手机接入单独版本；签名必须绑定接入类型及replayable语义，不能获得桌面Host信任。 */
export const mobileDeviceSessionHelloSchema = z.strictObject({
  protocolVersion: z.literal(2),
  clientKind: z.literal("mobile"),
  deviceId: pairedDeviceIdSchema,
  peerDeviceId: pairedDeviceIdSchema,
  ephemeralPublicKey: z.string().min(32).max(64),
  signature: z.string().min(1).max(200),
});
export type MobileDeviceSessionHello = z.infer<typeof mobileDeviceSessionHelloSchema>;

/** 仅在手机已认证AEAD数据通道内发送；不属于Host/Web业务payload。 */
export const mobileDeviceSessionRevokedSchema = z.strictObject({
  zcode_type: z.literal("paired-device-session-revoked"),
});

const mobileHeartbeatNonceSchema = z.string().regex(/^[0-9a-f]{32}$/);
/** 原生连接保活；不进入Host业务RPC，不参与任务ACK。 */
export const mobileDeviceSessionPingSchema = z.strictObject({
  zcode_type: z.literal("paired-device-session-ping"),
  nonce: mobileHeartbeatNonceSchema,
});
export const mobileDeviceSessionPongSchema = z.strictObject({
  zcode_type: z.literal("paired-device-session-pong"),
  nonce: mobileHeartbeatNonceSchema,
});

const mobileEndpointHostSchema = z
  .string()
  .regex(/^(\d{1,3}\.){3}\d{1,3}$/)
  .max(15);
/**
 * 地址通告：目标端在手机会话握手完成后告知自己当前的局域网可达地址。
 *
 * 修复原因（2026-12-20）：手机的局域网地址只在局域网配对成功时记一次、永不刷新，经中继配对的
 * 记录没有地址，此后每次会话都走中继。局域网地址会变，任何一侧都不能把配对时记下的地址当事实。
 *
 * 边界：只在已认证的 AEAD 数据通道内发送，与 ping/pong 同类，不进入 Host/Web 业务；只是
 * **候选**——手机仍须以「1.5 秒内完成与该设备身份的握手」判定可用，地址本身不被信任。
 * host 只允许 IPv4 字面量，不传主机名，避免手机侧被引去解析任意域名。
 */
export const mobileDeviceSessionEndpointsSchema = z.strictObject({
  zcode_type: z.literal("paired-device-session-endpoints"),
  endpoints: z
    .array(
      z.strictObject({ host: mobileEndpointHostSchema, port: z.number().int().min(1).max(65535) }),
    )
    .min(1)
    .max(8),
});

export function mobileDeviceHelloSigningPayload(
  hello: Pick<MobileDeviceSessionHello, "deviceId" | "peerDeviceId" | "ephemeralPublicKey">,
): string {
  return [
    "zcode-paired-device/hello/v2",
    "mobile",
    hello.deviceId,
    hello.peerDeviceId,
    hello.ephemeralPublicKey,
    "web-remote-replayable",
  ].join("\n");
}

/** 握手完成后的数据帧；`ciphertext` 由两端共享的会话密钥 AEAD 封装。 */
export const deviceSessionDataFrameSchema = z
  .object({
    /** 发送方向单调递增；重复或回退即视为重放并终止会话。nonce 由 counter 与方向派生。 */
    counter: z.number().int().nonnegative(),
    /** base64：AEAD 密文 + 16 字节 tag。 */
    ciphertext: z
      .string()
      .min(16)
      .max(18 * 1024 * 1024),
  })
  .strict();
export type DeviceSessionDataFrame = z.infer<typeof deviceSessionDataFrameSchema>;

// ---------------------------------------------------------------------------
// 在既有 RemoteTarget 中的表示
// ---------------------------------------------------------------------------

/**
 * 配对设备复用 `kind:"server"` 目标（它就是另一台完整运行的 ZCode），用专属 URL 方案区分，
 * 避免给 RemoteTarget 联合类型新增成员而波及所有穷举分支。
 * URL：`paired-device://<deviceId>@<host>:<port>`；serverId 固定为 `paired-device-<deviceId>`，
 * 同时作为 workspace identity 的 authority（`remote:server:paired-device-<deviceId>:<path>`）。
 */
export const PAIRED_DEVICE_SERVER_ID_PREFIX = "paired-device-";
export const PAIRED_DEVICE_URL_SCHEME = "paired-device:";
/** 配对设备投影出来的 WSL Source 目标 URL 方案（见 host/paired-wsl）。 */
export const PAIRED_WSL_URL_SCHEME = "paired-wsl:";
/** 配对目标 URL 里用这个主机名表示「经中枢殿中继到达」，不对应任何真实地址。 */
export const PAIRED_DEVICE_RELAY_HOST = "relay";

export function buildPairedDeviceServerTarget(options: {
  deviceId: PairedDeviceId;
  host: string;
  port: number;
  name?: string;
}): ServerConnectOptions {
  return {
    kind: "server",
    url: `${PAIRED_DEVICE_URL_SCHEME}//${options.deviceId}@${options.host}:${options.port}`,
    serverId: `${PAIRED_DEVICE_SERVER_ID_PREFIX}${options.deviceId}`,
    ...(options.name ? { name: options.name } : {}),
  };
}

export function parsePairedDeviceServerTarget(
  target: ServerConnectOptions,
): { deviceId: PairedDeviceId; host: string; port: number } | null {
  if (!target.url.trim().toLowerCase().startsWith(PAIRED_DEVICE_URL_SCHEME)) return null;
  let url: URL;
  try {
    url = new URL(target.url.trim());
  } catch {
    return null;
  }
  const deviceId = url.username;
  const port = Number.parseInt(url.port, 10);
  const validDevice = pairedDeviceIdSchema.safeParse(deviceId).success;
  // 主机名为 relay 表示「只能经中枢殿中继到达」，此时端口无意义。
  const viaRelay = url.hostname === PAIRED_DEVICE_RELAY_HOST;
  if (!validDevice || !url.hostname || Number.isNaN(port) || (!viaRelay && port < 1)) return null;
  return { deviceId: deviceId as PairedDeviceId, host: url.hostname, port };
}

/** 该远程目标是否是配对设备。配对设备的模型配置归它自己，控制端不向它下发 Provider Provisioning。 */
export function isPairedDeviceServerTarget(target: RemoteTarget | undefined): boolean {
  return target?.kind === "server" && parsePairedDeviceServerTarget(target) !== null;
}

/**
 * 控制端不得向配对设备及其投影出来的 WSL Source 下发 Provider Provisioning（docs/paired-devices §3.7）。
 * 配对 WSL 目标保留 Ubuntu Source 的 serverId（UUID）与 `paired-wsl://` URL，不能用
 * `isPairedDeviceServerTarget` 判定；该函数还承担侧栏 host 分类等语义，这里只在配置下发处单独排除。
 */
export function isPairedDeviceProvisioningExcludedTarget(
  target: RemoteTarget | undefined,
): boolean {
  if (isPairedDeviceServerTarget(target)) return true;
  return (
    target?.kind === "server" && target.url.trim().toLowerCase().startsWith(PAIRED_WSL_URL_SCHEME)
  );
}

/**
 * 该 workspace identity 是否属于配对设备。对端工作区里模型目录、额度、套餐身份都以对端为准
 * （docs/paired-devices §3.7），控制端不得回落读本机；authority 只经统一身份模块解析。
 */
export function isPairedDeviceWorkspaceIdentity(
  identity: string | null | undefined,
): boolean {
  if (!identity?.trim()) return false;
  const parsed = parseRemoteWorkspaceIdentity(identity);
  return (
    parsed?.kind === "server" &&
    parsed.sourceServerId?.startsWith(PAIRED_DEVICE_SERVER_ID_PREFIX) === true
  );
}
