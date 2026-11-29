import { join } from "node:path";
import {
  TID_AUTOMATIONS_OPEN,
  TID_PAIRED_DEVICES_OPEN,
  TID_PAIRED_DEVICE_SWITCHER_ITEM,
  TID_TASK_NEW_BUTTON,
} from "@zcode/shared/test-ids";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

describe("桌面侧栏主导航", () => {
  before(async () => {
    await prepareV4ConversationE2E({ skipProvider: true });
  });

  it("SNAV01：桌面保留自动化和插件市场入口及导航", async () => {
    for (const theme of ["zai-light", "zai-dark"]) {
      for (const locale of ["zh-CN", "en-US"]) {
        await browser.execute(
          (theme, locale) => {
            const actions = (
              window as typeof window & {
                __testActions?: {
                  setTheme(value: string): void;
                  setLocale(value: string): void;
                };
              }
            ).__testActions;
            if (!actions) throw new Error("缺少界面测试入口");
            actions.setTheme(theme);
            actions.setLocale(locale);
          },
          theme,
          locale,
        );
        const navigation = $('[data-testid="sidebar-primary-navigation"]');
        await navigation.waitForDisplayed();
        const automation = navigation.$(`[data-testid="${TID_AUTOMATIONS_OPEN}"]`);
        const plugins = navigation.$('[data-testid="plugin-store-sidebar-open"]');
        // 设备切换器在「新建任务」上方（docs/paired-devices §3.6）。E2E 环境未配对任何设备：
        // 只显示「本机」且不可展开（点击不出现设备项），自动化/插件市场照常显示。
        const switcher = navigation.$(`[data-testid="${TID_PAIRED_DEVICES_OPEN}"]`);
        const newTask = navigation.$(`[data-testid="${TID_TASK_NEW_BUTTON}"]`);
        await automation.waitForDisplayed();
        await plugins.waitForDisplayed();
        await switcher.waitForDisplayed();
        const newTaskY = await newTask.getLocation("y");
        expect(await switcher.getLocation("y")).toBeLessThan(newTaskY);
        expect(await switcher.getAttribute("data-selected-device-id")).toBe("__local__");
        expect((await switcher.getText()).trim()).toBe(
          locale === "zh-CN" ? "本机" : "This device",
        );
        await automation.click();
        await browser.waitUntil(
          async () => (await automation.getAttribute("aria-pressed")) === "true",
        );
        await plugins.click();
        await browser.waitUntil(
          async () => (await plugins.getAttribute("aria-pressed")) === "true",
        );
        expect(await automation.getAttribute("aria-pressed")).toBe("false");
        // 未配对时切换器不可展开：点击后不出现任何设备项，本机视图下自动化/插件市场仍在。
        await switcher.click();
        await browser.pause(300);
        expect(await $(`[data-testid="${TID_PAIRED_DEVICE_SWITCHER_ITEM}"]`).isExisting()).toBe(
          false,
        );
        expect(await automation.isDisplayed()).toBe(true);
        expect(await plugins.isDisplayed()).toBe(true);
        await browser.saveScreenshot(
          join(process.env.ZCODE_E2E_ARTIFACT_DIR!, `sidebar-navigation-${theme}-${locale}.png`),
        );
      }
    }
  });
});
