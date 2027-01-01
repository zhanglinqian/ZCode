/**
 * 中枢殿中继的 wire 契约。中继只做：设备登记与鉴权、短配对码、配对申请转交、
 * 在线状态、以及设备间字节流的转发。它看不到 RPC 内容——转发的字节已经过设备间
 * 端到端会话加密（见 deviceSessionCrypto）。
 */
import { z } from "zod";
import {
  pairedDeviceIdSchema,
  pairedDevicePlatformSchema,
  pairedDeviceRecordSchema,
  pairingRequestSchema,
} from "./contract.js";

export const relayErrorSchema = z
  .object({
    code: z.enum([
      "AUTH_FAILED",
      "PAIR_CODE_INVALID",
      "PAIR_CODE_EXPIRED",
      "NOT_PAIRED",
      "TARGET_OFFLINE",
      "TARGET_UNKNOWN",
      "RATE_LIMITED",
      "REVOKED",
      "PROTOCOL",
      "P2P_UNSUPPORTED",
      "P2P_RATE_LIMITED",
      "INTERNAL",
    ]),
    message: z.string().max(300),
    /** 可选：请求级关联 ID，便于两端日志对账；不含业务信息。 */
    requestId: z.string().max(80).optional(),
  })
  .strict();
export type RelayErrorCode = z.infer<typeof relayErrorSchema>["code"];

/**
 * 中继鉴权：设备用自己的私钥签名。首次出现的设备以签名里的公钥登记；
 * 已登记设备必须与登记公钥一致。签名对象固定为 relayAuthSigningPayload。
 */
export const relayAuthMessageSchema = z
  .object({
    type: z.literal("auth"),
    deviceId: pairedDeviceIdSchema,
    /**
     * 连接角色：main = 设备主进程（接收配对申请与入站字节流），host = 发起连接的进程。
     * 同一设备每种角色只保留一条连接，后上的替换先上的；入站消息只投递给 main。
     */
    role: z.enum(["main", "host"]),
    /** 16 字节随机数的 base64；中继在短窗口内拒绝重放。 */
    nonce: z.string().min(16).max(64),
    /** Unix 毫秒；偏离中继时钟超过 ±5 分钟即拒绝。 */
    timestamp: z.number().int().positive(),
    /** Ed25519 签名，base64。 */
    signature: z.string().min(1).max(200),
    /** 设备公开信息；首次登记时必填，之后可用于更新显示名与版本。 */
    device: z
      .object({
        displayName: z.string().trim().min(1).max(80),
        platform: pairedDevicePlatformSchema,
        appVersion: z.string().max(40),
        publicKey: z.string().min(1).max(1024),
      })
      .strict()
      .optional(),
  })
  .strict();
export type RelayAuthMessage = z.infer<typeof relayAuthMessageSchema>;

/** 鉴权签名的签名对象；两端与中继用同一段文本。 */
export function relayAuthSigningPayload(
  deviceId: string,
  nonce: string,
  timestamp: number,
): string {
  return ["zcode-paired-relay-auth/v1", deviceId, nonce, String(timestamp)].join("\n");
}

/** 当前焚诀配对中继的默认产品命名空间；不带 auth.product 的旧端即归此值。 */
export const PAIRED_DEVICE_RELAY_PRODUCT_ID = "zcode";

const streamIdSchema = z.string().regex(/^[0-9a-f-]{36}$/);
/** 一段原始字节的 base64；单条不超过 512 KiB（更大的数据由上层分片）。 */
const streamDataSchema = z
  .string()
  .min(1)
  .max(720 * 1024);

