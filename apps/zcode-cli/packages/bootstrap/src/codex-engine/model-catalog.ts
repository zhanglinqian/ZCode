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

const localCatalogSchema = z.object({
  models: z.array(
    z.object({
      slug: z.string().min(1),
      display_name: z.string().optional(),
      visibility: z.string().optional(),
      supported_reasoning_levels: z.array(z.object({ effort: effortSchema })).optional(),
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
  /** 只读已有缓存；过期视为没有。目录到达前界面不阻塞。 */
  peek(): CodexModelCatalog | null;
  /** 取目录：实时优先，未取得回落本地目录；并发调用合并为一次。 */
  get(): Promise<CodexModelCatalog | null>;
}

/** 实时：启动一次 app-server 取 model/list。空结果、超时、错误都按未取得处理。 */
async function readLive(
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
          .array(z.object({ id: z.string().min(1), displayName: z.string().optional(), hidden: z.boolean().optional(), supportedReasoningEfforts: z.array(z.object({ reasoningEffort: effortSchema })).optional(), defaultReasoningEffort: effortSchema.optional() }))
          .safeParse(entries);
        if (!parsed.success) { reason = "invalid-model"; return null; }
        reason = "empty";
        return parsed.data
          .filter((entry) => !entry.hidden)
          .map((entry) => ({ id: entry.id, displayName: entry.displayName, ...(entry.supportedReasoningEfforts ? { reasoningEfforts: entry.supportedReasoningEfforts.map((item) => item.reasoningEffort) } : {}), ...(entry.defaultReasoningEffort ? { defaultReasoningEffort: entry.defaultReasoningEffort } : {}) }));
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
            .map((entry) => ({ id: entry.slug, displayName: entry.display_name, ...(entry.supported_reasoning_levels ? { reasoningEfforts: entry.supported_reasoning_levels.map((item) => item.effort) } : {}), ...(entry.default_reasoning_level ? { defaultReasoningEffort: entry.default_reasoning_level } : {}) })),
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

  const refresh = async (): Promise<CodexModelCatalog | null> => {
    const fetchedAt = now();
    try {
      const runtime = await resolveRuntime();
      const live = await readLive(runtime, liveTimeoutMs, options.onLiveFailure);
      const entries = live ?? (await readLocal(runtime, liveTimeoutMs));
      // 目录为空与未取得等价：界面不能把「没有任何模型」当成一份有效目录。
      cached =
        entries && entries.length > 0
          ? { source: live ? "live" : "local", fetchedAt, models: entries }
          : null;
    } catch {
      // 运行时不可解析或不可执行：目录未知，不自动安装也不切回别的引擎。
      cached = null;
    }
    // 兜底后尽早复查在线目录，两路失败时避免连续拉起子进程。
    const retryMs = cached ? 30_000 : 5_000;
    refreshAfter = now() + (cached?.source === "live" ? ttlMs : Math.min(ttlMs, retryMs));
    return cached;
  };

  return {
    peek() {
      return now() < refreshAfter ? cached : null;
    },
    get() {
      if (now() < refreshAfter) return Promise.resolve(cached);
      inFlight ??= refresh().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}
