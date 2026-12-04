import { refreshSeededOpenAIProvidersThroughSettings } from "#e2e/helpers/custom-openai-provider";
import { removeCustomProviderFromPersonalConfig } from "#e2e/helpers/custom-openai-provider-store";
import {
  clearAppData,
  waitForDefaultWorkspaceReady,
  DEFAULT_WORKSPACE,
} from "#e2e/helpers/desktop-app";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { reloadElectronSessionPreservingBrowserProfile } from "#e2e/helpers/e2e-electron-reload";
import {
  E2E_REPLY_TOKEN,
  pasteV4ComposerFileAttachment,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  selectV4TaskById,
  getV4Messages,
  getV4ModelConfig,
  approveV4Permission,
  denyV4PermissionWithFeedback,
  waitForV4PermissionDialogInComposerDock,
} from "#e2e/helpers/v4-conversation";

describe("CX01 Codex engine switch projection and recovery", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });
  it("switches the same persisted session and restores authoritative engine selection", async function () {
    this.timeout(480000);
    await prepareV4ConversationE2E();
    if (process.env.FENJUE_E2E_CODEX_REAL === "1") {
      await pasteV4ComposerFileAttachment("codex-context.png", {
        base64: await readFile(
          join(process.cwd(), "test/e2e/fixtures/media/codex-context.png"),
          "base64",
        ),
        mimeType: "image/png",
      });
    }
    await sendV4Prompt(
      `E2E_CODEX_ENGINE_SWITCH: Reply with exactly "${E2E_REPLY_TOKEN}" and no other text.`,
    );
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    const settled = await waitForV4ConversationState(
      (s) => s.state === "idle" && s.queueCount === 0,
      "CX01 session did not settle",
      90000,
    );
    const sessionId = settled.sessionId || settled.taskId;
    if (!sessionId) throw new Error("CX01 missing persisted session");
    const before = await getV4Messages();
    const picker = () => $('[data-testid="execution-engine-select"]');
    const nativePicker = () => $('[data-testid="chat-model-select-trigger"]');
    await picker().waitForEnabled();
    expect(await nativePicker().isDisplayed()).toBe(true);
    const assertToolbarOrder = async (modelTestId: string) => {
      expect(
        await browser.execute((testId) => {
          const toolbar = document.querySelector('[data-testid="execution-engine-toolbar"]');
          const engine = toolbar?.querySelector('[data-testid="execution-engine-select"]');
          const model = toolbar?.querySelector(`[data-testid="${testId}"]`);
          return Boolean(
            engine &&
            model &&
            engine.compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING,
          );
        }, modelTestId),
      ).toBe(true);
    };
    await assertToolbarOrder("chat-model-select-trigger");
    await picker().selectByAttribute("value", "codex");
    await browser.waitUntil(
      async () => (await picker().getValue()) === "codex" && (await picker().isEnabled()),
      { timeout: 20000, timeoutMsg: "CX01 Codex projection missing" },
    );
    // 模型是下拉框而不是手填：选中值必须等于会话配置里的权威 modelId（data-authoritative-model）。
    const modelPicker = () => $('[data-testid="execution-engine-model"]');
    const authoritativeModel = async () =>
      (await modelPicker().getAttribute("data-authoritative-model")) ?? "";
    await browser.waitUntil(async () => (await authoritativeModel()).length > 0, {
      timeout: 20000,
      timeoutMsg: "CX01 Codex engine config missing",
    });
    await assertToolbarOrder("execution-engine-model");
    expect(await nativePicker().isExisting()).toBe(false);
    const currentCodexModel = await authoritativeModel();
    expect(await modelPicker().getTagName()).toBe("select");
    expect(String(await modelPicker().getValue())).toBe(currentCodexModel);
    expect(((await modelPicker().getAttribute("data-model-ids")) ?? "").split(",")).toContain(
      currentCodexModel,
    );
    if (process.env.FENJUE_E2E_CODEX_REAL === "1") {
      // 真实 Codex 可用时目录会异步到达：出现当前值以外的选项后选一个，权威投影必须跟着变。
      const alternatives = async () =>
        ((await modelPicker().getAttribute("data-model-ids")) ?? "")
          .split(",")
          .filter((value) => value && value !== currentCodexModel);
      await browser
        .waitUntil(async () => (await alternatives()).length > 0, {
          timeout: 45000,
          timeoutMsg: "CX01 Codex model catalog missing",
        })
        .catch(async (error: unknown) => {
          throw new Error(
            `${error instanceof Error ? error.message : String(error)}; ids=${(await modelPicker().getAttribute("data-model-ids")) ?? ""}`,
          );
        });
      await modelPicker().waitForEnabled({ timeout: 20000 });
      const alternative = (await alternatives())[0]!;
      const selectModel = async (modelId: string) => {
        await modelPicker().waitForEnabled({ timeout: 20000 });
        await modelPicker().selectByAttribute("value", modelId);
        await browser.waitUntil(async () => (await authoritativeModel()) === modelId, {
          timeout: 20000,
          timeoutMsg: `CX01 Codex model ${modelId} not applied`,
        });
      };
      await selectModel(alternative);
      // 后续审批与续聊段沿用原模型。
      await selectModel(currentCodexModel);
    }
    await browser.refresh();
    await waitForDefaultWorkspaceReady(30000);
    await selectV4TaskById(sessionId);
    await browser.waitUntil(
      async () => (await picker().isExisting()) && (await picker().getValue()) === "codex",
      { timeout: 30000, timeoutMsg: "CX01 restored engine missing" },
    );
    await picker().selectByAttribute("value", "zcode");
    await browser.waitUntil(
      async () => (await picker().getValue()) === "zcode" && (await picker().isEnabled()),
      { timeout: 20000, timeoutMsg: "CX01 native projection missing" },
    );
    expect(await modelPicker().isExisting()).toBe(false);
    expect(await nativePicker().isDisplayed()).toBe(true);
    await assertToolbarOrder("chat-model-select-trigger");
    const restored = await waitForV4ConversationState(
      (s) => s.sessionId === sessionId,
      "CX01 session identity changed",
    );
    expect(restored.sessionId).toBe(sessionId);
    expect((await getV4Messages()).map((m) => m.text)).toEqual(before.map((m) => m.text));

    if (process.env.FENJUE_E2E_CODEX_REAL !== "1") return;
    await picker().selectByAttribute("value", "codex");
    await browser.waitUntil(
      async () => (await picker().getValue()) === "codex" && (await picker().isEnabled()),
    );
    if (process.env.FENJUE_E2E_CODEX_MEDIA_ONLY === "1") {
      const nativeConfig = await getV4ModelConfig();
      if (!nativeConfig.provider) throw new Error("CX06 missing native provider");
      await removeCustomProviderFromPersonalConfig(nativeConfig.provider);
      await refreshSeededOpenAIProvidersThroughSettings([]);
      await reloadElectronSessionPreservingBrowserProfile(browser);
      await waitForDefaultWorkspaceReady(30000);
      await selectV4TaskById(sessionId);
      await browser.waitUntil(
        async () => (await picker().getValue()) === "codex" && (await picker().isEnabled()),
        { timeout: 30000 },
      );
      await sendV4Prompt(
        "Inspect the original image from the beginning of this conversation. State its printed code, rectangle color and count. Do not use tools. Finish with CX06_IMAGE_RESTORED.",
      );
      await waitForV4AssistantMessageContaining("CX06_IMAGE_RESTORED", 120000);
      await waitForV4AssistantMessageContaining("AZURE-7284", 120000);
      return;
    }
    for (const allow of [true, false]) {
      const output = join(DEFAULT_WORKSPACE, allow ? "cx02-approved.txt" : "cx02-denied.txt");
      const command = `node -e "require('fs').writeFileSync(process.argv[1], 'CX02_ALLOWED')" ${JSON.stringify(output)}`;
      await sendV4Prompt(
        `E2E_CODEX_REAL_APPROVAL: Execute exactly ${command}. Your sandbox is read-only. Request escalated permission using require_escalated and justification before executing. Do not use patch tools or alternative commands. If denied, do not retry or bypass; finish with CX02_DENIED. If allowed, finish with CX02_APPROVED.`,
      );
      await waitForV4PermissionDialogInComposerDock(120000);
      await expect(access(output)).rejects.toThrow();
      expect(await picker().isEnabled()).toBe(false);
      if (allow) expect(await approveV4Permission()).toBe(true);
      else
        expect(
          await denyV4PermissionWithFeedback(
            "Do not execute or write this file. Stop and reply CX02_DENIED.",
          ),
        ).toBe(true);
      await waitForV4AssistantMessageContaining(allow ? "CX02_APPROVED" : "CX02_DENIED", 120000);
      await waitForV4ConversationState(
        (s) => s.state === "idle",
        "CX02 turn did not finish",
        120000,
      );
      if (allow) expect(await readFile(output, "utf8")).toBe("CX02_ALLOWED");
      else await expect(access(output)).rejects.toThrow();
    }
    await reloadElectronSessionPreservingBrowserProfile(browser);
    await waitForDefaultWorkspaceReady(30000);
    await selectV4TaskById(sessionId);
    await browser.waitUntil(
      async () =>
        (await picker().isExisting()) &&
        (await picker().getValue()) === "codex" &&
        (await picker().isEnabled()),
      { timeout: 30000, timeoutMsg: "CX04 cold restart lost Codex selection" },
    );
    await sendV4Prompt(
      "E2E_CODEX_RESTART: Do not use tools. From conversation history, report the exact content written by the approved command. Finish with CX04_RESUMED.",
    );
    await waitForV4AssistantMessageContaining("CX04_RESUMED", 120000);
    await waitForV4AssistantMessageContaining("CX02_ALLOWED", 120000);
    await waitForV4ConversationState(
      (s) => s.sessionId === sessionId && s.state === "idle",
      "CX04 resumed turn did not settle",
      120000,
    );
    await sendV4Prompt(
      "E2E_CODEX_MEDIA: Read the exact printed code from the image attached at the beginning of this conversation. Do not use tools or infer it from filenames. Finish with CX05_IMAGE.",
    );
    await waitForV4AssistantMessageContaining("CX05_IMAGE", 120000);
    await waitForV4AssistantMessageContaining("AZURE-7284", 120000);
    await waitForV4ConversationState(
      (s) => s.state === "idle",
      "CX05 image turn did not settle",
      120000,
    );
    await picker().selectByAttribute("value", "zcode");
    await browser.waitUntil(
      async () => (await picker().getValue()) === "zcode" && (await picker().isEnabled()),
    );
    await sendV4Prompt(
      `E2E_CODEX_MEDIA_NATIVE: Reply with exactly "deepseek-e2e-ok" and no other text.`,
    );
    await waitForV4AssistantMessageContaining("deepseek-e2e-ok", 120000);
    await waitForV4ConversationState(
      (s) => s.state === "idle",
      "CX05 native turn did not settle",
      120000,
    );
    await picker().selectByAttribute("value", "codex");
    await browser.waitUntil(
      async () => (await picker().getValue()) === "codex" && (await picker().isEnabled()),
    );
    // 回归：活动 Codex 不能被已下架的原生 Provider 阻塞，冷恢复也必须按活动引擎准入。
    const nativeConfig = await getV4ModelConfig();
    if (!nativeConfig.provider) throw new Error("CX06 missing inactive native provider");
    await removeCustomProviderFromPersonalConfig(nativeConfig.provider);
    await refreshSeededOpenAIProvidersThroughSettings([]);
    await selectV4TaskById(sessionId);
    await reloadElectronSessionPreservingBrowserProfile(browser);
    await waitForDefaultWorkspaceReady(30000);
    await selectV4TaskById(sessionId);
    await sendV4Prompt(
      "E2E_CODEX_MEDIA_RESTART: Inspect the original image from earlier history again, state its printed code, rectangle color and count, and finish with CX06_IMAGE_RESTORED. Do not use tools.",
    );
    await waitForV4AssistantMessageContaining("CX06_IMAGE_RESTORED", 120000);
    await waitForV4AssistantMessageContaining("AZURE-7284", 120000);
  });
});
