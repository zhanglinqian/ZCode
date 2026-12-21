import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";

const node = process.env.FENJUE_DSH_NODE;
const entry = process.env.FENJUE_DSH_TEST_ENTRY;

for (const mode of ["sdk", "acp"]) {
  it.runIf(node && entry)(
    mode + " 无凭据回合失败并跨进程恢复",
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), "dsh-protocol-"));
      let sessionId = "session-" + randomUUID();
      const sdk = mode === "sdk";
      for (const resume of [false, true]) {
        const child = spawn(node!, [entry!, mode], {
          cwd,
          timeout: 25000,
          windowsHide: true,
          env: {
            HOME: cwd,
            USERPROFILE: cwd,
            DSH_HOME: join(cwd, ".dsh"),
            PATH:
              process.platform === "win32"
                ? join(process.env.SystemRoot!, "System32")
                : "/usr/bin:/bin",
            SystemRoot: process.env.SystemRoot,
          },
        });
        child.stderr.resume();
        const closed = once(child, "close");
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        async function frame() {
          const line = await lines.next();
          if (line.done) throw Error("DSH disconnected before terminal response");
          return JSON.parse(line.value);
        }
        // 官方 SDK 可能先发送 turn/start 再确认入队，等待响应时必须保留这些事件。
        const early: Awaited<ReturnType<typeof frame>>[] = [];
        async function call(id: number, method: string, params: unknown) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
          for (;;) {
            const msg = await frame();
            if (msg.method && msg.id != null) throw Error("Unexpected server request");
            if (msg.id === id) return msg;
            if (method === "session/query" && msg.method === "session.event") early.push(msg);
          }
        }
        try {
          const init = await call(
            1,
            "initialize",
            sdk
              ? {
                  cwd,
                  provider: "deepseek-official",
                  model: "deepseek-v4-pro",
                  approvalRequests: true,
                }
              : { protocolVersion: 1, clientCapabilities: {} },
          );
          expect(init.result).toBeDefined();
          if (resume) {
            const response = await call(
              2,
              "session/resume",
              sdk ? { sessionId } : { sessionId, cwd, mcpServers: [] },
            );
            expect(response.result).toBeDefined();
            continue;
          }
          if (!sdk)
            sessionId = (await call(2, "session/new", { cwd, mcpServers: [] })).result.sessionId;
          const prompt = [{ type: "text", text: "Reply only P0_OK" }];
          if (!sdk) {
            const response = await call(3, "session/prompt", { sessionId, prompt });
            expect(response.error.code).toBe(-32603);
            expect(response.error.message).toContain("no API key");
            continue;
          }
          const queued = await call(3, "session/query", { sessionId, contentBlocks: prompt });
          expect(queued.result.messageId).toBeTruthy();
          let turn: number | undefined;
          for (;;) {
            const msg = early.shift() ?? (await frame());
            if (msg.method !== "session.event" || msg.params.sessionId !== sessionId) continue;
            const { type, data } = msg.params.event;
            if (type === "turn/start") turn = data.turn;
            if (type !== "turn/end") continue;
            expect(turn).toBeTypeOf("number");
            expect(data.turn).toBe(turn);
            expect(data.reason).toMatchObject({
              kind: "error",
              error: { code: "MISSING_CREDENTIAL" },
            });
            break;
          }
        } finally {
          child.stdin.end();
          expect((await closed)[0]).toBe(0);
        }
      }
    },
    60000,
  );
}
