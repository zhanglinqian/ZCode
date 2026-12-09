// 只读页面验收（docs/paired-devices §6.2）：设置 → 远程设备里，仅控制端设备（手机）的状态读入站快照，
// 不得再显示「未连接，会自动重试」。不创建配对、不改任何设置、不向模型发消息。
//
// 用法：node paired-device-controller-status.mjs [CDP 端口=9341] [期望在线的设备名]
//   第二个参数给设备名时，断言该设备此刻显示「已连接」（手机已连入本机后再跑）。
//   省略时只做不变量检查：仅控制端设备行只能是 已连接 / 未连接，可被控设备行不受影响。
// 场景 2（手机断开后状态变为「未连接」）：保持设置页打开，在手机上杀掉应用，再跑一次本脚本并省略第二个参数。
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const port = process.argv[2] ?? "9341";
const expectOnlineName = process.argv[3];
const RETRYING = /未连接，会自动重试|Not connected, retrying automatically/i;
const ONLINE = /^已连接$|^Connected$/i;

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
try {
  const page = browser
    .contexts()[0]
    .pages()
    .find((p) => p.url().includes("/out/renderer/"));
  assert(page, "renderer page not found");
  const back = page.getByRole("button", { name: /返回工作区|Back to workspace/i }).first();
  if (await back.isVisible()) await back.click();
  await page.getByTestId("paired-devices-open").click();
  await page.getByTestId("paired-devices-manage").click();
  await page.getByTestId("paired-devices-settings").waitFor({ timeout: 30000 });

  // 设备行 = 含「仅控制端」标签或状态点的列表项；按行读取名称与状态。
  const rows = await page.evaluate(() => {
    const read = (element) => (element.textContent ?? "").replace(/\s+/g, " ").trim();
    return [...document.querySelectorAll("[data-testid=paired-devices-settings] li")]
      .filter((li) => li.querySelector("[data-testid=paired-device-dialog-status]") || li.querySelector("p"))
      .map((li) => {
        const status = li.querySelector("[data-testid=paired-device-dialog-status]");
        return {
          name: read(li.querySelector("p") ?? li).slice(0, 80),
          controller: li.textContent?.includes("仅控制端") || /Controller only/i.test(li.textContent ?? ""),
          status: status?.dataset.connectionStatus ?? null,
          text: status ? read(status) : "",
        };
      })
      .filter((row) => row.controller || row.status);
  });
  assert(rows.length > 0, "no paired device rows; pair a device first");

  const controllers = rows.filter((row) => row.controller);
  const hosts = rows.filter((row) => !row.controller);
  for (const row of controllers) {
    assert(!RETRYING.test(row.text), `${row.name}: controller row must not say "retrying automatically" (got "${row.text}")`);
    assert(
      row.status === "online" || row.status === "notConnected" || row.status === null,
      `${row.name}: unexpected controller status ${row.status}`,
    );
    if (row.status !== null) {
      assert(
        (row.status === "online") === ONLINE.test(row.text),
        `${row.name}: status ${row.status} disagrees with text "${row.text}"`,
      );
    }
  }
  // 可被控设备行仍是原有三种状态之一（读切换器连接状态）。
  for (const row of hosts) {
    assert(
      ["online", "connecting", "offline"].includes(row.status ?? ""),
      `${row.name}: host row status changed unexpectedly to ${row.status}`,
    );
  }
  if (expectOnlineName) {
    const target = controllers.find((row) => row.name.includes(expectOnlineName));
    assert(target, `controller device "${expectOnlineName}" not found`);
    assert(target.status === "online", `${expectOnlineName}: expected online, got ${target.status} ("${target.text}")`);
  }

  for (const row of rows) {
    console.log(`${row.controller ? "controller" : "host      "}  ${row.status ?? "(no status)"}  ${row.name}`);
  }
  console.log(
    `PAIRED DEVICE CONTROLLER STATUS PASSED: ${controllers.length} controller row(s), ${hosts.length} host row(s)`,
  );
} finally {
  await browser.close();
}