/** P2P 协商短 id；与 WebRTC PeerConnection 生命周期一一对应。 */
export const pairedDeviceP2PNegotiationIdSchema = streamIdSchema;
/** opaque 的 base64 payload；SDP/ICE 由端点以协商密钥 AEAD 保护。单条限 128 KiB。 */
const p2pSignalPayloadSchema = z.string().min(1).max(128 * 1024);
const p2pSignalKindSchema = z.enum(["init", "accept", "data", "cancel"]);
const p2pNonceSchema = z.string().regex(/^[A-Za-z0-9+/]{22}==$/);
const p2pPublicKeySchema = z.string().min(48).max(100).regex(/^[A-Za-z0-9+/]+={0,2}$/);
export const pairedDeviceP2PInitSchema = z.strictObject({
  version: z.literal(1),
  nonce: p2pNonceSchema,
  ephemeralPublicKey: p2pPublicKeySchema,
});
export type PairedDeviceP2PInit = z.infer<typeof pairedDeviceP2PInitSchema>;
export const pairedDeviceP2PAcceptSchema = z.strictObject({
  version: z.literal(1),
  initiatorNonce: p2pNonceSchema,
  initiatorEphemeralPublicKey: p2pPublicKeySchema,
  responderNonce: p2pNonceSchema,
  responderEphemeralPublicKey: p2pPublicKeySchema,
});
export type PairedDeviceP2PAccept = z.infer<typeof pairedDeviceP2PAcceptSchema>;
const p2pSignalFields = {
  negotiationId: pairedDeviceP2PNegotiationIdSchema,
  sequence: z.number().int().min(0).max(64),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  kind: p2pSignalKindSchema,
  payload: p2pSignalPayloadSchema,
  /** Ed25519 签名 p2pSignalSigningPayload 的 base64。 */
  signature: z.string().min(1).max(200).regex(/^[A-Za-z0-9+/]+={0,2}$/),
};
export type PairedDeviceP2PSignalKind = z.infer<typeof p2pSignalKindSchema>;
export type PairedDeviceP2PSignalRole = "main" | "host";

/** Authenticated per-connection capability declaration; signed to avoid an on-path false upgrade. */
export function p2pCapabilitySigningPayload(
  deviceId: string,
  version: number,
  productId: string,
  role: PairedDeviceP2PSignalRole,
): string {
  return ["zcode-paired-p2p-capability/v1", deviceId, String(version), productId, role].join("\n");
}

export interface PairedDeviceP2PSignalSigningFields {
  negotiationId: string;
  sequence: number;
  issuedAt: number;
  expiresAt: number;
  kind: PairedDeviceP2PSignalKind;
  payload: string;
  productId: string;
  role: PairedDeviceP2PSignalRole;
}

/** 签名对象字段顺序固定，TypeScript/Dart/Go 用同一换行文本做跨语言合同。 */
export function p2pSignalSigningPayload(
  sourceDeviceId: string,
  targetDeviceId: string,
  fields: PairedDeviceP2PSignalSigningFields,
): string {
  return [
    "zcode-paired-p2p-signal/v1",
    sourceDeviceId,
    targetDeviceId,
    fields.productId,
    fields.role,
    fields.negotiationId,
    fields.kind,
    String(fields.sequence),
    String(fields.issuedAt),
    String(fields.expiresAt),
    fields.payload,
  ].join("\n");
}

const releaseUploadProductIdSchema = z.string().regex(/^[a-z0-9-]{1,40}$/);
const releaseUploadFields = {
  sourceDeviceId: pairedDeviceIdSchema,
  targetDeviceId: pairedDeviceIdSchema,
  role: z.enum(["main", "host"]),
  relayProductId: releaseUploadProductIdSchema,
  applicationProductId: releaseUploadProductIdSchema,
  purpose: z.literal("release-upload"),
  nonce: z.string().regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/),
};

const releaseUploadRejectReasonSchema = z.enum([
  "unsupported", "not-paired", "controller", "key-mismatch", "product-mismatch",
  "role-mismatch", "expired", "replay", "policy-denied", "signature-invalid",
]);

