import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { z } from "zod";
import type { CodexModelCatalog } from "@zcode/shared/zcode-protocol-v4";
import { AppServer } from "./app-server.js";
import { resolveCodexRuntime, codexProcessEnv } from "./runtime.js";

const DEFAULT_TTL_MS = 10 * 60_000;
const DEFAULT_LIVE_TIMEOUT_MS = 6_000;
/** `codex debug models` 的输出接近 1MB，默认 maxBuffer 不够。 */
const LOCAL_OUTPUT_LIMIT = 32 * 1024 * 1024;

import { codexReasoningEffortSchema as effortSchema } from "@zcode/shared/model-selection";

// 0.179.0 的两种目录都可能列出 persistent，旧执行协议无法提交它。
// 只在能力列表投影时排除这一项，未知值和默认档位仍严格校验。
const advertisedEffort = effortSchema.or(z.literal("persistent"));

const localCatalogSchema = z.object({
  models: z.array(
    z.object({
      slug: z.string().min(1),
      display_name: z.string().optional(),
      visibility: z.string().optional(),
      supported_reasoning_levels: z.array(z.object({ effort: advertisedEffort })).optional(),
      default_reasoning_level: effortSchema.optional(),
    }),
  ),
});

export interface CodexModelCatalogOptions {
  onLiveFailure?: (event: { stage: string; reason: string; elapsedMs: number; stageMs: number }) => void;
  ttlMs?: number;
  liveTimeoutMs?: number;
  now?: () => number;
  runtime?: () => Promise<{ executable: string; additionalPath?: string }>;
}

export interface CodexModelCatalogReader {
  /** 主动读取跳过 TTL，仍合并正在进行的查询。 */
  reset(): Promise<CodexModelCatalog | null>;
  refresh(): Promise<CodexModelCatalog | null>;
  status(): { stale: boolean; failure?: "timeout" | "unavailable" | "changed" };
  peek(): CodexModelCatalog | null;
  /** 取目录：实时优先，未取得回落本地目录；并发调用合并为一次。 */
  get(): Promise<CodexModelCatalog | null>;
}

/** 实时：启动一次 app-server 取 model/list。空结果、超时、错误都按未取得处理。 */
export async function readLive(
  runtime: { executable: string; additionalPath?: string },
  timeoutMs: number,
  onFailure: CodexModelCatalogOptions["onLiveFailure"],
): Promise<CodexModelCatalog["models"] | null> {
  const start = performance.now();
  let stageStart = start;
  let stage = "initialize";
  let reason = "rpc-error";
  let succeeded = false;
  const server = new AppServer(process.cwd(), runtime);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => { reason = "timeout"; resolve(null); }, timeoutMs);
    });
    const models = await Promise.race([
      (async () => {
        await server.request("initialize", {
          clientInfo: { name: "fenjue_model_catalog", version: "1" },
          capabilities: { experimentalApi: true },
        });
        stage = "model/list";
        stageStart = performance.now();
        server.send({ method: "initialized" });
        // 随包协议使用 data 分页；旧实现读取 models 会把有效实时目录当成空目录。
        const entries: unknown[] = [];
        const seen = new Set<string>();
        let cursor: string | null = null;
        do {
          const response: unknown = await server.request("model/list", cursor ? { cursor } : {});
          const page = z.object({ data: z.array(z.unknown()), nextCursor: z.string().min(1).nullable() }).safeParse(response);
          if (!page.success) { reason = "invalid-page"; return null; }
          for (const entry of page.data.data) entries.push(entry);
          cursor = page.data.nextCursor;
          if (cursor && seen.has(cursor)) { reason = "repeated-cursor"; return null; }
          if (cursor) seen.add(cursor);
        } while (cursor);
        // model/list 条目形如 { id, model: "<slug>", displayName, hidden, isDefault }。
        const parsed = z
          .array(z.object({ id: z.string().min(1), displayName: z.string().optional(), hidden: z.boolean().optional(), supportedReasoningEfforts: z.array(z.object({ reasoningEffort: advertisedEffort })).optional(), defaultReasoningEffort: effortSchema.optional() }))
          .safeParse(entries);
        if (!parsed.success) { reason = "invalid-model"; return null; }
        reason = "empty";
        return parsed.data
          .filter((entry) => !entry.hidden)
          .map((entry) => ({ id: entry.id, displayName: entry.displayName, ...(entry.supportedReasoningEfforts ? { reasoningEfforts: entry.supportedReasoningEfforts.map((item) => item.reasoningEffort).filter((value) => value !== "persistent") } : {}), ...(entry.defaultReasoningEffort ? { defaultReasoningEffort: entry.defaultReasoningEffort } : {}) }));
      })(),
      timeout,
    ]);
    succeeded = Boolean(models?.length);
    return models && models.length > 0 ? models : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (!succeeded) {
      const end = performance.now();
      onFailure?.({ stage, reason, elapsedMs: Math.round(end - start), stageMs: Math.round(end - stageStart) });
    }
    await server.close().catch(() => undefined);
  }
}

