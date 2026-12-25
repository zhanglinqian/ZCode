import { z } from "zod";
import type { CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { AppServer } from "./app-server.js";
import { resolveDshApiKey } from "./dsh-credentials.js";
import { resolveCodexRuntime } from "./runtime.js";

const windowSchema = z
  .object({
    usedPercent: z.number(),
    windowDurationMins: z.number().nullable().optional(),
    resetsAt: z.number().nullable().optional(),
  })
  .passthrough();
const rateLimitsSchema = z
  .object({
    planType: z.string().nullable().optional(),
    primary: windowSchema.nullable().optional(),
    secondary: windowSchema.nullable().optional(),
    credits: z
      .object({
        hasCredits: z.boolean(),
        unlimited: z.boolean(),
        balance: z.string().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();
const resetCreditSchema = z
  .object({
    id: z.string(),
    resetType: z.string(),
    status: z.string(),
    grantedAt: z.number(),
    expiresAt: z.number().nullable().optional(),
    title: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
  })
  .passthrough();
const resetCreditsSchema = z
  .object({
    availableCount: z.number(),
    credits: z.array(resetCreditSchema).nullable().optional(),
  })
  .passthrough();
const quotaResponseSchema = z
  .object({
    rateLimits: rateLimitsSchema.nullable().optional(),
    rateLimitResetCredits: resetCreditsSchema.nullable().optional(),
  })
  .passthrough();

/** 读取 Codex ChatGPT 账号的额度窗口；字段按上游原值读入，只做单位换算与范围收敛。 */
export async function readCodexQuota(): Promise<CodexManagementResult> {
  let server: AppServer | undefined;
  const timeout = setTimeout(() => void server?.close().catch(() => {}), 15000);
  try {
    server = new AppServer(process.cwd(), await resolveCodexRuntime());
    await server.request("initialize", { clientInfo: { name: "fenjue_quota", version: "1" } });
    server.send({ method: "initialized" });
    const { rateLimits, rateLimitResetCredits } = quotaResponseSchema.parse(
      await server.request("account/rateLimits/read", {}),
    );
    if (!rateLimits && !rateLimitResetCredits)
      return { kind: "error", reason: "quotaUnavailable" };
    const windows: Array<{
      key: "primary" | "secondary";
      usedPercent: number;
      windowMinutes: number | null;
      resetsAt: number | null;
    }> = [];
    for (const key of ["primary", "secondary"] as const) {
      const window = rateLimits?.[key];
      if (!window) continue;
      windows.push({
        key,
        usedPercent: Math.max(0, Math.min(100, window.usedPercent)),
        windowMinutes: window.windowDurationMins ?? null,
        // 上游 resetsAt 是 Unix 秒，界面统一用毫秒时间戳。
        resetsAt: typeof window.resetsAt === "number" ? window.resetsAt * 1000 : null,
      });
    }
    if (!windows.length && !rateLimits?.credits?.hasCredits && !rateLimitResetCredits)
      return { kind: "error", reason: "quotaUnavailable" };
    return {
      kind: "quota",
      ...(rateLimits?.planType ? { plan: rateLimits.planType } : {}),
      windows,
      ...(rateLimits?.credits
        ? {
            credits: {
              hasCredits: rateLimits.credits.hasCredits,
              unlimited: rateLimits.credits.unlimited,
              balance: rateLimits.credits.balance ?? null,
            },
          }
        : {}),
      ...(rateLimitResetCredits
        ? {
            resetCredits: {
              availableCount: Math.max(0, Math.trunc(rateLimitResetCredits.availableCount)),
              credits:
                rateLimitResetCredits.credits?.map((credit) => ({
                  id: credit.id,
                  resetType: credit.resetType,
                  status: credit.status,
                  // 上游时间戳为 Unix 秒，界面统一用毫秒。
                  grantedAt: credit.grantedAt * 1000,
                  expiresAt:
                    typeof credit.expiresAt === "number" ? credit.expiresAt * 1000 : null,
                  title: credit.title ?? null,
                  description: credit.description ?? null,
                })) ?? null,
            },
          }
        : {}),
      checkedAt: Date.now(),
    };
  } catch {
    return { kind: "error", reason: "quotaFailed" };
  } finally {
    clearTimeout(timeout);
    if (server) await server.close().catch(() => {});
  }
}

const toAmount = (value: unknown): number | undefined => {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};
const balanceEntrySchema = z
  .object({
    currency: z.string().optional(),
    total_balance: z.unknown(),
    granted_balance: z.unknown().optional(),
    topped_up_balance: z.unknown().optional(),
  })
  .passthrough();
const dshBalanceSchema = z
  .object({
    is_available: z.boolean().optional(),
    balance_infos: z.array(balanceEntrySchema).optional(),
  })
  .passthrough();

/**
 * 用 DSH 执行所用的 DeepSeek API Key 查询官方余额接口。
 * 与 DSH credential seam 同源（保存文件优先，环境变量回退）；未配置 Key 时明确返回不可用。
 */
export async function readDshQuota(): Promise<CodexManagementResult> {
  const key = await resolveDshApiKey();
  if (!key) return { kind: "error", reason: "quotaUnavailable" };
  const base = process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com";
  let url: string;
  try {
    const parsed = new URL("/user/balance", base);
    if (!/^https?:$/u.test(parsed.protocol)) return { kind: "error", reason: "quotaFailed" };
    url = parsed.toString();
  } catch {
    return { kind: "error", reason: "quotaFailed" };
  }
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return { kind: "error", reason: "quotaFailed" };
    const parsed = dshBalanceSchema.parse(await response.json());
    const balances: Array<{
      currency: string;
      totalBalance: number;
      grantedBalance: number;
      toppedUpBalance: number;
    }> = [];
    for (const entry of parsed.balance_infos ?? []) {
      const currency = entry.currency?.trim().toUpperCase();
      const totalBalance = toAmount(entry.total_balance);
      if (!currency || totalBalance === undefined) continue;
      balances.push({
        currency,
        totalBalance,
        grantedBalance: toAmount(entry.granted_balance) ?? 0,
        toppedUpBalance: toAmount(entry.topped_up_balance) ?? 0,
      });
    }
    if (!balances.length) return { kind: "error", reason: "quotaFailed" };
    return {
      kind: "dshQuota",
      available: parsed.is_available !== false,
      balances,
      checkedAt: Date.now(),
    };
  } catch {
    return { kind: "error", reason: "quotaFailed" };
  }
}

const consumeOutcomeSchema = z
  .object({
    outcome: z.enum(["reset", "nothingToReset", "noCredit", "alreadyRedeemed"]),
  })
  .passthrough();

/** 消费一张重置卡；同一逻辑尝试必须复用同一个 idempotencyKey，避免重试重复消耗。 */
export async function consumeResetCredit(params: {
  idempotencyKey: string;
  creditId?: string | null;
}): Promise<CodexManagementResult> {
  let server: AppServer | undefined;
  const timeout = setTimeout(() => void server?.close().catch(() => {}), 30000);
  try {
    server = new AppServer(process.cwd(), await resolveCodexRuntime());
    await server.request("initialize", { clientInfo: { name: "fenjue_reset_credit", version: "1" } });
    server.send({ method: "initialized" });
    const payload: Record<string, unknown> = { idempotencyKey: params.idempotencyKey };
    const creditId = params.creditId?.trim();
    if (creditId) payload.creditId = creditId;
    const { outcome } = consumeOutcomeSchema.parse(
      await server.request("account/rateLimitResetCredit/consume", payload),
    );
    return { kind: "resetCredit", outcome };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/authentication required|not logged in|login/iu.test(message))
      return { kind: "error", reason: "quotaUnavailable" };
    return { kind: "error", reason: "quotaConsumeFailed" };
  } finally {
    clearTimeout(timeout);
    if (server) await server.close().catch(() => {});
  }
}