export const releaseUploadCapabilitySchema = z.strictObject({
  ...releaseUploadFields,
  type: z.literal("release-upload-capability"),
  version: z.literal(1),
  requestId: z.uuid(),
  kind: z.enum(["request", "ack", "reject"]),
  issuedAt: p2pSignalFields.issuedAt,
  expiresAt: p2pSignalFields.expiresAt,
  reason: releaseUploadRejectReasonSchema.optional(),
  signature: p2pSignalFields.signature,
}).refine((message) => (message.kind === "reject") === (message.reason !== undefined), {
  path: ["reason"],
  message: "Only a rejected capability carries a reason",
});
export type ReleaseUploadCapability = z.infer<typeof releaseUploadCapabilitySchema>;

export const releaseUploadSignalSchema = z.strictObject({
  ...p2pSignalFields,
  ...releaseUploadFields,
  type: z.literal("release-upload-signal"),
  transcriptVersion: z.literal(2),
  negotiationId: z.uuid(),
});
export type ReleaseUploadSignal = z.infer<typeof releaseUploadSignalSchema>;

export function releaseUploadCapabilitySigningPayload(message: Omit<ReleaseUploadCapability, "signature">): string {
  return [
    "zcode-paired-release-upload-capability/v1", message.requestId,
    message.sourceDeviceId, message.targetDeviceId, message.role,
    message.relayProductId, message.applicationProductId, message.purpose,
    message.nonce, String(message.issuedAt), String(message.expiresAt),
    message.kind, message.reason ?? "",
  ].join("\n");
}

export function releaseUploadSignalSigningPayload(message: Omit<ReleaseUploadSignal, "signature">): string {
  return [
    "zcode-paired-p2p-signal/v2", message.sourceDeviceId, message.targetDeviceId,
    message.role, message.relayProductId, message.applicationProductId, message.purpose,
    message.negotiationId, message.nonce, message.kind, String(message.sequence),
    String(message.issuedAt), String(message.expiresAt), message.payload,
  ].join("\n");
}

export const relayClientMessageSchema = z.discriminatedUnion("type", [
  relayAuthMessageSchema,
  releaseUploadCapabilitySchema,
  releaseUploadSignalSchema,
  z.object({ type: z.literal("ping"), clientTs: z.number().int().positive() }).strict(),
  /** 创建目标邀请码；persistent 码经哈希持久化，refresh 会替换该设备旧码。 */
  z.object({ type: z.literal("pair-code-create"), requestId: z.string().min(8).max(80), persistent: z.boolean().optional() }).strict(),
  /** 输入了对端短配对码的设备发起；中继校验码后转交给目标设备。 */
  z
    .object({
      type: z.literal("pair-request"),
      requestId: z.string().min(8).max(80),
      code: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$/),
      request: pairingRequestSchema,
    })
    .strict(),
  /** 被申请方裁决自己收到的请求；accept 时把自己的设备记录带回给发起方。 */
  z
    .object({
      type: z.literal("pair-resolve"),
      pairRequestId: z.string().min(8).max(80),
      accept: z.boolean(),
      device: pairedDeviceRecordSchema.optional(),
    })
    .strict(),
  /** 请求与另一台已配对设备建立一条字节流。 */
  z
    .object({
      type: z.literal("stream-open"),
      streamId: streamIdSchema,
      targetDeviceId: pairedDeviceIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("stream-frame"),
      streamId: streamIdSchema,
      data: streamDataSchema,
    })
    .strict(),
  z.object({ type: z.literal("stream-close"), streamId: streamIdSchema }).strict(),
  /** 当前已鉴权 WebSocket 连接声明支持的可选 P2P 协商版本；Relay 只保存在该在线连接对象上。 */
  z.object({
    type: z.literal("p2p-capability"),
    version: z.literal(1),
    signature: z.string().min(1).max(200).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  }).strict(),
  /** 对已配对目标发送签名且 opaque 的 P2P 协商帧；payload 是上层加密后的 Base64。 */
  z.object({
    type: z.literal("p2p-signal"),
    targetDeviceId: pairedDeviceIdSchema,
    ...p2pSignalFields,
  }).strict(),
  /** 撤销与某台设备的配对；中继删除配对关系并通知对方。 */
  z.object({ type: z.literal("revoke"), targetDeviceId: pairedDeviceIdSchema }).strict(),
  /**
   * 向中继声明「本机已与 targetDeviceId 配对」（局域网配对不经中继，中继并不知道）。
   * 两侧都声明后中继才登记配对关系并放行字节流；设备每次鉴权成功后全量重新声明。
   */
  z.object({ type: z.literal("pair-sync"), targetDeviceId: pairedDeviceIdSchema }).strict(),
]);
export type RelayClientMessage = z.infer<typeof relayClientMessageSchema>;

