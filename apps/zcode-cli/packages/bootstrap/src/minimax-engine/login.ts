import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { windowsCliInvocation } from "../codex-engine/index.js";
import { readMinimaxAccountState, type MinimaxAccountState } from "./account.js";
import { minimaxDataDir, resolveMiniMaxRuntimeSync } from "./discover.js";

const run = promisify(execFile);
const failure = { kind: "error", reason: "accountFailed" } as const;

export function minimaxAccountResult(account: MinimaxAccountState): CodexManagementResult {
  return {
    kind: "minimaxAccount",
    state: account.state,
    ...(account.region ? { region: account.region } : {}),
  };
}

interface LoginFlow {
  child: ChildProcess;
  done?: "success" | "failed" | "canceled";
  timer: NodeJS.Timeout;
}

const flows = new Map<string, LoginFlow>();

function cliEnv(runtime: { env: NodeJS.ProcessEnv; dataDir: string }, env: NodeJS.ProcessEnv) {
  const childEnv: NodeJS.ProcessEnv = {
    ...runtime.env,
    MCODE_DISABLE_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
  };
  // 只有显式指定了数据目录才透传，保持与执行路径一致；否则沿用 mcode 默认 ~/.minimax。
  if (env.MINIMAX_DATA_DIR?.trim() || env.MAVIS_DATA_DIR?.trim())
    childEnv.MINIMAX_DATA_DIR = runtime.dataDir;
  return childEnv;
}

/**
 * 启动 `mcode login --no-browser --region <cn|global>`，解析 stderr 的 `Open: <url>` 返回给 UI。
 * 登录继续在子进程里等待浏览器授权；完成后由 minimaxLoginStatus 读 auth-state.json 判断。
 * 不读 auth.json，不通过 session/new 探测（会写用户会话记录）。
 */
export async function minimaxLogin(
  env: NodeJS.ProcessEnv = process.env,
): Promise<CodexManagementResult> {
  const resolved = resolveMiniMaxRuntimeSync(env);
  if (!resolved) return failure;
  const { runtime } = resolved;
  const current = await readMinimaxAccountState(runtime.dataDir);
  const region = current.region === "global" ? "global" : "cn";
  const launch = windowsCliInvocation(runtime.command, [
    ...runtime.args,
    "login",
    "--no-browser",
    "--region",
    region,
  ]);
  const child = spawn(launch.command, launch.args, {
    env: cliEnv(runtime, env),
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  const url = await new Promise<string | undefined>((resolve) => {
    let buffer = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const match = /Open:\s*(https?:\/\/\S+)/u.exec(buffer);
      if (match) finish(match[1]);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", () => finish(undefined));
    child.once("error", () => finish(undefined));
    timer = setTimeout(() => finish(undefined), 30_000);
  });
  if (!url) {
    child.kill();
    return failure;
  }
  const loginId = randomUUID();
  const flow: LoginFlow = {
    child,
    timer: setTimeout(() => {
      if (flows.get(loginId) === flow) {
        flow.done ??= "failed";
        child.kill();
      }
    }, 10 * 60_000),
  };
  flow.timer.unref?.();
  flows.set(loginId, flow);
  child.once("exit", (code) => {
    if (flow.done === undefined) flow.done = code === 0 ? "success" : "failed";
  });
  return { kind: "login", loginId, url };
}

/** 轮询登录结果：子进程未退出时 waiting；退出后读 auth-state.json 得到账号状态。 */
export async function minimaxLoginStatus(
  loginId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CodexManagementResult> {
  const flow = flows.get(loginId);
  if (!flow) return failure;
  if (flow.done === undefined) return { kind: "waiting" };
  clearTimeout(flow.timer);
  flows.delete(loginId);
  if (flow.done === "canceled") return { kind: "canceled" };
  if (flow.done === "failed") return failure;
  return minimaxAccountResult(await readMinimaxAccountState(minimaxDataDir(env)));
}

/** 取消进行中的登录：终止子进程并清理流程。 */
export function minimaxCancelLogin(loginId: string): CodexManagementResult {
  const flow = flows.get(loginId);
  if (!flow) return failure;
  if (flow.done === undefined) {
    flow.done = "canceled";
    flow.child.kill();
  }
  clearTimeout(flow.timer);
  flows.delete(loginId);
  return { kind: "canceled" };
}

/** 运行 `mcode logout`，随后重新读登录状态返回。 */
export async function minimaxLogout(
  env: NodeJS.ProcessEnv = process.env,
): Promise<CodexManagementResult> {
  const resolved = resolveMiniMaxRuntimeSync(env);
  if (!resolved) return failure;
  const { runtime } = resolved;
  const launch = windowsCliInvocation(runtime.command, [...runtime.args, "logout"]);
  try {
    await run(launch.command, launch.args, {
      env: cliEnv(runtime, env),
      timeout: 60_000,
      windowsHide: true,
      ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
  } catch {
    return failure;
  }
  return minimaxAccountResult(await readMinimaxAccountState(minimaxDataDir(env)));
}
