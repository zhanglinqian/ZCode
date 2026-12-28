import { spawn } from "node:child_process";
import { z } from "zod";
import type { CodexManagementParams, CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { AppServer } from "./app-server.js";
import { codexProcessEnv, resolveCodexRuntime } from "./runtime.js";

const failure = { kind: "error", reason: "accountFailed" } as const;
const accountSchema = z.object({
  account: z
    .union([
      z.object({
        type: z.literal("chatgpt"),
        email: z.string().nullable(),
        planType: z.string().min(1),
      }),
      z.object({ type: z.enum(["apiKey", "amazonBedrock", "gcp"]) }),
    ])
    .nullable(),
});
async function readAccount(server: AppServer) {
  const { account } = accountSchema.parse(
    await server.request("account/read", { refreshToken: false }),
  );
  return {
    kind: "account",
    auth: account?.type ?? "none",
    ...(account?.type === "chatgpt"
      ? { plan: account.planType, ...(account.email ? { email: account.email } : {}) }
      : {}),
  } as const;
}

async function completion(server: AppServer, id: string) {
  while (true) {
    const message = await server.next();
    if (message?.method === "account/login/completed" && message.params?.loginId === id)
      return message.params.success === true;
  }
}

export function createCodexAccount(
  open = async () => new AppServer(process.cwd(), await resolveCodexRuntime()),
) {
  type Flow = { server: AppServer; id: string; timer: NodeJS.Timeout; success?: boolean };
  let active: Flow | undefined;
  function release(flow: Flow) {
    clearTimeout(flow.timer);
    if (active === flow) active = undefined;
    return flow.server.close().catch(() => {});
  }
  async function handle(params: CodexManagementParams): Promise<CodexManagementResult> {
    let server: AppServer | undefined;
    const timeout = setTimeout(() => {
      void server?.close().catch(() => {});
    }, 15000);
    try {
      if ("loginId" in params) {
        const flow = active;
        if (!flow || params.loginId !== flow.id) return failure;
        if (params.action === "loginStatus" && flow.success === undefined)
          return { kind: "waiting" };
        server = flow.server;
        clearTimeout(flow.timer);
        active = undefined;
        if (params.action === "cancelLogin" && flow.success === undefined) {
          const response = await server.request("account/login/cancel", { loginId: flow.id });
          if (response?.status === "canceled") return { kind: "canceled" };
        }
        if (flow.success === false) return failure;
        const current = await readAccount(server);
        return current.auth === "chatgpt" ? current : failure;
      }
      if (active && params.action !== "account") return failure;
      server = await open();
      await server.request("initialize", { clientInfo: { name: "fenjue_account", version: "1" } });
      server.send({ method: "initialized" });
      const current = await readAccount(server);
      if (params.action === "account") return current;
      if (params.action === "logout") {
        if (current.auth === "none") return current;
        await server.request("account/logout", {});
        const after = await readAccount(server);
        return after.auth === "none" ? after : failure;
      }
      if (params.action !== "login" || current.auth !== "none") return failure;
      const login = z
        .object({
          type: z.literal("chatgpt"),
          loginId: z.string().min(1).max(256),
          authUrl: z.string(),
        })
        .parse(await server.request("account/login/start", { type: "chatgpt" }));
      const url = new URL(login.authUrl);
      if (
        url.origin !== "https://auth.openai.com" ||
        url.pathname !== "/oauth/authorize" ||
        url.username ||
        url.password
      )
        return failure;
      const flow: Flow = {
        server,
        id: login.loginId,
        timer: setTimeout(() => void release(flow), 300000),
      };
      flow.timer.unref();
      active = flow;
      void completion(server, flow.id).then(
        (ok) => {
          flow.success = ok;
        },
        () => {
          flow.success = false;
        },
      );
      return { kind: "login", loginId: flow.id, url: url.href };
    } catch {
      return failure;
    } finally {
      clearTimeout(timeout);
      if (server && server !== active?.server) await server.close().catch(() => {});
    }
  }
  // 管理查询并发后同一账号可能同时收到多个读取；账号流程本身有 active server，
  // 用单队列串行化避免后到请求被误判为 accountFailed。
  let queue = Promise.resolve();
  return (params: CodexManagementParams): Promise<CodexManagementResult> => {
    const task = queue.then(() => handle(params));
    queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  };
}

type CodexAccountSnapshot = Awaited<ReturnType<typeof readAccount>>;

async function readCodexAccountSnapshot(): Promise<CodexAccountSnapshot | undefined> {
  let server: AppServer | undefined;
  try {
    server = new AppServer(process.cwd(), await resolveCodexRuntime());
    await server.request("initialize", { clientInfo: { name: "fenjue_account", version: "1" } });
    server.send({ method: "initialized" });
    return await readAccount(server);
  } catch {
    return undefined;
  } finally {
    await server?.close().catch(() => {});
  }
}

async function loginCodexWithApiKey(apiKey: string): Promise<boolean> {
  let runtime: Awaited<ReturnType<typeof resolveCodexRuntime>>;
  try {
    runtime = await resolveCodexRuntime();
  } catch {
    return false;
  }
  const shell = process.platform === "win32" && !/\.exe$/iu.test(runtime.executable);
  if (shell && runtime.executable.includes('"')) return false;
  const executable = shell ? `"${runtime.executable}"` : runtime.executable;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const child = spawn(executable, ["login", "--with-api-key"], {
      env: codexProcessEnv(runtime),
      shell,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    timer = setTimeout(() => {
      child.kill();
      finish(false);
    }, 15000);
    timer.unref?.();
    child.once("error", () => finish(false));
    child.once("exit", (code) => finish(code === 0));
    child.stdin?.on("error", () => finish(false));
    // Codex CLI 只从 stdin 接收 API Key；不放进命令行参数、app-server 协议或错误信息。
    child.stdin?.end(apiKey + "\n");
  });
}

export function createCodexApiKeyManager(input: {
  readAccount: () => Promise<CodexAccountSnapshot | undefined>;
  login: (apiKey: string) => Promise<boolean>;
}) {
  return async (apiKey: string): Promise<CodexManagementResult> => {
    const normalized = apiKey.trim();
    if (!normalized || /[\r\n]/u.test(normalized) || normalized.includes("\u0000")) return failure;
    try {
      const current = await input.readAccount();
      if (!current) return failure;
      // ChatGPT 登录与 API Key 互斥；已有 ChatGPT 账号时不在后台覆盖，UI 要求先明确退出。
      if (current.auth === "chatgpt" || current.auth === "amazonBedrock" || current.auth === "gcp")
        return failure;
      if (!(await input.login(normalized))) return failure;
      const after = await input.readAccount();
      return after?.auth === "apiKey"
        ? { kind: "credential", engine: "codex", state: "configured" }
        : failure;
    } catch {
      return failure;
    }
  };
}

const codexApiKeyManager = createCodexApiKeyManager({
  readAccount: readCodexAccountSnapshot,
  login: loginCodexWithApiKey,
});

export function setCodexApiKey(apiKey: string): Promise<CodexManagementResult> {
  return codexApiKeyManager(apiKey);
}
