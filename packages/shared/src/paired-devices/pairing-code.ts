/** 统一配对码；ZP2 保留短时兼容，ZP3 使用目标端持久保存、手动轮换的长期令牌。 */
import { z } from "zod";
import { pairedDeviceIdSchema } from "./contract.js";

/** 单一配对入口的两条承载信息；令牌仍由目标 Main 唯一消费。 */
export const unifiedPairingCodePayloadSchema = z
  .object({
    v: z.literal(2),
    lan: z.lazy(() => lanPairingCodePayloadSchema),
    relayCode: z
      .string()
      .regex(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$/)
      .optional(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export const persistentUnifiedPairingCodePayloadSchema = z.object({
  v: z.literal(3),
  deviceId: pairedDeviceIdSchema,
  hosts: z.array(z.string().min(1).max(64)).min(1).max(8),
  port: z.number().int().min(1).max(65535),
  token: z.string().regex(/^[0-9a-f]{32}$/),
  relayCode: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$/).optional(),
}).strict();
export type UnifiedPairingCodePayload =
  | z.infer<typeof unifiedPairingCodePayloadSchema>
  | z.infer<typeof persistentUnifiedPairingCodePayloadSchema>;

export function encodeUnifiedPairingCode(payload: UnifiedPairingCodePayload): string {
  const parsed = payload.v === 3
    ? persistentUnifiedPairingCodePayloadSchema.parse(payload)
    : unifiedPairingCodePayloadSchema.parse(payload);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed));
  return `${payload.v === 3 ? "ZP3" : "ZP2"}-${btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "")}`;
}

export function decodeUnifiedPairingCode(input: string): UnifiedPairingCodePayload | null {
  const compact = input.trim().replace(/\s/g, "");
  const version = compact.startsWith("ZP3-") ? 3 : compact.startsWith("ZP2-") ? 2 : 0;
  if (!version || compact.length > 16384) return null;
  try {
    // 新格式不插入分组分隔符，避免把 base64url 自身的 '-' 当成分隔符丢掉。
    const body = compact.slice(4).replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(body + "=".repeat((4 - (body.length % 4)) % 4));
    const decoded: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))));
    if (version === 3) {
      const value = persistentUnifiedPairingCodePayloadSchema.safeParse(decoded);
      return value.success ? value.data : null;
    }
    const value = unifiedPairingCodePayloadSchema.safeParse(decoded);
    if (!value.success || value.data.expiresAt > value.data.lan.expiresAt) return null;
    return value.data;
  } catch {
    return null;
  }
}

export const lanPairingCodePayloadSchema = z
  .object({
    v: z.literal(1),
    deviceId: pairedDeviceIdSchema,
    /** 目标端本机的局域网地址候选；发起方逐个尝试。 */
    hosts: z.array(z.string().min(1).max(64)).min(1).max(8),
    port: z.number().int().min(1).max(65535),
    /** 32 位 hex 的一次性令牌；目标端只在内存里保存未过期的令牌。 */
    token: z.string().regex(/^[0-9a-f]{32}$/),
    /** Unix 毫秒。 */
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type LanPairingCodePayload = z.infer<typeof lanPairingCodePayloadSchema>;
export const persistentLanPairingCodePayloadSchema = persistentUnifiedPairingCodePayloadSchema.omit({ relayCode: true });
export type PersistentLanPairingCodePayload = z.infer<typeof persistentLanPairingCodePayloadSchema>;

/** 展示分组长度：6 字符一组，便于口头核对与分行显示。 */
const GROUP_SIZE = 6;

export function encodeLanPairingCode(payload: LanPairingCodePayload): string {
  const parsed = lanPairingCodePayloadSchema.parse(payload);
  // shared 包同时运行在浏览器与 Node，不能依赖 Buffer；用全局 atob/btoa + TextEncoder。
  const bytes = new TextEncoder().encode(JSON.stringify(parsed));
  const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  const compact = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `ZP1-${compact.match(new RegExp(`.{1,${GROUP_SIZE}}`, "g"))?.join("-") ?? compact}`;
}

/** 容忍换行与空格；码的主体区分大小写，不能整体转大写。 */
export function decodeLanPairingCode(input: string): LanPairingCodePayload | null {
  const trimmed = input.trim();
  if (!trimmed.toUpperCase().startsWith("ZP1-")) return null;
  const compact = trimmed.slice(4).replace(/[\s-]/g, "");
  // base64url 本身区分大小写；这里原样解码，不强制转换。
  const normalized = compact.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = lanPairingCodePayloadSchema.safeParse(
      JSON.parse(new TextDecoder().decode(bytes)),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
