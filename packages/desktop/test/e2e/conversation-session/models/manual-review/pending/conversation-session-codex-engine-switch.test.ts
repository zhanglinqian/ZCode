import { BufferReader, BufferWriter, deserialize, serialize, VSBuffer } from "@zcode/rpc";
import { chromium, type WebSocketRoute } from "playwright-core";
import { openMobilePairingPage, seedMobileFixtureLogin } from "#e2e/helpers/mobile-pairing";
import { obtainUnreadPairingUrl, showMobileTaskHome, waitMobileTaskView } from "#e2e/helpers/web-remote-unread";
import { DatabaseSync } from "node:sqlite";
import {
  refreshSeededOpenAIProvidersThroughSettings,
  restartWithSeededOpenAIProviders,
} from "#e2e/helpers/custom-openai-provider";
import { encodeCustomModelValue } from "@zcode/shared";
import { TID_CHAT_MODEL_SELECT_ITEM, testId } from "@zcode/shared/test-ids";
import { removeCustomProviderFromPersonalConfig } from "#e2e/helpers/custom-openai-provider-store";
import {
  clearAppData,
  getE2EAppDataPaths,
  readModelProviders,
  waitForDefaultWorkspaceReady,
  DEFAULT_WORKSPACE,
} from "#e2e/helpers/desktop-app";
import { access, readFile, writeFile } from "node:fs/promises";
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
  waitForLatestV4CommandAck,
  getV4ModelConfig,
  getV4PaneSnapshot,
  approveV4Permission,
  denyV4PermissionWithFeedback,
  waitForV4PermissionDialogInComposerDock,
} from "#e2e/helpers/v4-conversation";

interface LegacyEngineHostProbe {
  requests: number[][];
  reply(bytes: number[]): void;
  restore(): void;
}

declare global {
  interface Window {
    __legacyEngineHostProbe?: LegacyEngineHostProbe;
  }
}

