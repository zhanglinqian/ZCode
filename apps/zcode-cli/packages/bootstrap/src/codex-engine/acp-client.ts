import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { ModelEvent, ModelRequest, ToolCallId } from "@zcode/contracts";
import type { CodexEngineOptions } from "./contract.js";
import { projectCodexToolOutput } from "./output.js";

/**
 * 标准 ACP（Agent Client Protocol，stdio NDJSON）回合客户端：WorkBuddy CLI（codebuddy --acp）与
 * MiniMax Code（mcode acp）共用。每回合一个子进程：initialize → session/new → 按引擎设置配置项
 * （模型/权限）→ session/prompt → session/update 投影为 ModelEvent → session/request_permission
 * 经调用方审批。历史以拼接文本随 prompt 发送，焚诀 SessionStore 仍是唯一历史事实源。
 * 握手事实（2026-12-23 实测）：两者 protocolVersion=1，均支持 session/set_config_option
 * {sessionId, configId, value}；DSH 自己的 dsh-acp.ts 仍保留旧实现，不在本次迁移范围。
 */
export interface AcpConfigOption {
  type?: string;
  id: string;
  name?: string;
  category?: string;
  currentValue?: unknown;
  options?: Array<{ optionId?: string; value?: string; kind?: string; name?: string }>;
}
export interface AcpEngineAdapter {
  /** 错误文案与日志里的引擎名，例如 "WorkBuddy CLI"。 */
  readonly label: string;
  /** 工具卡片上的工具名。 */
  readonly toolName: string;
  resolveCommand(cwd: string): Promise<{ command: string; args: string[]; env: NodeJS.ProcessEnv }>;
  /** session/new 之后、prompt 之前：按引擎方式设置模型与权限；不可用直接抛错。 */
  configure(context: {
    sessionId: string;
    configOptions: AcpConfigOption[];
    modelId: string;
    setConfig(configId: string, value: string): Promise<AcpConfigOption[]>;
  }): Promise<void>;
}
export type AcpApprove = (message: { method: string; params?: unknown }, signal: AbortSignal) => Promise<boolean>;

