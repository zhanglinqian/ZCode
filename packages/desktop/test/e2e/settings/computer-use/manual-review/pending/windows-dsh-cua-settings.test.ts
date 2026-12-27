import { TID_SETTINGS_SECTION_NAV, TID_TASK_SETTINGS_BUTTON, testId } from "@zcode/shared/test-ids";
import { clearAppData, clickTestIdByDom } from "#e2e/helpers/desktop-app";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

const describeWindows = process.platform === "win32" ? describe : describe.skip;

describeWindows("Windows DSH Computer Use 设置", () => {
  after(async () => {
    await clearAppData();
  });

  it("Windows Computer Use 不展示 macOS TCC 权限行", async () => {
    await prepareV4ConversationE2E({ skipProvider: true });
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON);
    await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "computerUse"));

    const toggle = $(
      '[data-settings-search-id="settings.computerUse.toggleLabel"] [role="switch"]',
    );
    await toggle.waitForDisplayed();
    if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
    await browser.waitUntil(async () => (await toggle.getAttribute("aria-checked")) === "true");

    expect(
      await $('[data-settings-search-id="cuaPermission.perm.accessibility"]').isExisting(),
    ).toBe(false);
    expect(
      await $('[data-settings-search-id="cuaPermission.perm.screenRecording"]').isExisting(),
    ).toBe(false);
  });
});