/** 兜底：`codex debug models` 输出内置目录，不联网、不要求登录。 */
async function readLocal(
  runtime: { executable: string; additionalPath?: string },
  timeoutMs: number,
): Promise<CodexModelCatalog["models"] | null> {
  const shell = process.platform === "win32" && !/\.exe$/iu.test(runtime.executable);
  return new Promise((resolve) => {
    execFile(
      runtime.executable,
      ["debug", "models"],
      {
        env: codexProcessEnv(runtime),
        windowsHide: true,
        shell,
        timeout: timeoutMs,
        maxBuffer: LOCAL_OUTPUT_LIMIT,
      },
      (error, stdout) => {
        if (error) return resolve(null);
        const parsed = localCatalogSchema.safeParse(parseJson(stdout));
        if (!parsed.success) return resolve(null);
        resolve(
          parsed.data.models
            .filter((entry) => entry.visibility !== "hide")
            .map((entry) => ({ id: entry.slug, displayName: entry.display_name, ...(entry.supported_reasoning_levels ? { reasoningEfforts: entry.supported_reasoning_levels.map((item) => item.effort).filter((value) => value !== "persistent") } : {}), ...(entry.default_reasoning_level ? { defaultReasoningEffort: entry.default_reasoning_level } : {}) })),
        );
      },
    );
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 目录缓存归本实例所有；v4 gateway 持有进程级单例，界面与 Host 不另存第二份。 */
export function createCodexModelCatalog(options: CodexModelCatalogOptions = {}): CodexModelCatalogReader {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const liveTimeoutMs = options.liveTimeoutMs ?? DEFAULT_LIVE_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const resolveRuntime = options.runtime ?? (() => resolveCodexRuntime());
  let cached: CodexModelCatalog | null = null;
  let refreshAfter = -Infinity;
  let inFlight: Promise<CodexModelCatalog | null> | null = null;

  let scope: string | undefined;
  let stale = false;
  let failure: "timeout" | "unavailable" | "changed" | undefined;

  // 外部登录会在同一个 CODEX_HOME 替换登录材料。仅比较元数据，不读取凭据。
  async function identity(executable: string) {
    const home = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
    const stamps = await Promise.all([executable, join(home, "config.toml"), join(home, "auth.json")].map(async (path) => {
      try {
        const file = await stat(path, { bigint: true });
        return [file.ino, file.mtimeNs, file.ctimeNs, file.size].join(":");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
        throw error;
      }
    }));
    return { key: JSON.stringify([executable, home, ...stamps]), known: Boolean(stamps[2]) };
  }

  async function read() {
    try {
      const runtime = await resolveRuntime();
      const before = await identity(runtime.executable);
      if (scope !== before.key) {
        cached = null;
        refreshAfter = -Infinity;
        scope = before.key;
      }
      if (!requested && now() < refreshAfter) return cached;
      failure = undefined;
      stale = false;
      const live = await readLive(runtime, liveTimeoutMs, (event) => {
        failure = event.reason === "timeout" ? "timeout" : "unavailable";
        options.onLiveFailure?.(event);
      });
      const entries = live ?? (await readLocal(runtime, liveTimeoutMs));
      if ((await identity(runtime.executable)).key !== before.key) {
        // 换号前发起的请求不能把旧目录写回新身份。
        cached = null;
        failure = "changed";
        refreshAfter = -Infinity;
        return null;
      }
      if (entries?.length) {
        cached = { source: live ? "live" : "local", fetchedAt: now(), models: entries };
      } else {
        if (!before.known) cached = null;
        stale = Boolean(cached);
        failure ??= "unavailable";
      }
    } catch {
      cached = null;
      stale = false;
      failure = "unavailable";
    }
    refreshAfter = now() + (cached && !stale
      ? cached.source === "live" ? ttlMs : Math.min(ttlMs, 30_000)
      : Math.min(ttlMs, 5_000));
    return cached;
  }

  // 普通读取可能还在异步核对身份。此时手动刷新也要跳过 TTL。
  let requested = false;
  function load(force: boolean) {
    if (force) requested = true;
    inFlight ??= read().finally(() => {
      inFlight = null;
      requested = false;
    });
    return inFlight;
  }
  return {
    peek: () => now() < refreshAfter ? cached : null,
    get: () => load(false),
    async reset() {
      // 账号可能只存在系统钥匙串。等待旧查询结束，再清空旧身份缓存，防止失败时沿用旧目录。
      await inFlight;
      cached = null;
      scope = undefined;
      return load(true);
    },
    refresh: () => load(true),
    status: () => ({ stale, failure }),
  };
}
