/**
 * paired-devices 对外契约：设备身份、配对、中枢殿中继 wire 与端到端会话帧。
 *
 * 不变量：
 * - 私钥永不离开设备；这里出现的只有公钥、设备 ID 与短期配对码。
 * - 中继只路由 `frame`，不解析 `payload`；业务 RPC 永远以密文出现在中继上。
 * - 所有 schema 均 strict；服务端新增字段必须先在这里登记，否则客户端 fail-closed。
 */
import { z } from "zod";

/** 设备 ID：设备首次启用时在本机生成的随机 32 位 hex，与密钥对一一对应。 */
export const pairedDeviceIdSchema = z.string().regex(/^[0-9a-f]{32}$/);
export type PairedDeviceId = z.infer<typeof pairedDeviceIdSchema>;

/** SPKI 公钥的 base64（无换行）；算法固定为 Ed25519。 */
export const pairedDevicePublicKeySchema = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/);
export type PairedDevicePublicKey = z.infer<typeof pairedDevicePublicKeySchema>;

// 手机使用真实平台声明；平台不授予受信 Host 或凭据能力。
export const pairedDevicePlatformSchema = z.enum([
  "darwin",
  "win32",
  "linux",
  "android",
]);
export type PairedDevicePlatform = z.infer<typeof pairedDevicePlatformSchema>;

/**
 * 产品归属（焚诀独立并存方案 §4.4/§4.7）。缺省按官方处理；焚诀端对缺失字段 fail-closed，
 * 避免同局域网/同一中继上的两个产品互相配对。
 */
export const pairedDeviceProductIdSchema = z.enum(["zcode", "fenjue"]);
export type PairedDeviceProductId = z.infer<typeof pairedDeviceProductIdSchema>;

export function isPairedDeviceProductCompatible(
  localProductId: PairedDeviceProductId,
  peerProductId: PairedDeviceProductId | undefined,
): boolean {
  const resolvedPeer = peerProductId ?? "zcode";
  if (localProductId !== resolvedPeer) return false;
  if (peerProductId === undefined) return localProductId === "zcode";
  return true;
}

/**
 * 本地已批准记录的产品归属。只用于读本地记录目录（resolvePeer 一类），对端实时自述
 * （配对申请、会话 hello）仍走 isPairedDeviceProductCompatible 的 fail-closed。
 *
 * Bug 原因（2026-12-27 实测）：记录的 productId 是 2026-12-20 才加的可选字段，此前落库的记录、
 * 以及经中继批准回执落库的记录（D4 修复前回执不带 productId）都没有该字段。P2P 打洞
 * （c03e88bd，2026-12-26）上线后两端都用 isPairedDeviceProductCompatible 判本地记录，
 * 缺省被解析成「官方 zcode」，焚诀↔焚诀的旧配对互相抛 paired-device.p2p.pairingChanged，
 * 只能撤销重配。修复依据：本机记录目录只存已通过门禁批准的对端，缺字段的历史记录按本机
 * 产品解析；跨产品防护不依赖这里——端到端会话握手仍校验对端实时 hello 的 productId。
 */
export function resolvePairedDeviceRecordProductId(
  recordProductId: PairedDeviceProductId | undefined,
  localProductId: PairedDeviceProductId,
): PairedDeviceProductId {
  return recordProductId ?? localProductId;
}

/** 配对能力由签名身份明确声明；缺省只代表旧桌面 v1 身份。 */
export const pairedDeviceClientRoleSchema = z.literal("controller");
export type PairedDeviceClientRole = z.infer<
  typeof pairedDeviceClientRoleSchema
>;

/** 控制端本地持久化的一个已配对设备。公钥是后续认证的唯一依据。 */
/**
 * 一条已建立连接的承载：局域网直连、P2P DataChannel 或经中枢殿中继。只描述「这条连接实际走的路」，
 * 由发起/接入方在建连成功时给出，用于设备列表的展示投影；不进设备记录，不从地址推测。
 */
export type PairedDeviceTransport = "lan" | "p2p" | "relay";

