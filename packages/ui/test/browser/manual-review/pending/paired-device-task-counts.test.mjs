import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright-core";
const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const entry =
  "/packages/ui/test/browser/manual-review/pending/paired-device-task-counts.fixture.tsx";
let server, browser, origin;
before(async () => {
  server = await createServer({
    root,
    configFile: false,
    plugins: [
      react(),
      tailwindcss(),
      {
        name: "paired-device-counts-fixture",
        configureServer(vite) {
          vite.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/fixture")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await vite.transformIndexHtml(
                req.url,
                `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body><div id="root"></div><script type="module" src="${entry}"></script></body></html>`,
              ),
            );
          });
        },
      },
    ],
    resolve: { alias: { "@": `${root}packages/ui/src` } },
    optimizeDeps: { entries: [entry.slice(1)] },
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  await server.listen();
  origin = server.resolvedUrls.local[0];
  browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE_PATH });
});
after(async () => {
  await browser?.close();
  await server?.close();
});
for (const [width, locale, theme] of [
  [1200, "zh-CN", "dark"],
  [390, "en-US", "light"],
]) {
  test(`device status counts ${width}/${locale}/${theme}`, { timeout: 120000 }, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(20000);
    const errors = [];
    page.on("pageerror", (error) => {
      errors.push(error.message);
      process.stderr.write(`${error.message}\n`);
    });
    try {
      await page.goto(`${origin}fixture?${new URLSearchParams({ locale, theme })}`, {
        waitUntil: "domcontentloaded",
      });
      // 使用组件已有 test-id，避免依赖本地化标签。
      const deviceTrigger = page.locator("[data-selected-device-id]");
      await deviceTrigger.click();
      const mac = page
        .locator('[data-testid="paired-device-switcher-item"]')
        .filter({ hasText: "MacBook" });
      const pc = page
        .locator('[data-testid="paired-device-switcher-item"]')
        .filter({ hasText: "ROG-9" });
      await mac.waitFor();
      assert.equal(await mac.locator('[data-device-task-status="running"]').textContent(), "3");
      assert.equal(await mac.locator('[data-device-task-status="attention"]').textContent(), "1");
      assert.equal(await mac.locator('[data-device-task-status="completed"]').textContent(), "1");
      assert.equal(await pc.locator('[data-device-task-status="running"]').textContent(), "1");
      assert.equal(await pc.locator('[data-device-task-status="completed"]').count(), 0);
      const rowBox = await mac.boundingBox();
      const badgeBox = await mac.locator('[data-device-task-status="completed"]').boundingBox();
      assert.ok(badgeBox.x + badgeBox.width <= rowBox.x + rowBox.width);
      await mkdir(`${root}packages/desktop/.e2e-artifacts/paired-device-task-counts`, {
        recursive: true,
      });
      await page.screenshot({
        path: `${root}packages/desktop/.e2e-artifacts/paired-device-task-counts/menu-${width}.png`,
      });
      await mac.click();
      await page.getByRole("menu").waitFor({ state: "detached" });
      assert.equal(
        await deviceTrigger.locator('[data-device-task-status="running"]').textContent(),
        "3",
      );
      await page.getByRole("button", { name: "Read completed", exact: true }).click();
      await page.waitForFunction(
        () =>
          !document.querySelector(
            '[data-selected-device-id] [data-device-task-status="completed"]',
          ),
      );
      await page.getByRole("button", { name: "Disconnect", exact: true }).click();
      assert.equal(await deviceTrigger.locator("[data-device-task-status]").count(), 0);
      await page.getByRole("button", { name: "Reconnect", exact: true }).click();
      await deviceTrigger.locator('[data-device-task-status="running"]').waitFor();
      await deviceTrigger.click();
      await pc.click();
      await page.getByRole("menu").waitFor({ state: "detached" });
      assert.equal(
        await deviceTrigger.locator('[data-device-task-status="running"]').textContent(),
        "1",
      );
      await deviceTrigger.click();
      await mac.click();
      await page.getByRole("menu").waitFor({ state: "detached" });
      await page.getByRole("button", { name: "Read failed", exact: true }).click();
      assert.equal(await deviceTrigger.locator("[data-device-task-status]").count(), 0);
      assert.deepEqual(errors, []);
      await mkdir(`${root}packages/desktop/.e2e-artifacts/paired-device-task-counts`, {
        recursive: true,
      });
      await page.screenshot({
        path: `${root}packages/desktop/.e2e-artifacts/paired-device-task-counts/${width}.png`,
      });
    } catch (error) {
      await mkdir(`${root}packages/desktop/.e2e-artifacts/paired-device-task-counts`, {
        recursive: true,
      });
      await writeFile(
        `${root}packages/desktop/.e2e-artifacts/paired-device-task-counts/failure-${width}.html`,
        await page.content(),
      );
      process.stderr.write(`${errors.join("\n")}\n`);
      throw error;
    } finally {
      await page.close();
    }
  });
}
