// 只读页面验收：管理入口导航至设置，生成/添加只有一份配对码 UI；不创建配对或向模型发消息。
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.argv[2] ?? 9341}`);
try {
  const page = browser
    .contexts()[0]
    .pages()
    .find((p) => p.url().includes("/out/renderer/"));
  assert(page);
  const back = page.getByRole("button", { name: /返回工作区|Back to workspace/i }).first();
  if (await back.isVisible()) await back.click();
  await page.getByTestId("paired-devices-open").click();
  await page.getByTestId("paired-devices-manage").click();
  await page.getByTestId("paired-devices-settings").waitFor({ timeout: 30000 });
  assert.equal(
    await page
      .getByRole("dialog")
      .filter({ has: page.getByTestId("paired-devices-settings") })
      .count(),
    0,
  );
  assert.equal(await page.getByTestId("paired-devices-settings").count(), 1);
  const code = page.getByTestId("paired-code-value");
  await code.waitFor();
  assert((await code.inputValue()).startsWith("ZP3-"));
  assert.equal(await page.getByTestId("paired-code-value").count(), 1);
  assert.equal(await page.getByTestId("paired-code-copy").count(), 1);
  assert.equal(await page.getByTestId("paired-code-input").count(), 1);
  const first = await code.inputValue();

  await page.getByRole("button", { name: /返回工作区|Back to workspace/i }).click();
  await page.getByTestId("paired-devices-open").click();
  await page.getByTestId("paired-devices-manage").click();
  await page.getByTestId("paired-devices-settings").waitFor({ timeout: 30000 });
  await code.waitFor();
  assert.equal(
    await code.inputValue(),
    first,
    "leaving and reopening settings must reuse the Main-owned code",
  );

  await page.getByTestId("paired-code-generate").click();
  await page.waitForFunction(
    (previous) => document.querySelector("[data-testid=paired-code-value]")?.value !== previous,
    first,
  );
  console.log(
    "PAIRED DEVICE SETTINGS PASSED: navigation, single panel, single code and regeneration",
  );
} finally {
  await browser.close();
}