export const pairedDeviceRecordSchema = z.object({
  deviceId: pairedDeviceIdSchema,
  displayName: z.string().trim().min(1).max(80),
  platform: pairedDevicePlatformSchema,
  appVersion: z.string().max(40),
  publicKey: pairedDevicePublicKeySchema,
  /** 产品归属；旧记录无该字段，按官方处理。 */
  productId: pairedDeviceProductIdSchema.optional(),
  /** 缺省为旧桌面身份；手机控制端必须持久化为 controller。 */
  clientRole: pairedDeviceClientRoleSchema.optional(),
  /** Unix 毫秒。 */
  pairedAt: z.number().int().nonnegative(),
  /** 局域网直连候选之一。初值来自配对码，之后由局域网发现（桌面）或已认证会话内的地址通告（手机）刷新；地址未知时缺省。 */
  lanEndpoint: z
    .object({
      host: z.string().min(1).max(255),
      port: z.number().int().min(1).max(65535),
    })
    .strict()
    .optional(),
});
export type PairedDeviceRecord = z.infer<typeof pairedDeviceRecordSchema>;

/**
 * 配对码：125 bit 熵的 base32（Crockford 字母表，去 I/L/O/U），分 5 组便于手动输入。
 * 中继短码兼容旧客户端时短时、单次；服务端只保存其 SHA-256。ZP3 长码规则见 pairing-code.ts。
 */
export const PAIRING_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const PAIRING_CODE_PATTERN =
  /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$/;

/** 把用户输入归一成标准配对码；长度或字母表不合法返回 null。 */
export function normalizePairingCodeInput(input: string): string | null {
  const normalized = input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .split("")
    .map((char) => ({ O: "0", I: "1", L: "1", U: "V" })[char] ?? char)
    .join("");
  if (normalized.length !== 25) {
    return null;
  }
  const code = normalized.match(/.{5}/g)?.join("-") ?? "";
  return PAIRING_CODE_PATTERN.test(code) ? code : null;
}

export const pairingCodeSchema = z
  .object({
    code: z.string().regex(PAIRING_CODE_PATTERN),
    /** Unix 毫秒；过期后服务端拒绝且客户端不得继续展示。 */
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type PairingCode = z.infer<typeof pairingCodeSchema>;

/** 配对申请中被申请方看到的内容；全部来自发起方自己的声明与签名公钥。 */
export const pairingRequestSchema = z
  .object({
    pairRequestId: z.string().min(8).max(80),
    requester: z
      .object({
        deviceId: pairedDeviceIdSchema,
        displayName: z.string().trim().min(1).max(80),
        platform: pairedDevicePlatformSchema,
        appVersion: z.string().max(40),
        publicKey: pairedDevicePublicKeySchema,
        /** 产品归属；旧端缺省按官方处理。不进入签名载荷，避免破坏与既有中继/旧端的兼容。 */
        productId: pairedDeviceProductIdSchema.optional(),
        /** 角色属于签名身份；旧桌面 v1 请求缺省。 */
        clientRole: pairedDeviceClientRoleSchema.optional(),
      })
      .strict(),
    /** Unix 毫秒。 */
    requestedAt: z.number().int().positive(),
    /** 发起方设备私钥对 pairingRequestSigningPayload(requester) 的 Ed25519 签名（base64）。 */
    signature: z.string().min(1).max(200),
    /** ZP2/ZP3 绑定的 LAN/relay 目标令牌；中继只透传，目标 Main 校验且不消费。 */
    pairingToken: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .optional(),
  })
  .strict();
export type PairingRequest = z.infer<typeof pairingRequestSchema>;
export type PairingRequester = PairingRequest["requester"];

/** 配对申请的签名对象：字段顺序固定，两端与中继都用同一个函数拼。 */
export function pairingRequestSigningPayload(
  requester: PairingRequester,
): string {
  if (requester.clientRole === "controller") {
    return [
      "zcode-paired-pair/v2",
      requester.deviceId,
      requester.displayName,
      requester.platform,
      requester.appVersion,
      requester.publicKey,
      "controller",
    ].join("\n");
  }
  return [
    "zcode-paired-pair/v1",
    requester.deviceId,
    requester.displayName,
    requester.platform,
    requester.appVersion,
    requester.publicKey,
  ].join("\n");
}

/** 本机设备信息：用于设置页展示与让对端发起配对。inboundPort 为 null 表示本机未开启入站监听。 */
export const pairedDeviceSelfSchema = z
  .object({
    deviceId: pairedDeviceIdSchema,
    displayName: z.string().min(1).max(80),
    platform: pairedDevicePlatformSchema,
    publicKey: pairedDevicePublicKeySchema,
    inboundPort: z.number().int().positive().nullable(),
    /** 中枢殿中继地址；未配置为 null。 */
    relayUrl: z.string().url().nullable(),
    /** 中继当前是否已完成鉴权。 */
    relayOnline: z.boolean(),
  })
  .strict();
export type PairedDeviceSelf = z.infer<typeof pairedDeviceSelfSchema>;
