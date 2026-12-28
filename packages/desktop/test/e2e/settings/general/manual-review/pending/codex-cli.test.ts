import {
  TID_CHAT_MODEL_SELECT_ITEM,
  TID_MINIMAX_ENGINE,
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  TID_WORKBUDDY_ENGINE,
  testId,
} from "@zcode/shared/test-ids";
import { clearAppData, clickTestIdByDom } from "#e2e/helpers/desktop-app";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

async function readDownloadSource() {
  return $('[data-testid="engine-source"]').getAttribute("data-value");
}

async function selectDownloadSource(value: string) {
  await $('[data-testid="engine-source"]').click();
  await $(`[data-engine-source-option="${value}"]`).click();
}

describe("本机 Codex CLI 管理", () => {
  after(async () => {
    await clearAppData();
  });

  it("不配置供应商也能查看版本并重新读取可见目录", async () => {
    await prepareV4ConversationE2E({ skipProvider: true });
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
    await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "codexCli"));
    expect(await $('[data-testid="codex-target-local"]').getAttribute("aria-pressed")).toBe("true");
    expect(await $('[data-testid="codex-target-peer"]').isExisting()).toBe(false);
    const source = $('[data-testid="engine-source"]');
    await source.waitForDisplayed();
    await clickTestIdByDom("engine-native");
    await $('[data-testid="native-detail"]').waitForDisplayed();
    await clickTestIdByDom("engine-dsh");
    const dsh = $('[data-testid="dsh-engine"]');
    await dsh.waitForDisplayed();
    expect(await $('[data-testid="external-dsh"]').isExisting()).toBe(false);
    expect(await $('[data-testid="external-codex"]').isExisting()).toBe(false);
    expect(await $('[data-testid="engine-dsh"]').getText()).toContain("DeepSeek Harness");
    expect(await dsh.getAttribute("data-state")).toBe("missing");
    const installDsh = process.env.FENJUE_E2E_DSH_INSTALL === "1";
    if (installDsh) {
      const install = dsh.$("button");
      await install.waitForEnabled({ timeout: 10000 });
      await install.click();
      await dsh.$('[role="status"]').waitForDisplayed();
      await browser.waitUntil(async () => (await dsh.getAttribute("data-state")) === "installed", {
        timeout: 180000,
        interval: 1000,
      });
    }
    if ((await dsh.getAttribute("data-state")) === "installed") {
      const dshQuota = $('[data-testid="dsh-quota"]');
      await dshQuota.waitForDisplayed();
      await browser.waitUntil(
        async () => (await dshQuota.getAttribute("data-state")) !== "loading",
        { timeout: 30000 },
      );
      expect(["ready", "error"]).toContain(await dshQuota.getAttribute("data-state"));
      const dshCheck = $('[data-testid="dsh-update-check"]');
      await dshCheck.waitForDisplayed();
      await browser.waitUntil(async () => await dshCheck.isEnabled(), { timeout: 30000 });
    }
    for (const [engine, engineTestId] of [
      ["workbuddy", TID_WORKBUDDY_ENGINE],
      ["minimax", TID_MINIMAX_ENGINE],
    ] as const) {
      await clickTestIdByDom(`engine-${engine}`);
      const card = $(`[data-testid="${engineTestId}"]`);
      await card.waitForDisplayed();
      const installButton = card.$(`[data-testid="${engineTestId}-install"]`);
      const state = await card.getAttribute("data-state");
      if (state === "missing") {
        // Missing + Node/npm ready shows one-click install even when registry candidate lookup failed.
        const hasInstallButton = await installButton.isExisting();
        const hasNodePrerequisite = /Node(?:\.js)?/u.test(await card.getText());
        expect(hasInstallButton || hasNodePrerequisite).toBe(true);
      } else {
        expect(await installButton.isExisting()).toBe(false);
        if (state === "installed") {
          const check = $(`[data-testid="${engine}-update-check"]`);
          await check.waitForDisplayed();
          await browser.waitUntil(async () => await check.isEnabled(), { timeout: 30000 });
        }
      }
    }
    await clickTestIdByDom("engine-codex");
    // Codex missing: settings now carries the candidate itself, so the install button appears
    // without a separate "check" click. `missing` is only true in the Fen Jue packaged runtime
    // (ZCODE_CODEX_LICENSE_PATH injected by Main), which this dev E2E build does not set, so
    // the button is asserted only when it actually shows up; otherwise the branch is skipped.
    const codexInstall = $('[data-testid="codex-install"]');
    if (await codexInstall.isExisting()) {
      expect(await codexInstall.isEnabled()).toBe(true);
      expect(/\d+\.\d+\.\d+/u.test(await codexInstall.getText())).toBe(true);
    }
    const codexQuota = $('[data-testid="codex-quota"]');
    await codexQuota.waitForDisplayed();
    // Quota is only requested once a runtime exists (effect gated on `runtime`); without a
    // runtime the card stays in `loading`. Pre-existing behaviour, not part of one-click install.
    if (await $('[data-testid="codex-version"]').isExisting()) {
      await browser.waitUntil(
        async () => (await codexQuota.getAttribute("data-state")) !== "loading",
        { timeout: 30000 },
      );
      expect(["ready", "error"]).toContain(await codexQuota.getAttribute("data-state"));
    }
    const original = await readDownloadSource();
    await selectDownloadSource("official");
    await clickTestIdByDom("engine-save");
    await $('[data-testid="engine-saved"]').waitForDisplayed();
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
    await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "codexCli"));
    await source.waitForDisplayed();
    expect(await readDownloadSource()).toBe("official");
    await selectDownloadSource(original!);
    await clickTestIdByDom("engine-save");
    await $('[data-testid="engine-saved"]').waitForDisplayed();
    const account = $('[data-testid="codex-account"]');
    await browser.waitUntil(async () => (await account.getAttribute("data-auth")) === "none", {
      timeout: 30000,
    });
    await $('[data-testid="codex-login"]').waitForEnabled();
    const apiKeyInput = $('[data-testid="codex-api-key-input"]');
    await apiKeyInput.waitForDisplayed();
    expect(await apiKeyInput.getAttribute("type")).toBe("password");
    expect(await apiKeyInput.getAttribute("autocomplete")).toBe("off");
    expect(await $('[data-testid="codex-api-key-save"]').isEnabled()).toBe(false);
    const external = await browser.electron.mock("shell", "openExternal");
    try {
      await external.mockResolvedValue(undefined);
      await clickTestIdByDom("codex-login");
      const cancel = $('[data-testid="codex-account"] [role="status"] button');
      await cancel.waitForDisplayed({ timeout: 20000 });
      await cancel.click();
      await $('[data-testid="codex-login"]').waitForEnabled({ timeout: 30000 });
      expect(await account.getAttribute("data-auth")).toBe("none");
      expect(await $('[data-testid="codex-account"] [role="alert"]').isExisting()).toBe(false);
    } finally {
      await external.mockRestore();
    }
    const version = $('[data-testid="codex-version"]');
    await browser.waitUntil(async () => /\d+\.\d+\.\d+/.test(await version.getText()), {
      timeout: 30000,
    });
    if (
      process.env.FENJUE_E2E_CODEX_REGISTRY === "1" ||
      process.env.FENJUE_E2E_CODEX_INSTALL === "1"
    ) {
      const check = $('[data-testid="codex-check"]');
      await check.waitForEnabled();
      await check.click();
      await browser.waitUntil(
        async () =>
          (await $('[data-testid="codex-release"]').isDisplayed()) ||
          (await $(
            '[data-settings-search-id="settings.codex.title"] [role="alert"]',
          ).isDisplayed()),
        { timeout: 20000 },
      );
      const alert = $(
        '[data-settings-search-id="settings.codex.title"] section:first-of-type [role="alert"]',
      );
      if (await alert.isDisplayed()) throw new Error(await alert.getText());
      await $('[data-testid="codex-release"]').waitForDisplayed({ timeout: 20000 });
    }
    if (process.env.FENJUE_E2E_CODEX_INSTALL === "1") {
      const original = await version.getText();
      const target = (await $('[data-testid="codex-release"]').getText()).match(
        /\d+\.\d+\.\d+/u,
      )?.[0];
      if (!target) throw new Error("Missing stable release");
      const failure = $(
        '[data-settings-search-id="settings.codex.title"] section:first-of-type [role="alert"]',
      );
      await clickTestIdByDom("codex-install");
      await browser.waitUntil(
        async () =>
          (await failure.isDisplayed()) ||
          ((await version.getText()).startsWith(target + " ") &&
            (await $('[data-testid="codex-rollback"]').isEnabled())),
        { timeout: 34 * 60_000, interval: 1000 },
      );
      if (await failure.isDisplayed()) throw new Error(await failure.getText());
      await clickTestIdByDom("codex-rollback");
      await browser.waitUntil(async () => (await version.getText()) === original, {
        timeout: 40000,
      });
      await $('[data-testid="codex-refresh"]').waitForEnabled({ timeout: 30000 });
    }
    const list = $('[data-testid="codex-models"]');
    await list.waitForDisplayed({ timeout: 30000 });
    const hiddenId = await $("[data-codex-model]").getAttribute("data-codex-model");
    if (!hiddenId) throw new Error("Missing official Codex model");
    const custom = "fixture-custom-codex";
    const input = $('[data-testid="codex-custom-id"]');
    await input.setValue(custom);
    await clickTestIdByDom("codex-add");
    const row = $(`[data-codex-model="${custom}"]`);
    await row.waitForExist();
    await input.setValue(custom);
    expect(await $('[data-testid="codex-add"]').isEnabled()).toBe(false);
    await input.clearValue();
    await clickTestIdByDom("codex-default-" + custom);
    await clickTestIdByDom("codex-hide-" + custom);
    expect(await row.getAttribute("data-hidden")).toBe("true");
    expect(await row.getAttribute("data-default")).toBe("false");
    await clickTestIdByDom("codex-hide-" + custom);
    await clickTestIdByDom("codex-default-" + custom);
    await clickTestIdByDom("codex-hide-" + hiddenId);
    const before = await list.getAttribute("data-fetched");
    await clickTestIdByDom("codex-refresh");
    await browser.waitUntil(
      async () => Number(await list.getAttribute("data-fetched")) > Number(before),
      { timeout: 30000 },
    );
    const ids = await browser.execute(() =>
      Array.from(
        document.querySelectorAll('[data-codex-model][data-hidden="false"]'),
        (row) => row.getAttribute("data-codex-model")!,
      ),
    );
    expect(ids).toContain(custom);
    expect(ids).not.toContain(hiddenId);
    expect(ids.length).toBeGreaterThan(1);
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    const engine = $('[data-testid="execution-engine-select"]');
    await engine.waitForEnabled({ timeout: 20000 });
    await engine.click();
    const option = $('[data-testid="execution-engine-option-dsh"]');
    if (installDsh) {
      await option.waitForDisplayed({ timeout: 10000 });
      // 新增菜单项会触发布局防误点保护，等待实际保护标记解除。
      await browser.waitUntil(
        async () => await option.execute((el) => !el.closest("[data-layout-settling]")),
      );
      await option.click();
      await $('[data-testid="execution-engine-select"][data-engine-kind="dsh"]').waitForDisplayed();
      await option.waitForExist({ reverse: true });
      await engine.waitForStable();
      await engine.click();
    } else expect(await option.isExisting()).toBe(false);
    await $('[data-testid="execution-engine-option-codex"]').click();
    const picker = $('[data-testid="execution-engine-model"]');
    await picker.waitForEnabled({ timeout: 20000 });
    expect(await picker.getText()).toContain(custom);
    await picker.click();
    const items = ids.map((id) => testId(TID_CHAT_MODEL_SELECT_ITEM, id));
    await browser.waitUntil(
      () =>
        browser.execute((expected) => {
          const panel = document.querySelector('[data-testid="composer-model-panel"]');
          const actual = new Set(
            Array.from(panel?.querySelectorAll("[data-testid]") ?? [], (row) =>
              row.getAttribute("data-testid"),
            ),
          );
          return expected.every((id) => actual.has(id));
        }, items),
      { timeout: 15000 },
    );
    const hiddenItem = testId(TID_CHAT_MODEL_SELECT_ITEM, hiddenId);
    expect(
      await $(`[data-testid="composer-model-panel"] [data-testid="${hiddenItem}"]`).isExisting(),
    ).toBe(false);
    await browser.keys("Escape");
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
    await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "codexCli"));
    await row.waitForExist();
    await clickTestIdByDom("codex-hide-" + hiddenId);
    await clickTestIdByDom("codex-reset-default");
    await clickTestIdByDom("codex-remove-" + custom);
    await row.waitForExist({ reverse: true });
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    await picker.waitForDisplayed();
    expect(await picker.getText()).toContain(custom);
  });
});
