import { z } from "zod";
import type { CodexManagementParams, CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { AppServer } from "./app-server.js";
import { resolveCodexRuntime } from "./runtime.js";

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
  let busy = false;
  function release(flow: Flow) {
    clearTimeout(flow.timer);
    if (active === flow) active = undefined;
    return flow.server.close().catch(() => {});
  }
  return async (params: CodexManagementParams): Promise<CodexManagementResult> => {
    if (busy) return failure;
    busy = true;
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
      busy = false;
    }
  };
}