/** 子进程环境白名单：共用用户配置目录（HOME 不隔离），但不透传焚诀自身变量与凭据。 */
const ENV_ALLOW = new Set([
  "PATH", "HOME", "USERPROFILE", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "SHELL", "USER", "LOGNAME", "USERNAME",
  "TMPDIR", "TEMP", "TMP", "SystemRoot", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "MISE_DATA_DIR",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
]);
export function acpChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOW) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function compareVersionDesc(left: string, right: string): number {
  const parse = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (b[index] ?? 0) - (a[index] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

/**
 * 运行 CLI 脚本所需的 Node：显式覆盖 → 兼容的非 Electron 进程自身 → 当前用户 mise 安装里
 * 满足版本约束的最高版本。找不到返回 undefined，由调用方按引擎文案报错；不自动下载。
 */
export function resolveAcpNode(
  options: {
    override?: string;
    satisfies?: (version: string) => boolean;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): string | undefined {
  const override = options.override?.trim();
  if (override) {
    if (!isAbsolute(override)) throw new Error("Node override must be an absolute path");
    return override;
  }
  const satisfies = options.satisfies ?? (() => true);
  const platform = options.platform ?? process.platform;
  if (!process.versions.electron && satisfies(process.version)) return process.execPath;
  const env = options.env;
  // 修复：Windows 的 mise 默认目录是 %LOCALAPPDATA%\mise（与 dsh-manager 的 miseNode 一致），
  // 原来的 ~/.local/share/mise 只存在于 macOS/Linux，Windows 打包版因此找不到 Node。
  const base =
    env?.MISE_DATA_DIR?.trim() ||
    (platform === "win32"
      ? join(env?.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local"), "mise")
      : join(homedir(), ".local", "share", "mise"));
  const root = join(base, "installs", "node");
  let versions: string[] = [];
  try {
    versions = readdirSync(root).filter((version) => satisfies(version)).sort(compareVersionDesc);
  } catch {
    return undefined;
  }
  for (const version of versions) {
    const bin = join(root, version, platform === "win32" ? "node.exe" : "bin/node");
    if (existsSync(bin)) return bin;
  }
  return undefined;
}

/** 读脚本首行判断 shebang：node 脚本必须用显式 node 运行（Electron 进程的 PATH 里未必有 node）。 */
export function scriptCommand(cliPath: string, node: string | undefined): { command: string; args: string[] } {
  let firstLine = "";
  try {
    const fd = openSync(cliPath, "r");
    try {
      const buffer = Buffer.alloc(256);
      const bytes = readSync(fd, buffer, 0, 256, 0);
      firstLine = buffer.subarray(0, bytes).toString("utf8").split("\n")[0] ?? "";
    } finally {
      closeSync(fd);
    }
  } catch {
    firstLine = "";
  }
  if (firstLine.startsWith("#!") && /node/iu.test(firstLine)) {
    if (!node) throw new Error("requires compatible Node.js");
    return { command: node, args: [cliPath] };
  }
  return { command: cliPath, args: [] };
}

/**
 * Windows 上 npm 安装的 CLI 入口是 `.cmd`/`.bat` shim，Node 24 直接 spawn/execFile 会报 EINVAL；
 * 改由 cmd.exe 显式启动。参数逐个加引号并拒绝引号、换行、NUL 与 `%`，避免 cmd 变量展开或断开引号。
 * 其他平台/可执行文件原样返回，不经过 shell。
 */
export function windowsCliInvocation(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform !== "win32" || !/\.(?:cmd|bat)$/iu.test(command)) return { command, args };
  if (/["\r\n\u0000]/u.test(command)) throw new Error("Invalid CLI command path");
  const quoted = args.map((arg) => {
    if (/["\r\n\u0000%]/u.test(arg)) throw new Error("Invalid CLI argument");
    return `"${arg}"`;
  });
  return {
    command: process.env.ComSpec?.trim() || "cmd.exe",
    // cmd /s /c 会去掉整行的首尾引号，再传一份外层引号才能把路径与最后一个参数完整交给命令。
    args: ["/d", "/s", "/c", `"${[`"${command}"`, ...quoted].join(" ")}"`],
    windowsVerbatimArguments: true,
  };
}

const execFileAsync = promisify(execFile);
export async function runCliVersion(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 10_000,
): Promise<string> {
  const launch = windowsCliInvocation(command, args);
  const { stdout } = await execFileAsync(launch.command, launch.args, {
    env,
    windowsHide: true,
    timeout: timeoutMs,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  return stdout.trim();
}

function prompt(request: ModelRequest, label: string) {
  return request.messages.map(({ role, content }) => {
    const text =
      typeof content === "string"
        ? content
        : content
            .map((part) => {
              if (part.type !== "text") throw Error(`${label} ACP only supports text`);
              return part.text;
            })
            .join("\n");
    return { type: "text", text: role + ": " + text };
  });
}

/** ACP 标准权限选项按 kind 挑选；旧实现按 id 猜，换引擎就会失配。 */
function permissionOptionId(
  options: Array<{ optionId?: string; kind?: string }>,
  allow: boolean,
): string | undefined {
  const kinds = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  for (const kind of kinds) {
    const option = options.find((item) => item.kind === kind && item.optionId);
    if (option?.optionId) return option.optionId;
  }
  const fallback = options.find((item) =>
    allow ? /^(allow|approve)/iu.test(item.optionId ?? "") : /^(reject|deny)/iu.test(item.optionId ?? ""),
  );
  return fallback?.optionId;
}

function rpcError(label: string, error: { code?: number; message: string }, loginRequired: boolean) {
  const message = error.message ?? "";
  if (loginRequired || /no api key|not logged|unauthorized|login required|auth/iu.test(message))
    return Error(`${label}: login or credentials required (${message || error.code})`);
  return Error(`${label} ACP failed (${error.code ?? "unknown"}): ${message}`);
}

export async function* streamAcpEngine(
  options: CodexEngineOptions,
  request: ModelRequest,
  approve: AcpApprove,
  adapter: AcpEngineAdapter,
): AsyncGenerator<ModelEvent> {
  if (options.mode === "plan") throw Error(`${adapter.label} does not support plan mode`);
  const input = prompt(request, adapter.label);
  const cwd = options.workspacePath;
  const controller = new AbortController();
  const signal = request.abortSignal
    ? AbortSignal.any([controller.signal, request.abortSignal])
    : controller.signal;
  signal.throwIfAborted();
  const { command, args, env } = await adapter.resolveCommand(cwd);
  signal.throwIfAborted();
  const launch = windowsCliInvocation(command, args);
  const child = spawn(launch.command, launch.args, {
    cwd,
    windowsHide: true,
    env,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number | string, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
  let nextId = 1;
  const send = (frame: Record<string, unknown>) => {
    if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  };
  const call = (method: string, params: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  const failPending = (error: Error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };
  const stop = () => {
    child.kill();
    failPending(signal.reason instanceof Error ? signal.reason : Error("aborted"));
  };
  // 先给等待中的调用一个明确原因，再中止控制器：中止事件会先把 AbortError 塞给它们，断连原因就被盖掉。
  child.once("error", () => {
    failPending(Error(`${adapter.label} failed to start`));
    controller.abort();
  });
  child.stdin.on("error", () => controller.abort());
  child.once("exit", () => {
    failPending(Error(`${adapter.label} disconnected`));
    controller.abort();
  });
  signal.addEventListener("abort", stop, { once: true });

  let sessionId = "";
  let prompting = false;
  let started = false;
  let loginRequired = false;
  const tools = new Map<string, { title: string; rawInput: unknown }>();
  // 通知只能由生成器主循环 yield，读取协程把事件放进队列并唤醒主循环。
  const events: ModelEvent[] = [];
  let wake: (() => void) | undefined;
  const push = (event: ModelEvent) => {
    events.push(event);
    wake?.();
    wake = undefined;
  };
  const waitForEvents = () =>
    new Promise<void>((resolve) => {
      if (events.length) resolve();
      else wake = resolve;
    });
  const handleRequest = async (msg: { id: number | string; method: string; params?: Record<string, any> }) => {
    const p = msg.params ?? {};
    if (msg.method === "authenticate") {
      loginRequired = true;
      send({ id: msg.id, error: { code: -32601, message: `${adapter.label} login is required` } });
      return;
    }
    if (msg.method !== "session/request_permission" || !sessionId || p.sessionId !== sessionId) {
      send({ id: msg.id, error: { code: -32601, message: "Unsupported request" } });
      return;
    }
    const toolCallId = String(p.toolCall?.toolCallId ?? "");
    const tool = tools.get(toolCallId);
    const allow = tool
      ? await approve(
          { ...msg, params: { ...tool, itemId: toolCallId, reason: tool.title } },
          signal,
        )
      : false;
    const optionId = permissionOptionId(p.options ?? [], allow);
    send({
      id: msg.id,
      result: optionId
        ? { outcome: { outcome: "selected", optionId } }
        : { outcome: { outcome: "cancelled" } },
    });
  };
  const handleUpdate = async (params: Record<string, any>) => {
    if (!prompting || !sessionId || params?.sessionId !== sessionId) return;
    const update = params.update ?? {};
    const id = update.toolCallId as ToolCallId | undefined;
    if (update.sessionUpdate === "tool_call" && id && !tools.has(id)) {
      const { title, rawInput } = update;
      tools.set(id, { title: String(title ?? "tool"), rawInput });
      push({
        type: "tool_call",
        toolCall: { id, name: adapter.toolName, input: { title, rawInput }, providerExecuted: true },
      });
    }
    if (
      update.sessionUpdate === "tool_call_update" &&
      ["completed", "failed"].includes(update.status) &&
      id &&
      tools.delete(id)
    ) {
      push({
        type: "provider_tool_result",
        toolCallId: id,
        toolName: adapter.toolName,
        isError: update.status === "failed",
        output: await projectCodexToolOutput(
          JSON.stringify(update.content ?? []),
          adapter.toolName,
          options,
          signal,
        ),
      });
    }
    if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
      if (!started) push({ type: "text_start", id: `${adapter.toolName}-text` });
      started = true;
      push({ type: "text_delta", id: `${adapter.toolName}-text`, text: update.content.text });
    }
  };
  const reader = (async () => {
    for await (const line of lines) {
      if (signal.aborted) break;
      let msg: {
        id?: number | string;
        method?: string;
        params?: Record<string, any>;
        result?: unknown;
        error?: { code?: number; message: string };
      };
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.method) {
        if (msg.id != null) void handleRequest(msg as { id: number | string; method: string; params?: Record<string, any> });
        else if (msg.method === "session/update") void handleUpdate(msg.params ?? {});
        continue;
      }
      if (msg.id == null) continue;
      const entry = pending.get(msg.id);
      if (!entry) continue;
      pending.delete(msg.id);
      if (msg.error) entry.reject(rpcError(adapter.label, msg.error, loginRequired));
      else entry.resolve(msg.result);
    }
  })();
  const drain = async function* () {
    // 取消后不再把已排队的片段交给上层，否则中断后还会再吐一段正文。
    while (events.length) {
      signal.throwIfAborted();
      yield events.shift()!;
    }
  };
  try {
    const initialized = (await call("initialize", { protocolVersion: 1, clientCapabilities: {} })) as {
      protocolVersion?: number;
    };
    if (initialized?.protocolVersion !== 1) throw Error("Unsupported ACP protocol");
    const created = (await call("session/new", { cwd, mcpServers: [] })) as {
      sessionId?: string;
      configOptions?: AcpConfigOption[];
    };
    sessionId = created.sessionId ?? "";
    if (!sessionId) throw Error(`${adapter.label} did not create a session`);
    await adapter.configure({
      sessionId,
      configOptions: created.configOptions ?? [],
      modelId: options.modelId,
      setConfig: async (configId, value) => {
        const result = (await call("session/set_config_option", { sessionId, configId, value })) as {
          configOptions?: AcpConfigOption[];
        };
        return result.configOptions ?? [];
      },
    });
    prompting = true;
    const outcome = call("session/prompt", { sessionId, prompt: input }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let settled: Awaited<typeof outcome> | undefined;
    while (!settled) {
      const raced = await Promise.race([outcome, waitForEvents().then(() => null)]);
      if (raced === null) {
        yield* drain();
        continue;
      }
      settled = raced;
    }
    prompting = false;
    // prompt 结果与最后几条通知可能同批到达；让读取协程跑完再收尾。
    await new Promise((resolve) => setImmediate(resolve));
    yield* drain();
    if (!settled.ok) throw settled.error;
    const result = settled.value as { stopReason?: string };
    if (result.stopReason === "cancelled") {
      request.abortSignal?.throwIfAborted();
      throw Error(`${adapter.label} cancelled the turn`);
    }
    if (result.stopReason !== "end_turn" || tools.size || !started)
      throw Error(`${adapter.label} incomplete response (${result.stopReason ?? "no stop reason"})`);
    yield { type: "text_end", id: `${adapter.toolName}-text` };
    yield {
      type: "finish",
      finishReason: "stop",
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0 },
    };
  } finally {
    prompting = false;
    lines.close();
    controller.abort();
    failPending(signal.reason instanceof Error ? signal.reason : Error("aborted"));
    child.stdin.end();
    void reader.catch(() => {});
  }
}