export const relayServerMessageSchema = z.discriminatedUnion("type", [
  releaseUploadCapabilitySchema,
  releaseUploadSignalSchema,
  z
    .object({
      type: z.literal("auth_ack"),
      deviceId: pairedDeviceIdSchema,
      /** Unix 毫秒。 */
      serverTs: z.number().int().positive(),
    })
    .strict(),
  z.object({ type: z.literal("pong"), clientTs: z.number().int().positive() }).strict(),
  z
    .object({
      type: z.literal("pair-code"),
      requestId: z.string().min(8).max(80),
      code: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$/),
      expiresAt: z.number().int().positive(),
    })
    .strict(),
  /** 发起方收到：申请已转交 / 已被接受 / 已被拒绝 / 已过期（拒绝不附理由）。 */
  z
    .object({
      type: z.literal("pair-result"),
      /** 仅「已转交」时回带发起当次的 requestId；裁决结果只靠 pairRequestId 关联。 */
      requestId: z.string().min(8).max(80).optional(),
      pairRequestId: z.string().min(8).max(80).optional(),
      outcome: z.enum(["delivered", "accepted", "rejected", "expired", "unknown"]),
      /** 仅 accepted 时出现：被申请方的设备记录，供发起方落库。 */
      peer: pairedDeviceRecordSchema.optional(),
    })
    .strict(),
  /** 被申请方收到新的配对申请。 */
  z
    .object({
      type: z.literal("pair-incoming"),
      pairRequestId: z.string().min(8).max(80),
      request: pairingRequestSchema,
    })
    .strict(),
  /** 在线状态只推给已配对的对端。 */
  z
    .object({
      type: z.literal("presence"),
      deviceId: pairedDeviceIdSchema,
      online: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal("stream-open"),
      streamId: streamIdSchema,
      sourceDeviceId: pairedDeviceIdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("stream-frame"),
      streamId: streamIdSchema,
      data: streamDataSchema,
    })
    .strict(),
  z.object({ type: z.literal("stream-close"), streamId: streamIdSchema }).strict(),
  z.object({ type: z.literal("p2p-capability-ack"), version: z.literal(1) }).strict(),
  /** Relay 附加经过鉴权的 sourceDeviceId；签名载荷以同一裸 deviceId 校验。 */
  z.object({
    type: z.literal("p2p-signal"),
    sourceDeviceId: pairedDeviceIdSchema,
    targetDeviceId: pairedDeviceIdSchema,
    ...p2pSignalFields,
  }).strict(),
  /** 对端撤销了与本机的配对；本机应删除它的设备记录。 */
  z.object({ type: z.literal("revoked"), byDeviceId: pairedDeviceIdSchema }).strict(),
  z.object({ type: z.literal("error"), error: relayErrorSchema }).strict(),
]);
export type RelayServerMessage = z.infer<typeof relayServerMessageSchema>;

/** 一条流上单次转发的字节上限，两端分片要保持一致。 */
export const RELAY_STREAM_CHUNK_BYTES = 512 * 1024;
