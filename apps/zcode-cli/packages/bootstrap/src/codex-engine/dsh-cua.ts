import { mkdtemp, rmdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { createInterface } from "node:readline";
import type { Rpc } from "./app-server.js";

// ACP 客户端不支持表单。转接程序只搬运 MCP 帧，审批应答只在父进程生成。
const relay = `
const socket = require("node:net").connect(process.argv[1]);
process.stdin.pipe(socket).pipe(process.stdout);
socket.on("close", () => process.stdin.pause());
`;

export function dshCuaRelayAddress(platform: NodeJS.Platform, id: string, directory?: string) {
  if (platform === "win32") return `\\\\.\\pipe\\fenjue-cua-${id}`;
  if (!directory) throw Error("A temporary directory is required for the CUA relay");
  return join(directory, "mcp.sock");
}

export function consentChoice(params: Rpc["params"]) {
  const labels = params?.requestedSchema?.properties?.decision?.enum;
  if (
    params?.mode !== "form" ||
    typeof params.message !== "string" ||
    !params.message.trim() ||
    !Array.isArray(labels)
  )
    return;
  if (labels.length === 1 && labels[0] === "Got it") return "Got it";
  if (
    labels[0] === "Allow for this session" &&
    labels[1] === "Deny" &&
    (labels.length === 2 ||
      (labels.length === 4 && labels[2] === "Always allow" && labels[3] === "Always deny"))
  )
    return labels[0] as string;
}

export async function cuaServer(
  node: string,
  entry: string,
  dataHome: string,
  signal: AbortSignal,
  approve: (msg: Rpc, signal: AbortSignal) => Promise<boolean>,
) {
  const platform = process.platform;
  const directory = platform === "win32" ? undefined : await mkdtemp(join(tmpdir(), "fenjue-cua-"));
  const path = dshCuaRelayAddress(platform, randomUUID(), directory);
  // 同一 ACP 回合会再次连接，监听器随回合释放，每条连接单独持有授权。
  const server = createServer((socket) => {
    const stop = new AbortController();
    const child = spawn(node, [entry, "cua-mcp"], {
      cwd: homedir(),
      windowsHide: platform === "win32",
      env: {
        HOME: homedir(),
        ...(platform === "win32" ? { USERPROFILE: homedir(), SystemRoot: process.env.SystemRoot } : {}),
        DSH_HOME: dataHome,
        DSH_CUA_CONSENT: "elicit",
        PATH:
          platform === "win32"
            ? win32.join(process.env.SystemRoot || "C:\\Windows", "System32")
            : "/usr/bin:/bin",
      },
    });
    const close = () => {
      if (stop.signal.aborted) return;
      signal.removeEventListener("abort", close);
      stop.abort();
      socket.destroy();
      child.stdin.end();
      child.kill();
    };
    child.stderr.resume();
    for (const stream of [socket, child, child.stdin, child.stdout]) stream.on("error", close);
    child.once("exit", close);
    socket.once("close", close);
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) return close();
    const write = (frame: Rpc) => child.stdin.write(JSON.stringify(frame) + "\n");
    createInterface({ input: socket }).on("line", (line) => {
      try {
        const frame: Rpc = JSON.parse(line);
        // 不允许下游伪造对服务端授权请求的响应。
        if (!frame.method || "result" in frame || "error" in frame) return close();
        if (frame.method === "initialize" && frame.params)
          frame.params.capabilities = { elicitation: { form: {} } };
        write(frame);
      } catch {
        close();
      }
    });
    const pending = new Map<string | number, AbortController>();
    async function receive(line: string) {
      const frame: Rpc = JSON.parse(line);
      const { id, method, params } = frame;
      if (method === "notifications/cancelled") pending.get(params?.requestId)?.abort();
      if (method !== "elicitation/create") {
        socket.write(line + "\n");
        return;
      }
      if (id == null || pending.has(id)) return close();
      const choice = consentChoice(params);
      const cancel = new AbortController();
      pending.set(id, cancel);
      const current = AbortSignal.any([stop.signal, cancel.signal]);
      const allowed =
        choice &&
        (await approve(
          {
            method: "session/request_permission",
            id,
            params: {
              itemId: "cua-" + randomUUID(),
              title: "DeepSeek Computer Use",
              reason: "本机电脑控制 · " + choice + "\n" + params?.message,
            },
          },
          current,
        ).catch(() => false));
      pending.delete(id);
      if (!current.aborted)
        write({
          jsonrpc: "2.0",
          id,
          result: allowed
            ? { action: "accept", content: { decision: choice } }
            : { action: "decline" },
        } as Rpc);
    }
    createInterface({ input: child.stdout }).on("line", (line) => {
      void receive(line).catch(close);
    });
  });
  server.once("close", () => {
    if (directory) void rmdir(directory).catch(() => {});
  });
  server.listen(path);
  try {
    await once(server, "listening", { signal });
  } catch (error) {
    server.close();
    throw error;
  }
  signal.addEventListener(
    "abort",
    () => {
      if (server.listening) server.close();
    },
    { once: true },
  );
  return {
    name: "fenjue-cua",
    command: node,
    args: ["--input-type=commonjs", "-e", relay, path],
    env: [],
  };
}
