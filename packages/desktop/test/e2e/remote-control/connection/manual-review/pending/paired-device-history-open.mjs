// 双端已有会话的只读回归；任务 id 通过参数传入，不把真实会话数据写入仓库。
// node <本文件> <Mac-CDP端口> <Windows-CDP端口> <Windows任务id> <Mac任务id> [Windows下WSL任务id]
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const [macPort, windowsPort, windowsTask, macTask, wslTask] = process.argv.slice(2);
assert(macPort && windowsPort && windowsTask && macTask, "Provide both ports and task ids");
const evidence = [];

async function openPeerHistory(port, taskId, direction) {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  try {
    const page = browser
      .contexts()[0]
      .pages()
      .find((item) => item.url().includes("/out/renderer/"));
    assert(page, "Main renderer unavailable");
    const peerName = await page.evaluate(
      async () => (await window.zcode.listPairedDevices())[0]?.displayName,
    );
    assert(peerName, "Peer is not paired");
    await page.getByTestId("paired-devices-open").click();
    await page.getByTestId("paired-device-switcher-item").filter({ hasText: peerName }).click();
    await page.waitForFunction(
      () => {
        const toggle = document.querySelector('[data-testid="virtual-project-toggle-all"]');
        return toggle && !toggle.disabled;
      },
      undefined,
      { timeout: 60_000 },
    );
    // 设备切换保留侧栏折叠状态；展开目录后再定位历史任务，避免把折叠误判成连接故障。
    const task = page.getByTestId(`task-item-${taskId}`);
    if (!(await task.isVisible())) {
      const toggle = page.getByTestId("virtual-project-toggle-all");
      if ((await toggle.count()) > 0) {
        if (/收起|折叠|collapse/i.test((await toggle.getAttribute("aria-label")) ?? ""))
          await toggle.click();
        await toggle.click();
      }
    }
    await task.click({ timeout: 60_000 });
    const started = Date.now();
    let snapshot;
    let readySince;
    while (Date.now() - started < 60_000) {
      snapshot = await page.evaluate((id) => {
        const pane = [...document.querySelectorAll('[data-testid^="v4-session-pane-"]')].find(
          (item) => item.getAttribute("data-session-id") === id,
        );
        return {
          paneReady: Boolean(pane),
          rows: pane?.querySelectorAll('[data-testid^="v4-row-"]').length ?? 0,
          composerReady: Boolean(
            pane?.querySelector('[data-testid="v4-composer-input"]:not(:disabled)'),
          ),
          ownerRejected:
            pane?.textContent.includes("Request workspace is not owned by this CLI") ?? false,
          resumeFailed: /fault\.subscribe\.|project\.session-lineage-invalid/.test(
            pane?.textContent ?? "",
          ),
          reconnecting: document.body.innerText.includes("连接恢复后可以继续操作"),
          sidebarNotice:
            document
              .querySelector('[data-testid="paired-device-connection-notice"]')
              ?.getAttribute("data-connection-status") ?? null,
        };
      }, taskId);
      if (snapshot.ownerRejected || snapshot.resumeFailed) break;
      if (
        snapshot.rows > 0 &&
        snapshot.composerReady &&
        !snapshot.reconnecting &&
        !snapshot.sidebarNotice
      ) {
        readySince ??= Date.now();
        if (Date.now() - readySince >= 3000) break;
      } else readySince = undefined;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    evidence.push({ direction, ...snapshot });
    console.log(JSON.stringify(evidence.at(-1)));
    assert(!snapshot.ownerRejected, `${direction}: CLI workspace owner rejected`);
    assert(!snapshot.resumeFailed, `${direction}: cold session resume failed`);
    assert(
      snapshot.rows > 0 &&
        snapshot.composerReady &&
        !snapshot.reconnecting &&
        !snapshot.sidebarNotice &&
        readySince !== undefined &&
        Date.now() - readySince >= 3000,
      `${direction}: history did not become readable`,
    );
  } finally {
    await browser.close();
  }
}

try {
  await openPeerHistory(macPort, windowsTask, "Mac-to-Windows");
  if (wslTask) {
    assert.notEqual(wslTask, windowsTask);
    await openPeerHistory(macPort, wslTask, "Mac-to-Windows-WSL");
  }
  await openPeerHistory(windowsPort, macTask, "Windows-to-Mac");
  console.log("PAIRED HISTORY OPEN PASSED");
} finally {
  if (process.env.PAIRED_HISTORY_EVIDENCE)
    await writeFile(process.env.PAIRED_HISTORY_EVIDENCE, JSON.stringify(evidence, null, 2));
}