async function replayLegacyRecoveryAck(sessionId: string, providerId: string, modelId: string) {
  const artifacts = process.env.ZCODE_E2E_ARTIFACT_DIR;
  if (!artifacts) throw new Error("CX06 requires an isolated E2E artifact directory");
  const before = await getV4ModelConfig();
  await browser.execute(() => {
    const original = MessagePort.prototype.postMessage;
    const probe: LegacyEngineHostProbe = {
      requests: [],
      reply() {
        throw new Error("CX06 recovery request not captured");
      },
      restore() {
        MessagePort.prototype.postMessage = original;
        delete window.__legacyEngineHostProbe;
      },
    };
    window.__legacyEngineHostProbe = probe;
    MessagePort.prototype.postMessage = function (message: unknown, options?: unknown) {
      if (message instanceof Uint8Array) {
        const wire = new TextDecoder().decode(message);
        if (
          wire.includes("sendConversationCommandV4") &&
          wire.includes('"type":"switchExecutionEngine"') &&
          wire.includes('"nativeModelSelection":')
        ) {
          probe.requests.push(Array.from(message));
          probe.reply = (bytes) => {
            this.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(bytes) }));
          };
          return;
        }
      }
      Reflect.apply(original, this, options === undefined ? [message] : [message, options]);
    };
  });
  try {
    const confirm = $('[data-testid="native-engine-recovery-confirm"]');
    await confirm.click();
    const readRequests = () => browser.execute(() => window.__legacyEngineHostProbe!.requests);
    await browser.waitUntil(async () => (await readRequests()).length === 1);
    const [raw] = await readRequests();
    const reader = new BufferReader(VSBuffer.wrap(Uint8Array.from(raw!)));
    const header = deserialize(reader) as [number, number, string, string];
    const [{ envelope }] = deserialize(reader);
    expect(header[3]).toBe("sendConversationCommandV4");
    expect(envelope).toMatchObject({
      sessionId,
      type: "switchExecutionEngine",
      payload: {
        selection: { kind: "zcode" },
        nativeModelSelection: { providerId, modelId, options: { reasoningLevel: expect.any(String) } },
      },
    });

    // 旧 Host 在执行边界只识别 selection，通用 accepted 不带完整选型或配置增量。
    const { nativeModelSelection, ...legacyPayload } = envelope.payload;
    expect(legacyPayload).toEqual({ selection: { kind: "zcode" } });
    const ack = {
      commandId: envelope.commandId,
      status: "accepted",
      revisionAtDecision: envelope.baseRevision,
    };
    const writer = new BufferWriter();
    serialize(writer, [201, header[1]]);
    serialize(writer, ack);
    await browser.execute(
      (bytes) => window.__legacyEngineHostProbe!.reply(bytes),
      Array.from(writer.buffer.buffer),
    );

    const feedback = await browser.waitUntil(() =>
      browser.execute(() =>
        document.body.innerText.match(
          /目标设备未确认已应用所选模型，请检查会话配置。|The target device did not confirm the selected model\. Check the session configuration\./u,
        )?.[0],
      ),
    );
    await confirm.waitForEnabled();
    expect(await $('[data-testid="native-engine-recovery"]').isDisplayed()).toBe(true);
    const projectedEngine = await $('[data-testid="execution-engine-select"]').getAttribute(
      "data-engine-kind",
    );
    expect(projectedEngine).toBe("codex");
    expect((await getV4PaneSnapshot()).sessionId).toBe(sessionId);
    expect(await getV4ModelConfig()).toEqual(before);
    expect(await readRequests()).toHaveLength(1);
    await browser.saveScreenshot(join(artifacts, "cx06-legacy-host-ack.png"));
    await writeFile(
      join(artifacts, "cx06-legacy-host-ack.json"),
      JSON.stringify({ sessionId, nativeModelSelection, legacyPayload, ack, feedback, projectedEngine }, null, 2),
    );
  } finally {
    await browser.execute(() => window.__legacyEngineHostProbe?.restore());
  }
}

