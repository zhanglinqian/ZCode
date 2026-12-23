import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createRootTraceContext,
  createSessionId,
  type ModelRequest,
} from "@zcode/contracts";
import { createCodexEngineModel } from "../src/codex-engine/index.js";

/**
 * 真实协议验收：生产 Codex 适配器 + 真实 Codex CLI，连续两轮同一会话。
 * 默认跳过；显式开启时使用当前 CLI 登录，不读取用户会话或凭据。
 *
 * ZCODE_LIVE_CODEX_THREAD=1 pnpm --filter @zcode/bootstrap exec vitest run tests/codex-thread-live.test.ts
 */
const live = process.env.ZCODE_LIVE_CODEX_THREAD === "1";
const roots: string[] = [];

afterAll(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe.skipIf(!live)("Codex 真实线程续接", () => {
  it("连续两轮复用同一 Codex thread，且第二轮能沿用第一轮读取的事实", async () => {
    const root = await mkdtemp(join(tmpdir(), "fenjue-codex-thread-live-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(
      join(workspace, "NOTE.md"),
      "# synthetic\nCodename ORCHID-731, release color violet.\n",
    );

    // 真实探针必须沿用当前登录，但把 Codex 自己的会话产物隔离到临时 CODEX_HOME 之外不可行（登录在 ~/.codex），
    // 因此只隔离焚诀数据根；Codex rollout 落在真实 CODEX_HOME，按时间差识别本次新建文件。
    process.env.ZCODE_STORAGE_DIR = join(root, "storage");

    let binding:
      | { threadId: string; identity: string; state: "clean" | "dirty"; claimed: boolean }
      | undefined;
    const sessionId = createSessionId("live-thread-continuity");
    const model = createCodexEngineModel({
      workspacePath: workspace,
      modelId: process.env.CODEX_LIVE_MODEL ?? "gpt-6.1-sol",
      sessionId,
      traceContext: createRootTraceContext({ sessionId }),
      mode: "guarded",
      threadContinuation: {
        async claimThread(identity: string) {
          if (binding?.state !== "clean" || binding.identity !== identity || binding.claimed)
            return undefined;
          binding.claimed = true;
          return binding.threadId;
        },
        async beginThread(threadId: string, identity: string) {
          binding = { threadId, identity, state: "dirty", claimed: false };
          return true;
        },
      },
    });

    const ask = async (text: string) => {
      const request: ModelRequest = { messages: [{ role: "user", content: text }] };
      let out = "";
      for await (const event of model.streamText(request)) {
        if (event.type === "text_delta") out += event.text;
      }
      return out;
    };

    const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
    const listRollouts = async () =>
      new Set(
        (await readdir(join(codexHome, "sessions"), { recursive: true }).catch(() => []))
          .map(String)
          .filter((path) => path.endsWith(".jsonl")),
      );
    const before = await listRollouts();
    try {
      await ask(
        "Read NOTE.md in this workspace, remember the codename and release color, then reply with only the word RECORDED.",
      );
      if (!binding) throw new Error("binding was not registered");
      binding.state = "clean";
      binding.claimed = false;

      const second = await ask(
        "Without reading any file, reply with the codename and release color you recorded earlier.",
      );
      const created = [...(await listRollouts())].filter((path) => !before.has(path));
      // eslint-disable-next-line no-console
      console.log("LIVE_TURN2", JSON.stringify(second.slice(0, 300)));
      // eslint-disable-next-line no-console
      console.log("LIVE_NEW_ROLLOUTS", JSON.stringify(created));
      // eslint-disable-next-line no-console
      console.log("LIVE_BINDING", JSON.stringify(binding));
      expect(created).toHaveLength(1);
      expect(second).toMatch(/ORCHID-731/i);
      expect(second).toMatch(/violet/i);
    } finally {
      // 探针新建的 rollout 属于本测试产物，移除以免污染用户的 Codex 会话列表。
      for (const path of [...(await listRollouts())].filter((path) => !before.has(path)))
        await rm(path, { force: true });
    }
  }, 300_000);
});
