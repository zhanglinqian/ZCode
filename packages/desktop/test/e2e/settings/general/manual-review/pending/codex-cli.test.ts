import {
  TID_CHAT_MODEL_SELECT_ITEM,
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import { clearAppData, clickTestIdByDom } from "#e2e/helpers/desktop-app";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

describe("本机 Codex CLI 管理", () => {
  after(async () => {
    await clearAppData();
  });

  it("不配置供应商也能查看版本并重新读取可见目录", async () => {
    await prepareV4ConversationE2E({ skipProvider: true });
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
    await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "codexCli"));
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
    const before = await list.getAttribute("data-fetched");
    await clickTestIdByDom("codex-refresh");
    await browser.waitUntil(
      async () => Number(await list.getAttribute("data-fetched")) > Number(before),
      { timeout: 30000 },
    );
    const ids = await browser.execute(() =>
      Array.from(
        document.querySelectorAll("[data-codex-model]"),
        (row) => row.getAttribute("data-codex-model")!,
      ),
    );
    expect(ids.length).toBeGreaterThan(0);
    await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
    const engine = $('[data-testid="execution-engine-select"]');
    await engine.waitForEnabled({ timeout: 20000 });
    await engine.click();
    await $('[data-testid="execution-engine-option-codex"]').click();
    const picker = $('[data-testid="execution-engine-model"]');
    await picker.waitForEnabled({ timeout: 20000 });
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
  });
});