describe("CX01 Codex engine switch projection and recovery", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });
  it("switches the same persisted session and restores authoritative engine selection", async function () {
    this.timeout(480000);
    await prepareV4ConversationE2E();
    const picker = () => $('[data-testid="execution-engine-select"]');
    const nativePicker = () => $('[data-testid="chat-model-select-trigger"]');
    const selectEngine = async (kind: "zcode" | "codex") => {
      await picker().click();
      const currentKind = await picker().getAttribute("data-engine-kind");
      const currentOption = $(`[data-testid="execution-engine-option-${currentKind}"]`);
      expect(await currentOption.getAttribute("role")).toBe("menuitemradio");
      expect(await currentOption.getAttribute("aria-checked")).toBe("true");
      await $(`[data-testid="execution-engine-option-${kind}"]`).click();
      await browser.waitUntil(
        async () => (await picker().getAttribute("data-engine-kind")) === kind,
        {
          timeout: 20000,
          timeoutMsg: `CX01 ${kind} draft engine selection missing`,
        },
      );
    };
    await picker().waitForDisplayed();
    await selectEngine("codex");
    const modelPicker = () => $('[data-testid="execution-engine-model"]');
    await modelPicker().waitForDisplayed();
    expect(await modelPicker().getAttribute("aria-haspopup")).toBe("dialog");
    expect(await nativePicker().isExisting()).toBe(false);
    if (process.env.FENJUE_E2E_CODEX_MODEL_MENU === "1") {
      await modelPicker().waitForEnabled({ timeout: 45000 });
      await modelPicker().click();
      const draftSlider = $('[data-testid="composer-thought-slider"]');
      await draftSlider.waitForDisplayed({ timeout: 45000 });
      await browser.waitUntil(
        async () => (await draftSlider.getAttribute("aria-disabled")) !== "true",
      );
      await browser.execute(() =>
        document
          .querySelector<HTMLInputElement>('[data-testid="composer-thought-slider"]')
          ?.focus(),
      );
      await browser.keys(["End"]);
      const draftLevels = JSON.parse(
        (await draftSlider.getAttribute("data-levels")) ?? "[]",
      ) as string[];
      await browser.waitUntil(
        async () => (await draftSlider.getValue()) === String(draftLevels.length - 1),
      );
      await browser.keys(["Escape"]);
    }
    if (process.env.FENJUE_E2E_CODEX_REAL !== "1") {
      // 非真实运行模式仍覆盖草稿菜单联动，不要求目标电脑有 Codex 登录凭据。
      await selectEngine("zcode");
      await nativePicker().waitForDisplayed();
    }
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
    if (process.env.FENJUE_E2E_CODEX_REAL === "1") {
      await browser.waitUntil(
        async () => (await picker().getAttribute("data-engine-kind")) === "codex",
        {
          timeout: 20000,
          timeoutMsg: "CX01 first submission did not keep Codex engine",
        },
      );
      expect(await $('[data-testid="execution-engine-model"]').isDisplayed()).toBe(true);
    }
    const sessionId = settled.sessionId || settled.taskId;
    if (!sessionId) throw new Error("CX01 missing persisted session");
    if (process.env.FENJUE_E2E_CODEX_REAL === "1") {
      await selectEngine("zcode");
      await nativePicker().waitForDisplayed();
    }
    const before = await getV4Messages();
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
    await nativePicker().click();
    const nativeOpenBackground = await browser.execute(async () => {
      const button = document.querySelector('[data-testid="chat-model-select-trigger"]')!;
      // Button 有颜色过渡；比较完成态，避免把动画中间值当成另一套底色。
      await Promise.all(button.getAnimations().map((animation) => animation.finished.catch(() => {})));
      return getComputedStyle(button).backgroundColor;
    });
    await browser.keys(["Escape"]);
    await selectEngine("codex");
    await browser.waitUntil(
      async () => (await picker().getAttribute("data-engine-kind")) === "codex" && (await picker().isEnabled()),
      { timeout: 20000, timeoutMsg: "CX01 Codex projection missing" },
    );
    // 模型按钮显示的值来自会话权威配置。
    const authoritativeModel = async () =>
      (await modelPicker().getAttribute("data-model-current-value")) ?? "";
    await browser.waitUntil(async () => (await authoritativeModel()).length > 0, {
      timeout: 20000,
      timeoutMsg: "CX01 Codex engine config missing",
    });
    await assertToolbarOrder("execution-engine-model");
    expect(await nativePicker().isExisting()).toBe(false);
    const currentCodexModel = await authoritativeModel();
    expect(await modelPicker().getTagName()).toBe("button");
    expect(await modelPicker().getAttribute("aria-haspopup")).toBe("dialog");
    expect(await modelPicker().getAttribute("data-model-current-value")).toBe(currentCodexModel);

    if (
      process.env.FENJUE_E2E_CODEX_REAL === "1" ||
      process.env.FENJUE_E2E_CODEX_MODEL_MENU === "1"
    ) {
      // 模型目录可从本地 Codex 读取，菜单回归可独立于真实模型请求执行。
      await modelPicker().waitForEnabled({ timeout: 45000 });
      await modelPicker().click();
      const panel = () => $('[data-testid="composer-model-panel"]');
      await panel().waitForDisplayed();
      const slider = () => $('[data-testid="composer-thought-slider"]');
      await slider().waitForDisplayed({ timeout: 45000 });
      const levels = JSON.parse((await slider().getAttribute("data-levels")) ?? "[]") as string[];
      expect(levels.length).toBeGreaterThan(1);
      await browser.waitUntil(
        async () => (await slider().getAttribute("aria-disabled")) !== "true",
      );
      await browser.execute(() =>
        document
          .querySelector<HTMLInputElement>('[data-testid="composer-thought-slider"]')
          ?.focus(),
      );
      await browser.keys(["End"]);
      await browser.waitUntil(
        async () => (await slider().getValue()) === String(levels.length - 1),
      ).catch(async (error: unknown) => {
        const diagnostic = await browser.execute(() => ({
          active: document.activeElement?.outerHTML,
          slider: document.querySelector('[data-testid="composer-thought-slider"]')?.outerHTML,
          acks: (window as unknown as { __zcodeV4CommandAcksE2E?: unknown[] }).__zcodeV4CommandAcksE2E?.slice(-8),
        }));
        throw new Error(`${String(error)}; diagnostic=${JSON.stringify(diagnostic)}`);
      });
      const selectedEffortLabel = await slider().getAttribute("aria-valuetext");
      expect(selectedEffortLabel).not.toBe("—");
      // 同一 ghost 组件保证打开底色与焚诀一致，不再以 accent 蓝色绘制。
      expect(await modelPicker().getAttribute("data-variant")).toBe("ghost");
      expect(
        await browser.execute(
          () =>
            getComputedStyle(document.querySelector('[data-testid="execution-engine-model"]')!)
              .backgroundColor,
        ),
      ).toBe(nativeOpenBackground);
      const items = await panel().$$('[role="option"]');
      expect(items.length).toBeGreaterThan(1);
      let changedModel = false;
      for (const item of items) {
        if ((await item.getAttribute("aria-selected")) !== "true") {
          await item.click();
          changedModel = true;
          break;
        }
      }
      if (!changedModel) throw new Error("CX01 missing alternative model");
      await browser.waitUntil(async () => (await authoritativeModel()) !== currentCodexModel);
      const selectModel = async (modelId: string) => {
        await modelPicker().waitForEnabled({ timeout: 20000 });
        const options = await panel().$$('[role="option"]');
        let found = false;
        for (const item of options) {
          if ((await item.getAttribute("data-testid"))?.endsWith(modelId)) {
            await item.click();
            found = true;
            break;
          }
        }
        if (!found) throw new Error(`CX01 missing model ${modelId}`);
        await browser.waitUntil(async () => (await authoritativeModel()) === modelId);
      };
      // 后续审批与续聊段沿用原模型。
      await selectModel(currentCodexModel);
      await slider().waitForEnabled();
      await browser.waitUntil(
        async () => (await slider().getAttribute("aria-disabled")) !== "true",
      );
      await browser.execute(() =>
        document
          .querySelector<HTMLInputElement>('[data-testid="composer-thought-slider"]')
          ?.focus(),
      );
      await browser.keys(["End"]);
      await browser.waitUntil(
        async () => (await slider().getValue()) === String(levels.length - 1),
      );
      await browser.keys(["Escape"]);
    }
    await browser.refresh();
    await waitForDefaultWorkspaceReady(30000);
    await selectV4TaskById(sessionId);
    await browser.waitUntil(
      async () =>
        (await picker().isExisting()) &&
        (await picker().getAttribute("data-engine-kind")) === "codex",
      { timeout: 30000, timeoutMsg: "CX01 restored engine missing" },
    );
    if (process.env.FENJUE_E2E_CODEX_MODEL_MENU === "1") {
      await modelPicker().waitForEnabled({ timeout: 45000 });
      await modelPicker().click();
      await $('[data-testid="composer-model-panel"]').waitForDisplayed();
      const restoredSlider = $('[data-testid="composer-thought-slider"]');
      await restoredSlider.waitForDisplayed({ timeout: 45000 });
      const restoredLevels = JSON.parse(
        (await restoredSlider.getAttribute("data-levels")) ?? "[]",
      ) as string[];
      expect(await restoredSlider.getValue()).toBe(String(restoredLevels.length - 1));
      await browser.keys(["Escape"]);
    }
    await selectEngine("zcode");
    await browser.waitUntil(
      async () => (await picker().getAttribute("data-engine-kind")) === "zcode" && (await picker().isEnabled()),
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

    if (process.env.FENJUE_E2E_CODEX_REAL !== "1") {
      // CX06：撤下闲置模型后重启 Host。取消补选保持 Codex，随后选择合成模型验证真实发送。
      await selectEngine("codex");
      const nativeConfig = await getV4ModelConfig();
      if (!nativeConfig.provider) throw new Error("CX06 missing inactive native provider");
      const emptyCatalog = process.env.FENJUE_E2E_CODEX_EMPTY_CATALOG === "1";
      if (emptyCatalog) {
        // 回放夹具还会 seed 备用 Provider。只撤下当前模型会留下可选项。
        for (const { id } of await readModelProviders()) {
          await removeCustomProviderFromPersonalConfig(id);
        }
        expect(await readModelProviders()).toEqual([]);
      } else {
        await removeCustomProviderFromPersonalConfig(nativeConfig.provider);
      }
      await refreshSeededOpenAIProvidersThroughSettings([]);
      await reloadElectronSessionPreservingBrowserProfile(browser);
      await waitForDefaultWorkspaceReady(30_000);
      await selectV4TaskById(sessionId);
      const providerId = "engine-recovery-provider";
      const modelId = "engine-recovery-model";
      const openRecovery = async () => {
        await picker().waitForClickable({ timeout: 30_000 });
        expect(await picker().getAttribute("data-engine-kind")).toBe("codex");
        await picker().click();
        await $('[data-testid="execution-engine-option-zcode"]').click();
        await $('[data-testid="native-engine-recovery"]').waitForDisplayed();
      };
      // Electron 冷重启会替换 WebDriver session，重新取得弹窗按钮，不能复用上一个 element handle。
      const confirm = () => $('[data-testid="native-engine-recovery-confirm"]');
      if (emptyCatalog) {
        const artifacts = process.env.ZCODE_E2E_ARTIFACT_DIR;
        if (!artifacts) throw new Error("CX06 requires an isolated E2E artifact directory");
        const db = new DatabaseSync(
          join(getE2EAppDataPaths().storageRoot, "cli", "db", "db.sqlite"),
          { readOnly: true },
        );
        try {
          const readEngine = db.prepare(
            "select data, time_updated from session_entry where session_id = ? and type = 'runtime/execution_engine'",
          );
          const beforeEngine = readEngine.get(sessionId);
          expect(JSON.parse(String(beforeEngine?.data))).toMatchObject({ kind: "codex" });
          await openRecovery();
          const ack = await waitForLatestV4CommandAck("switchExecutionEngine", 30_000, "failed");
          expect(ack?.reasonCode).toBe("engine.nativeSelectionRequired");
          const empty = $('[data-testid="native-engine-recovery-empty"]');
          await empty.waitForDisplayed({
            timeout: 30_000,
            timeoutMsg: "CX06 target Host did not return a ready, empty native model directory",
          });
          const emptyMessage = await empty.getText();
          expect(emptyMessage).toMatch(
            /^(目标设备暂无可用模型，请先配置模型。|Configure an available model on the target device first\.)$/u,
          );
          const confirmEnabled = await confirm().isEnabled();
          expect(confirmEnabled).toBe(false);
          const projectedEngine = await picker().getAttribute("data-engine-kind");
          expect(projectedEngine).toBe("codex");
          const afterEngine = readEngine.get(sessionId);
          expect(afterEngine).toEqual(beforeEngine);
          await browser.saveScreenshot(join(artifacts, "cx06-empty-catalog.png"));
          await writeFile(
            join(artifacts, "cx06-empty-catalog.json"),
            JSON.stringify(
              {
                sessionId,
                ack,
                emptyMessage,
                confirmEnabled,
                projectedEngine,
                persistedEngine: JSON.parse(String(afterEngine?.data)),
                persistedEntryUnchanged: true,
              },
              null,
              2,
            ),
          );
        } finally {
          db.close();
        }
      } else {
        await openRecovery();
      }
      expect(await confirm().isEnabled()).toBe(false);
      await $('[data-testid="native-engine-recovery-cancel"]').click();
      await $('[data-testid="native-engine-recovery"]').waitForDisplayed({ reverse: true });
      expect(await picker().getAttribute("data-engine-kind")).toBe("codex");
      await restartWithSeededOpenAIProviders([
        { providerId, providerName: "Engine Recovery", modelId },
      ]);
      await selectV4TaskById(sessionId);
      if (process.env.FENJUE_E2E_CODEX_MOBILE_RECOVERY === "1") {
        const endpoint = process.env.ZCODE_WEB_REMOTE_CONTROL_URL;
        const artifacts = process.env.ZCODE_E2E_ARTIFACT_DIR;
        if (!endpoint || !artifacts) throw new Error("CX06 requires an isolated mobile relay");
        const pairingUrl = await obtainUnreadPairingUrl(new URL(endpoint).origin);
        const executablePath = process.env.ZCODE_E2E_MOBILE_BROWSER_EXECUTABLE;
        const chrome = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
        try {
          const context = await chrome.newContext({
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
          });
          await seedMobileFixtureLogin(context);
          const page = await context.newPage();
          let connections = 0;
          let disconnect: (() => Promise<void>) | undefined;
          await page.routeWebSocket(/\/api\/v1\/remote\/ws2(?:\?|$)/u, (route: WebSocketRoute) => {
            const relay = route.connectToServer();
            connections++;
            disconnect = async () => {
              await Promise.all([
                route.close({ code: 4001, reason: "CX06 transport interruption" }),
                relay.close({ code: 4001, reason: "CX06 transport interruption" }),
              ]);
            };
          });
          await openMobilePairingPage(page, pairingUrl, {
            artifactDir: artifacts, caseMarker: "CX06-mobile", phase: "cx06-mobile-pairing",
            readySelector: '[data-testid="sidebar"], [data-mobile-page="chat"]',
          });
          await showMobileTaskHome(page);
          const toggles = page.getByTestId("virtual-project-toggle");
          for (const toggle of await toggles.all()) {
            if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
          }
          await page.getByTestId(`task-item-${sessionId}`).first().click();
          const timeline = page.getByTestId("v4-timeline");
          await timeline.getByText(E2E_REPLY_TOKEN, { exact: true }).first().waitFor();
          await waitMobileTaskView({ taskId: sessionId, workspacePath: DEFAULT_WORKSPACE });
          const engine = page.getByTestId("execution-engine-select");
          await engine.locator('xpath=self::*[@data-engine-kind="codex"]').waitFor();
          await engine.click();
          await page.getByTestId("execution-engine-option-zcode").click();
          await page.getByTestId("native-engine-recovery-model").click();
          const option = page.getByTestId(testId(TID_CHAT_MODEL_SELECT_ITEM, encodeCustomModelValue(providerId, modelId)));
          if (!(await option.isVisible()))
            await page.locator(`[data-model-provider-key="registry-provider:${providerId}"]`).click();
          await option.click();
          await page.getByTestId("native-engine-recovery-confirm").click();
          const nativeEngine = page.locator('[data-testid="execution-engine-select"][data-engine-kind="zcode"]');
          await nativeEngine.waitFor();
          await browser.waitUntil(async () => {
            const model = await getV4ModelConfig();
            return model.provider === providerId && model.model === modelId;
          }, { timeout: 30_000 });
          const connectionBefore = connections;
          if (!disconnect) throw new Error("CX06 mobile relay socket missing");
          await disconnect();
          await browser.waitUntil(() => connections > connectionBefore, {
            timeout: 30_000, timeoutMsg: "CX06 mobile relay did not reconnect",
          });
          await waitMobileTaskView({ taskId: sessionId, workspacePath: DEFAULT_WORKSPACE });
          await nativeEngine.waitFor();
          await timeline.getByText(E2E_REPLY_TOKEN, { exact: true }).first().waitFor();
          await page.getByTestId("v4-composer-input").fill('E2E_CODEX_NATIVE_RECOVERY: Reply with exactly "CX06_NATIVE_RECOVERED".');
          await page.getByTestId("v4-composer-send").click();
          await timeline.getByText("CX06_NATIVE_RECOVERED", { exact: true }).waitFor();
          await waitForV4AssistantMessageContaining("CX06_NATIVE_RECOVERED");
          await waitForV4ConversationState(
            (state) => state.sessionId === sessionId && state.state === "idle",
            "CX06 target Host did not settle the mobile turn",
          );
          const db = new DatabaseSync(join(getE2EAppDataPaths().storageRoot, "cli", "db", "db.sqlite"), {
            readOnly: true,
          });
          let execution;
          try {
            execution = db.prepare(
              "select provider_id as providerId, model_id as modelId from model_usage where session_id = ? and query_source = 'main_turn' order by started_at desc limit 1",
            ).get(sessionId);
          } finally {
            db.close();
          }
          expect(execution).toMatchObject({ providerId, modelId });
          await page.screenshot({ path: join(artifacts, "cx06-mobile-recovery.png") });
          await writeFile(join(artifacts, "cx06-mobile-recovery.json"), JSON.stringify({
            sessionId, providerId, modelId, viewport: 390, connectionBefore, connections,
            reply: "CX06_NATIVE_RECOVERED", execution,
          }, null, 2));
        } finally {
          await chrome.close();
        }
        return;
      }
      await openRecovery();
      await $('[data-testid="native-engine-recovery-model"]').click();
      const model = $(
        `[data-testid="${testId(TID_CHAT_MODEL_SELECT_ITEM, encodeCustomModelValue(providerId, modelId))}"]`,
      );
      if (!(await model.isDisplayed()))
        await $('[data-model-provider-key="registry-provider:engine-recovery-provider"]').moveTo();
      await model.waitForClickable();
      await model.click();
      if (process.env.FENJUE_E2E_CODEX_LEGACY_ACK === "1")
        await replayLegacyRecoveryAck(sessionId, providerId, modelId);
      await confirm().click();
      await browser.waitUntil(
        async () =>
          (await picker().getAttribute("data-engine-kind")) === "zcode" &&
          (await getV4ModelConfig()).model === modelId,
      );
      await reloadElectronSessionPreservingBrowserProfile(browser);
      await waitForDefaultWorkspaceReady(30_000);
      await selectV4TaskById(sessionId);
      await browser.waitUntil(
        async () =>
          (await picker().getAttribute("data-engine-kind")) === "zcode" &&
          (await getV4ModelConfig()).model === modelId,
      );
      expect((await getV4Messages()).map((m) => m.text)).toEqual(before.map((m) => m.text));
      await sendV4Prompt('E2E_CODEX_NATIVE_RECOVERY: Reply with exactly "CX06_NATIVE_RECOVERED".');
      await waitForV4AssistantMessageContaining("CX06_NATIVE_RECOVERED");
      return;
    }
    await selectEngine("codex");
    await browser.waitUntil(
      async () => (await picker().getAttribute("data-engine-kind")) === "codex" && (await picker().isEnabled()),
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
        async () => (await picker().getAttribute("data-engine-kind")) === "codex" && (await picker().isEnabled()),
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
          (await picker().getAttribute("data-engine-kind")) === "codex" &&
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
    await selectEngine("zcode");
    await browser.waitUntil(
      async () => (await picker().getAttribute("data-engine-kind")) === "zcode" && (await picker().isEnabled()),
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
    await selectEngine("codex");
    await browser.waitUntil(
      async () => (await picker().getAttribute("data-engine-kind")) === "codex" && (await picker().isEnabled()),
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
