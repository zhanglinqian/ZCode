import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { codexProcessEnv } from "./runtime.js";

export type Rpc = {
  id?: number | string;
  method?: string;
  params?: Record<string, any>;
  result?: any;
  error?: { code?: number; message: string };
};
export class CodexRpcError extends Error {
  constructor(
    readonly code: number | undefined,
    message: string,
    readonly method: string,
  ) {
    super(message);
    this.name = "CodexRpcError";
  }
}
/** 一次 Codex app-server 副本；模型目录查询复用同一启动与进程清理方式。 */
export class AppServer {
  private child;
  private nextId = 0;
  private pending = new Map<
    number,
    { method: string; resolve: (value: any) => void; reject: (error: Error) => void }
  >();
  private events: Rpc[] = [];
  private wake?: () => void;
  private stopped?: Error;
  constructor(cwd: string, runtime: { executable: string; additionalPath?: string }) {
    const executable = runtime.executable;
    const shell = process.platform === "win32" && !/\.exe$/iu.test(executable);
    if (shell && executable.includes('"'))
      throw new Error("Codex executable path must not contain quotes");
    // Windows 原生 exe 的安装目录含空格时应直接启动；npm cmd 入口才经 shell。
    this.child = spawn(shell ? `"${executable}"` : executable, ["app-server"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell,
      env: codexProcessEnv(runtime),
    });
    // stderr 可能包含本机配置/路径；不透传到会话和生产日志。
    this.child.stderr.resume();
    const reader = createInterface({ input: this.child.stdout });
    reader.on("line", (line) => {
      try {
        if (line.length > 16 * 1024 * 1024) throw new Error("Codex protocol item exceeds limit");
        const message: Rpc = JSON.parse(line);
        if (message.id !== undefined && !message.method) {
          const wait = this.pending.get(Number(message.id));
          this.pending.delete(Number(message.id));
          if (message.error && wait) {
            wait.reject(new CodexRpcError(message.error.code, message.error.message, wait.method));
          }
          else wait?.resolve(message.result);
        } else {
          this.events.push(message);
          this.wake?.();
        }
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error("Invalid Codex protocol"));
      }
    });
    this.child.on("error", (error) => this.fail(error));
    this.child.on("exit", (code) => this.fail(new Error(`Codex app-server exited (${code})`)));
  }
  private fail(error: Error) {
    this.stopped = error;
    for (const wait of this.pending.values()) wait.reject(error);
    this.pending.clear();
    this.wake?.();
  }
  send(value: Rpc) {
    if (this.stopped) throw this.stopped;
    this.child.stdin.write(JSON.stringify(value) + "\n");
  }
  request(method: string, params: Record<string, unknown>): Promise<any> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      try {
        this.send({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  /** 带超时时等不到事件返回 undefined；不带超时等到下一条事件或副本停止。 */
  async next(timeoutMs?: number): Promise<Rpc | undefined> {
    while (!this.events.length) {
      if (this.stopped) throw this.stopped;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        if (timeoutMs === undefined) return;
        const timer = setTimeout(() => {
          if (this.wake === resolve) this.wake = undefined;
          resolve();
        }, timeoutMs);
        timer.unref?.();
      });
      this.wake = undefined;
      if (!this.events.length && !this.stopped && timeoutMs !== undefined) return undefined;
    }
    return this.events.shift()!;
  }
  async close() {
    if (!this.child.pid || this.child.exitCode !== null || this.child.signalCode !== null) return;
    const done = once(this.child, "exit");
    if (process.platform === "win32") {
      // cmd 入口的子进程也属于本轮；只结束外层 shell 会遗留仍可执行的 Codex 进程。
      const killer = spawn("taskkill.exe", ["/pid", String(this.child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      await once(killer, "close");
      await done;
      return;
    }
    this.child.kill("SIGTERM");
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 5000);
    try {
      await done;
    } finally {
      clearTimeout(timer);
    }
  }
}
