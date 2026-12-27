import { cuaServer } from "./dsh-cua.js";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { resolveZCodeDataRootDir } from "@zcode/shared/node";
import type { ModelEvent, ModelRequest, ToolCallId } from "@zcode/contracts";
import type { CodexEngineOptions } from "./contract.js";
import type { Rpc } from "./app-server.js";
import { projectCodexToolOutput } from "./output.js";
import { desktopDsh } from "./dsh-manager.js";

export function shouldAttachDshCuaRelay(platform: NodeJS.Platform, toolsRoot?: string) {
  return (platform === "darwin" || platform === "win32") && Boolean(toolsRoot);
}

export function dshDataHome(value = process.env.DSH_HOME) {
  const directory = value?.trim() || join(homedir(), ".dsh");
  if (!isAbsolute(directory)) throw Error("DSH_HOME must be absolute");
  return directory;
}

function prompt(request: ModelRequest) {
  return request.messages.map(({ role, content }) => {
    const text =
      typeof content === "string"
        ? content
        : content
            .map((part) => {
              if (part.type !== "text") throw Error("DeepSeek Harness ACP only supports text");
              return part.text;
            })
            .join("\n");
    return { type: "text", text: role + ": " + text };
  });
}

export async function* streamDsh(
  options: CodexEngineOptions,
  request: ModelRequest,
  approve: (msg: Rpc, signal: AbortSignal) => Promise<boolean>,
  connection: { DEEPSEEK_API_KEY?: string; DEEPSEEK_BASE_URL?: string } = {
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  },
): AsyncGenerator<ModelEvent> {
  if (options.mode === "plan") throw Error("DeepSeek Harness ACP does not support plan mode");
  const input = prompt(request);
  const { node, entry } = await desktopDsh().runtime();
  const cwd = options.workspacePath;
  const home = join(resolveZCodeDataRootDir(process.env), "dsh-home");
  await mkdir(home, { recursive: true, mode: 0o700 });
  const controller = new AbortController();
  const signal = request.abortSignal
    ? AbortSignal.any([controller.signal, request.abortSignal])
    : controller.signal;
  signal.throwIfAborted();
  const dataHome = dshDataHome();
  const child = spawn(node, [entry, "acp"], {
    cwd,
    windowsHide: true,
    env: {
      HOME: home,
      USERPROFILE: home,
      DSH_HOME: dataHome,
      SystemRoot: process.env.SystemRoot,
      PATH:
        process.platform === "win32" ? join(process.env.SystemRoot!, "System32") : "/usr/bin:/bin",
      ...connection,
    },
  });
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  const stop = () => {
    child.kill();
  };
  child.once("error", () => controller.abort());
  child.stdin.on("error", () => controller.abort());
  child.once("exit", () => controller.abort());
  signal.addEventListener("abort", stop, { once: true });
  function send(frame: Rpc) {
    signal.throwIfAborted();
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  }
  let sessionId = "";
  const tools = new Map<string, { title: string; rawInput: unknown }>();
  let expected = 1;
  let started = false;
  try {
    send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    for await (const line of lines) {
      signal.throwIfAborted();
      const msg: Rpc = JSON.parse(line);
      if (msg.method) {
        const p = msg.params;
        if (msg.id != null) {
          if (
            !sessionId ||
            p?.sessionId !== sessionId ||
            msg.method !== "session/request_permission"
          ) {
            send({ id: msg.id, error: { code: -32601, message: "Unsupported request" } });
            continue;
          }
          const tool = tools.get(p.toolCall?.toolCallId);
          const allow =
            tool &&
            (await approve(
              { ...msg, params: { ...tool, itemId: p.toolCall.toolCallId, reason: tool.title } },
              signal,
            ));
          send({
            id: msg.id,
            result: {
              outcome: { outcome: "selected", optionId: allow ? "allow-once" : "reject-once" },
            },
          });
        } else if (
          msg.method === "session/update" &&
          sessionId &&
          p?.sessionId === sessionId &&
          expected === 3
        ) {
          const update = p.update;
          const id = update.toolCallId as ToolCallId;
          if (update.sessionUpdate === "tool_call" && id && !tools.has(id)) {
            const { title, rawInput } = update;
            tools.set(id, { title, rawInput });
            yield {
              type: "tool_call",
              toolCall: { id, name: "DshTool", input: { title, rawInput }, providerExecuted: true },
            };
          }
          if (
            update.sessionUpdate === "tool_call_update" &&
            ["completed", "failed"].includes(update.status) &&
            tools.delete(id)
          ) {
            yield {
              type: "provider_tool_result",
              toolCallId: id,
              toolName: "DshTool",
              isError: update.status === "failed",
              output: await projectCodexToolOutput(
                JSON.stringify(update.content ?? []),
                "DshTool",
                options,
                signal,
              ),
            };
          }
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
            if (!started) yield { type: "text_start", id: "dsh-text" };
            started = true;
            yield { type: "text_delta", id: "dsh-text", text: update.content.text };
          }
        }
        continue;
      }
      if (msg.id !== expected) continue;
      if (msg.error)
        throw Error(
          /no API key/i.test(msg.error.message)
            ? "DeepSeek Harness: no API key"
            : "DeepSeek Harness ACP failed (" + msg.error.code + ")",
        );
      if (expected === 1) {
        if (msg.result?.protocolVersion !== 1) throw Error("Unsupported ACP protocol");
        send({
          id: ++expected,
          method: "session/new",
          params: {
            cwd,
            mcpServers: shouldAttachDshCuaRelay(
              process.platform,
              process.env.ZCODE_FENJUE_TOOLS_ROOT,
            )
              ? [await cuaServer(node, entry, dataHome, signal, approve)]
              : [],
          },
        });
      } else if (expected === 2) {
        sessionId = msg.result?.sessionId;
        const model = msg.result?.configOptions?.find((x: { id: string }) => x.id === "model");
        if (
          !sessionId ||
          model?.currentValue !== JSON.stringify(["deepseek-official", options.modelId])
        )
          throw Error("DeepSeek Harness model unavailable");
        send({ id: ++expected, method: "session/prompt", params: { sessionId, prompt: input } });
      } else {
        if (msg.result?.stopReason !== "end_turn" || tools.size || !started)
          throw Error("DeepSeek Harness incomplete response");
        yield { type: "text_end", id: "dsh-text" };
        yield {
          type: "finish",
          finishReason: "stop",
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0 },
        };
        return;
      }
    }
    request.abortSignal?.throwIfAborted();
    throw Error("DeepSeek Harness disconnected");
  } finally {
    lines.close();
    controller.abort();
    child.stdin.end();
  }
}
