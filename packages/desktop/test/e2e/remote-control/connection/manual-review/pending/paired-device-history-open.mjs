// 双端已有会话与项目新草稿的只读回归；任务 id、设备名与期望内容均由参数传入，不把真实会话数据写入仓库。
// 兼容原用法：node <本文件> <Mac-CDP端口> <Windows-CDP端口> <Windows任务id> <Mac任务id> [Windows下WSL任务id]
// 扩展参数与验收范围见 docs/paired-devices/history-open-acceptance.md。
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const normalizeText = (value) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
const normalizePathForCompare = (value, caseInsensitive) => {
  const normalized = String(value ?? "")
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "");
  return caseInsensitive ? normalized.toLowerCase() : normalized;
};
// 与 shared/remote-workspace-identity 的 serverId 归一规则一致；脚本不 import 构建产物。
const pairedHostId = (deviceId) => {
  const normalized = String(deviceId)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `remote:server:paired-device-${normalized}`;
};

function parseArgs(argv) {
  const valueFlags = new Set([
    "mac-target",
    "windows-target",
    "content",
    "mac-content",
    "wsl-content",
    "windows-content",
    "rounds",
    "pause-ms",
    "mobile-port",
    "mobile-project",
  ]);
  const booleanFlags = new Set(["expect-generation-change"]);
  const flags = {};
  const positional = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (booleanFlags.has(name)) {
      flags[name] = true;
      continue;
    }
    assert(valueFlags.has(name), `Unknown option ${arg}`);
    assert(index + 1 < argv.length, `Missing value for ${arg}`);
    flags[name] = argv[++index];
  }
  const [macPort, windowsPort, windowsTask, macTask, wslTask] = positional;
  assert(macPort && windowsPort && windowsTask && macTask, "Provide both ports and task ids");
  assert(
    positional.length <= 5,
    `Unexpected positional arguments: ${positional.slice(5).join(" ")}`,
  );
  assert(
    Number.isInteger(Number(macPort)) && Number.isInteger(Number(windowsPort)),
    "CDP ports must be integers",
  );
  const rounds = flags.rounds === undefined ? 2 : Number(flags.rounds);
  const pauseMs = flags["pause-ms"] === undefined ? 0 : Number(flags["pause-ms"]);
  assert(Number.isInteger(rounds) && rounds >= 1, "--rounds must be a positive integer");
  assert(Number.isInteger(pauseMs) && pauseMs >= 0, "--pause-ms must be a non-negative integer");
  if (flags["mobile-port"] !== undefined)
    assert(Number.isInteger(Number(flags["mobile-port"])), "--mobile-port must be an integer");
  return {
    macPort,
    windowsPort,
    windowsTask,
    macTask,
    wslTask,
    macTarget: flags["mac-target"],
    windowsTarget: flags["windows-target"],
    content: flags.content,
    macContent: flags["mac-content"],
    wslContent: flags["wsl-content"],
    windowsContent: flags["windows-content"],
    rounds,
    pauseMs,
    expectGenerationChange: Boolean(flags["expect-generation-change"]),
    mobilePort: flags["mobile-port"],
    mobileProject: flags["mobile-project"],
  };
}

const options = parseArgs(process.argv.slice(2));
const evidence = [];

function pushEvidence(entry) {
  evidence.push(entry);
  console.log(JSON.stringify(entry));
}

async function connectBrowser(port) {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const page = browser
    .contexts()
    .flatMap((context) => context.pages())
    .find((item) => item.url().includes("/out/renderer/"));
  assert(page, "Main renderer unavailable");
  return { browser, page };
}

async function resolveTargetDevice(page, selector) {
  const { devices, self } = await page.evaluate(async () => ({
    devices: await window.zcode.listPairedDevices(),
    self: await window.zcode.getPairedDeviceSelf?.().catch(() => null),
  }));
  // 与设备切换器一致：仅主机角色、排除指向本机的自指条目。
  const hostDevices = devices.filter(
    (device) => device.clientRole !== "controller" && device.deviceId !== self?.deviceId,
  );
  assert(hostDevices.length > 0, "No paired host device available");
  let device;
  if (selector) {
    const wanted = selector.trim();
    const exact = hostDevices.filter(
      (item) =>
        item.deviceId === wanted || normalizeText(item.displayName) === normalizeText(wanted),
    );
    const matches =
      exact.length > 0
        ? exact
        : hostDevices.filter((item) =>
            normalizeText(item.displayName).includes(normalizeText(wanted)),
          );
    assert.equal(
      matches.length,
      1,
      `Target device selector "${selector}" matched ${matches.length} device(s); pass exact displayName or deviceId`,
    );
    device = matches[0];
  } else {
    device = hostDevices[0];
  }
  return {
    device,
    hostDevices,
    index: hostDevices.indexOf(device),
    count: hostDevices.length,
  };
}

async function ensureProjectView(page) {
  if ((await page.locator("section[data-project-id]").count()) > 0) return;
  const viewMenu = page.getByTestId("sidebar-view-menu");
  if ((await viewMenu.count()) > 0) {
    await viewMenu.click();
    const projectsItem = page.getByTestId("sidebar-view-projects");
    if ((await projectsItem.count()) > 0) await projectsItem.click();
  }
  await page
    .waitForFunction(
      () => document.querySelectorAll("section[data-project-id]").length > 0,
      undefined,
      {
        timeout: 15_000,
      },
    )
    .catch(() => {});
}

async function selectTargetDevice(page, target) {
  const { device, hostDevices, index } = target;
  await page.getByTestId("paired-devices-open").click();
  await page.waitForFunction(
    (count) =>
      document.querySelectorAll('[data-testid="paired-device-switcher-item"]').length >= count,
    hostDevices.length,
    { timeout: 30_000 },
  );
  const item = page.getByTestId("paired-device-switcher-item").nth(index);
  assert(
    normalizeText(await item.innerText()).includes(normalizeText(device.displayName)),
    `Switcher item ${index} does not match target device "${device.displayName}"`,
  );
  await item.click();
  await page.waitForFunction(
    (deviceId) =>
      document
        .querySelector('[data-testid="paired-devices-open"]')
        ?.getAttribute("data-selected-device-id") === deviceId,
    device.deviceId,
    { timeout: 30_000 },
  );
  await page.waitForFunction(
    () => {
      const toggle = document.querySelector('[data-testid="virtual-project-toggle-all"]');
      return (
        toggle &&
        !toggle.disabled &&
        !document.querySelector('[data-testid="paired-device-connection-notice"]')
      );
    },
    undefined,
    { timeout: 60_000 },
  );
}

async function expandAllProjects(page) {
  const toggle = page.getByTestId("virtual-project-toggle-all");
  await toggle.waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForFunction(
    () => {
      const node = document.querySelector('[data-testid="virtual-project-toggle-all"]');
      return node && !node.disabled;
    },
    undefined,
    { timeout: 60_000 },
  );
  const label = (await toggle.getAttribute("aria-label")) ?? "";
  if (/收起|折叠|collapse/i.test(label)) {
    await toggle.click();
    await page
      .waitForFunction(
        () => {
          const node = document.querySelector('[data-testid="virtual-project-toggle-all"]');
          return node && !/收起|折叠|collapse/i.test(node.getAttribute("aria-label") ?? "");
        },
        undefined,
        { timeout: 5_000 },
      )
      .catch(() => {});
  }
  await toggle.click();
}

async function locateTaskRow(page, taskId) {
  await ensureProjectView(page);
  const task = page.getByTestId(`task-item-${taskId}`);
  if (!(await task.isVisible().catch(() => false))) await expandAllProjects(page);
  await task.waitFor({ state: "visible", timeout: 60_000 });
  return task;
}

async function readTaskProject(task, targetInfo, spec) {
  const project = await task.evaluate((element) => {
    const section = element.closest("section[data-project-id]");
    if (!section) return null;
    return {
      id: section.getAttribute("data-project-id"),
      hostId: section.getAttribute("data-project-host"),
      workspaceIdentity: section.getAttribute("data-project-workspace-identity"),
      name: section.getAttribute("data-project-name"),
      taskKey: element.getAttribute("data-task-item-key"),
    };
  });
  assert(
    project,
    `Task ${spec.taskId} is not inside a project group; switch sidebar to project view before running`,
  );
  assert(
    project.hostId && project.hostId !== "local",
    `Task ${spec.taskId} is not on a remote host`,
  );
  let workspaceIdentity = project.workspaceIdentity;
  if (!workspaceIdentity && project.taskKey?.endsWith(`:${spec.taskId}`)) {
    workspaceIdentity = project.taskKey.slice(0, -(spec.taskId.length + 1));
  }
  assert(
    workspaceIdentity?.startsWith(`${project.hostId}:`),
    `Project workspace identity unavailable for task ${spec.taskId}`,
  );
  const targetHostId = pairedHostId(targetInfo.device.deviceId);
  if (spec.projectedWsl) {
    // 配对设备投影出的 WSL 项目保留 Ubuntu Source 的独立 host；只要求不是本机身份。
    assert(
      project.hostId.startsWith("remote:server:"),
      `Projected WSL host looks local: ${project.hostId}`,
    );
  } else {
    assert.equal(
      project.hostId,
      targetHostId,
      `Task ${spec.taskId} belongs to host ${project.hostId}, expected target ${targetHostId}`,
    );
  }
  assert(
    !project.taskKey || project.taskKey === `${workspaceIdentity}:${spec.taskId}`,
    `Task row identity does not match project workspace identity for ${spec.taskId}`,
  );
  const projectPath = workspaceIdentity.slice(project.hostId.length + 1);
  assert(
    projectPath.startsWith("/"),
    `Project identity path is not absolute: ${workspaceIdentity}`,
  );
  return { ...project, workspaceIdentity, projectPath, targetHostId };
}

async function readUiState(page, sessionId) {
  return page.evaluate((wantedSessionId) => {
    const panes = [...document.querySelectorAll("[data-session-pane-root]")];
    const pane =
      panes.find(
        (item) =>
          item.getAttribute("data-session-id") === wantedSessionId &&
          item.getClientRects().length > 0,
      ) ?? panes.find((item) => item.getAttribute("data-session-id") === wantedSessionId);
    const rows = pane ? [...pane.querySelectorAll('[data-testid^="v4-row-"]')] : [];
    const rowTexts = rows
      .map((row) => (row.textContent ?? "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const workspaceTrigger = document.querySelector('[data-testid="workspace-path"]');
    const paneText = pane?.textContent ?? "";
    return {
      paneReady: Boolean(pane && pane.getClientRects().length > 0),
      sessionId: pane?.getAttribute("data-session-id") ?? null,
      lifecycle: pane?.getAttribute("data-session-lifecycle") ?? null,
      generationRaw: pane?.getAttribute("data-session-generation") ?? null,
      projectionSeqRaw: pane?.getAttribute("data-projection-seq") ?? null,
      rows: rows.length,
      rowTextCount: rowTexts.length,
      timelineText: rowTexts.join("\n").slice(0, 200_000),
      headerPath: workspaceTrigger?.getAttribute("data-workspace-abs-path") ?? null,
      deviceName: (
        workspaceTrigger?.querySelector("[data-workspace-device-name]")?.textContent ?? ""
      ).trim(),
      composerReady: Boolean(
        pane?.querySelector('[data-testid="v4-composer-input"]:not(:disabled)'),
      ),
      initializationVisible: Boolean(
        pane?.querySelector('[data-testid="v4-session-initialization"]'),
      ),
      ownerRejected: paneText.includes("Request workspace is not owned by this CLI"),
      resumeFailed: /fault\.subscribe\.|project\.session-lineage-invalid/.test(paneText),
      reconnecting: document.body.innerText.includes("连接恢复后可以继续操作"),
      sidebarNotice:
        document
          .querySelector('[data-testid="paired-device-connection-notice"]')
          ?.getAttribute("data-connection-status") ?? null,
    };
  }, sessionId);
}

function generationOf(snapshot) {
  if (snapshot.generationRaw === null || snapshot.generationRaw === "") return null;
  const value = Number(snapshot.generationRaw);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function pathMatches(snapshot, project, targetInfo) {
  if (!snapshot.headerPath) return false;
  const caseInsensitive = targetInfo.device.platform === "win32";
  return (
    normalizePathForCompare(snapshot.headerPath, caseInsensitive) ===
    normalizePathForCompare(project.projectPath, caseInsensitive)
  );
}

function deviceMatches(snapshot, targetInfo, spec) {
  if (!snapshot.deviceName) return false;
  if (spec.projectedWsl) return true;
  return normalizeText(snapshot.deviceName) === normalizeText(targetInfo.device.displayName);
}

function assertHeaderTarget(snapshot, project, targetInfo, spec, label) {
  assert(snapshot.headerPath, `${label}: workspace path header unavailable`);
  assert(
    pathMatches(snapshot, project, targetInfo),
    `${label}: header path ${snapshot.headerPath} does not match target project path ${project.projectPath}`,
  );
  if (spec.projectedWsl) {
    assert(snapshot.deviceName, `${label}: workspace device name unavailable`);
  } else {
    assert.equal(
      normalizeText(snapshot.deviceName),
      normalizeText(targetInfo.device.displayName),
      `${label}: workspace device "${snapshot.deviceName}" != target "${targetInfo.device.displayName}"`,
    );
  }
}

function assertHistoryLifecycle(snapshot, label) {
  assert(
    snapshot.lifecycle && !["faulted", "stopping"].includes(snapshot.lifecycle),
    `${label}: session lifecycle is ${snapshot.lifecycle ?? "missing"}`,
  );
  assert(generationOf(snapshot) !== null, `${label}: session generation unavailable`);
}

function contentMatches(snapshot, expectedContent) {
  if (snapshot.rows <= 0 || snapshot.rowTextCount <= 0) return false;
  if (!expectedContent) return true;
  return snapshot.timelineText.includes(expectedContent);
}

async function openHistoryTask(page, taskId) {
  const task = await locateTaskRow(page, taskId);
  await task.click({ timeout: 60_000 });
  return task;
}

async function waitForHistory(page, spec, project, targetInfo, generationState, cycle) {
  const limitMs = 60_000;
  const started = Date.now();
  let snapshot;
  let readySince;
  while (Date.now() - started < limitMs) {
    snapshot = await readUiState(page, spec.taskId);
    if (snapshot.ownerRejected || snapshot.resumeFailed) break;
    const generation = generationOf(snapshot);
    const lifecycleOk =
      Boolean(snapshot.lifecycle) && !["faulted", "stopping"].includes(snapshot.lifecycle);
    const targetOk =
      snapshot.paneReady &&
      pathMatches(snapshot, project, targetInfo) &&
      deviceMatches(snapshot, targetInfo, spec);
    const contentOk = contentMatches(snapshot, spec.content);
    const ready =
      targetOk &&
      contentOk &&
      lifecycleOk &&
      generation !== null &&
      snapshot.composerReady &&
      !snapshot.reconnecting &&
      !snapshot.sidebarNotice;
    if (ready) {
      readySince ??= Date.now();
      if (Date.now() - readySince >= 3_000) break;
    } else readySince = undefined;
    await sleep(250);
  }
  const label = `${spec.direction}#${cycle}`;
  assert(!snapshot?.ownerRejected, `${label}: CLI workspace owner rejected`);
  assert(!snapshot?.resumeFailed, `${label}: cold session resume failed`);
  assert(snapshot?.paneReady, `${label}: session pane not found for task ${spec.taskId}`);
  assert(
    snapshot?.rows > 0 && snapshot?.rowTextCount > 0,
    `${label}: history has no readable content`,
  );
  if (spec.content)
    assert(
      snapshot.timelineText.includes(spec.content),
      `${label}: history content does not include expected marker`,
    );
  assert(snapshot?.composerReady, `${label}: composer did not become ready`);
  assert(!snapshot?.reconnecting, `${label}: renderer entered reconnecting state`);
  assert.equal(snapshot?.sidebarNotice ?? null, null, `${label}: sidebar kept a connection notice`);
  assertHeaderTarget(snapshot, project, targetInfo, spec, label);
  assertHistoryLifecycle(snapshot, label);
  const generation = generationOf(snapshot);
  const previous = generationState.byTask.get(spec.taskId);
  if (previous !== undefined)
    assert(
      generation >= previous,
      `${label}: session generation regressed from ${previous} to ${generation}`,
    );
  const generationChanged = previous !== undefined && generation > previous;
  if (generationChanged) generationState.changed = true;
  generationState.byTask.set(spec.taskId, generation);
  pushEvidence({
    direction: spec.direction,
    kind: "history",
    cycle,
    deviceIndex: targetInfo.index,
    deviceCount: targetInfo.count,
    rows: snapshot.rows,
    lifecycle: snapshot.lifecycle,
    generation,
    generationChanged,
    projectionSeq: snapshot.projectionSeqRaw ? Number(snapshot.projectionSeqRaw) : null,
    composerReady: true,
    targetMatched: true,
    contentMatched: true,
  });
}

async function openProjectDraft(page, spec, project, targetInfo, cycle) {
  const projectSection = page
    .locator("section[data-project-id]")
    .filter({ has: page.getByTestId(`task-item-${spec.taskId}`) });
  assert.equal(
    await projectSection.count(),
    1,
    `${spec.direction}#${cycle}: project section not unique`,
  );
  const createTask = projectSection.getByTestId("virtual-project-create-task");
  assert.equal(
    await createTask.count(),
    1,
    `${spec.direction}#${cycle}: project create-task button missing`,
  );
  await projectSection
    .getByTestId("virtual-project-row")
    .hover()
    .catch(() => {});
  await createTask.click({ timeout: 30_000 });
  const limitMs = 60_000;
  const started = Date.now();
  let snapshot;
  let readySince;
  while (Date.now() - started < limitMs) {
    snapshot = await readUiState(page, "draft");
    if (snapshot.ownerRejected || snapshot.resumeFailed) break;
    const ready =
      snapshot.paneReady &&
      snapshot.sessionId === "draft" &&
      snapshot.composerReady &&
      pathMatches(snapshot, project, targetInfo) &&
      deviceMatches(snapshot, targetInfo, spec) &&
      !snapshot.reconnecting &&
      !snapshot.sidebarNotice;
    if (ready) {
      readySince ??= Date.now();
      if (Date.now() - readySince >= 1_000) break;
    } else readySince = undefined;
    await sleep(200);
  }
  const label = `${spec.direction}#${cycle}:draft`;
  assert(!snapshot?.ownerRejected, `${label}: CLI workspace owner rejected`);
  assert(!snapshot?.resumeFailed, `${label}: draft resume failed`);
  assert(snapshot?.paneReady && snapshot.sessionId === "draft", `${label}: draft pane not active`);
  assert(snapshot?.composerReady, `${label}: draft composer not ready`);
  assert(!snapshot?.reconnecting, `${label}: renderer entered reconnecting state`);
  assert.equal(snapshot?.sidebarNotice ?? null, null, `${label}: sidebar kept a connection notice`);
  assertHeaderTarget(snapshot, project, targetInfo, spec, label);
  pushEvidence({
    direction: spec.direction,
    kind: "draft",
    cycle,
    deviceIndex: targetInfo.index,
    deviceCount: targetInfo.count,
    targetMatched: true,
    composerReady: true,
  });
}

async function runHistoryFlow(spec) {
  const { browser, page } = await connectBrowser(spec.port);
  try {
    await ensureProjectView(page);
    const targetInfo = await resolveTargetDevice(page, spec.targetSelector);
    await selectTargetDevice(page, targetInfo);
    const initialTask = await locateTaskRow(page, spec.taskId);
    const project = await readTaskProject(initialTask, targetInfo, spec);
    const generationState = { byTask: new Map(), changed: false };
    for (let cycle = 1; cycle <= options.rounds; cycle++) {
      await openHistoryTask(page, spec.taskId);
      await waitForHistory(page, spec, project, targetInfo, generationState, cycle);
      await openProjectDraft(page, spec, project, targetInfo, cycle);
      if (options.pauseMs > 0) await sleep(options.pauseMs);
    }
    // 最后一轮草稿之后再打开历史，确认可以反复往返而不停留在草稿或旧内容。
    await openHistoryTask(page, spec.taskId);
    await waitForHistory(page, spec, project, targetInfo, generationState, options.rounds + 1);
    if (options.expectGenerationChange)
      assert(
        generationState.changed,
        `${spec.direction}: session generation never changed; trigger a real reconnect/rebind during --pause-ms`,
      );
    return { deviceIndex: targetInfo.index, deviceCount: targetInfo.count };
  } finally {
    await browser.close();
  }
}

async function checkMobileHome() {
  if (!options.mobilePort) return;
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${options.mobilePort}`);
  try {
    const page = browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((item) => !item.url().startsWith("devtools://") && item.url() !== "about:blank");
    assert(page, "Mobile renderer page unavailable");
    await page.locator('[data-mobile-page="home"]').waitFor({ state: "visible", timeout: 60_000 });
    const snapshot = await page.evaluate(() => {
      const home = document.querySelector('[data-mobile-page="home"]');
      return {
        homeVisible: Boolean(home && home.getClientRects().length > 0),
        reconnecting: Boolean(document.querySelector("[data-web-remote-control-reconnect-notice]")),
        projects: [...document.querySelectorAll('[data-mobile-page="home"] [data-project-name]')]
          .map((element) =>
            (element.getAttribute("data-project-name") ?? "").replace(/\s+/g, " ").trim(),
          )
          .filter(Boolean),
      };
    });
    assert(snapshot.homeVisible, "Mobile home page is not visible");
    assert(!snapshot.reconnecting, "Mobile home page shows reconnect notice");
    if (options.mobileProject)
      assert(
        snapshot.projects.some(
          (name) =>
            name === normalizeText(options.mobileProject) ||
            name.includes(normalizeText(options.mobileProject)),
        ),
        `Mobile home page does not contain project "${options.mobileProject}"`,
      );
    pushEvidence({
      direction: "Mobile-Home",
      kind: "mobile-home",
      projectCount: snapshot.projects.length,
      projectMatched: options.mobileProject ? true : null,
    });
  } finally {
    await browser.close();
  }
}

const specs = [
  {
    direction: "Mac-to-Windows",
    port: options.macPort,
    targetSelector: options.macTarget,
    taskId: options.windowsTask,
    content: options.macContent ?? options.content,
  },
  ...(options.wslTask
    ? [
        {
          direction: "Mac-to-Windows-WSL",
          port: options.macPort,
          targetSelector: options.macTarget,
          taskId: options.wslTask,
          content: options.wslContent ?? options.content,
          projectedWsl: true,
        },
      ]
    : []),
  {
    direction: "Windows-to-Mac",
    port: options.windowsPort,
    targetSelector: options.windowsTarget,
    taskId: options.macTask,
    content: options.windowsContent ?? options.content,
  },
];

try {
  if (options.wslTask)
    assert.notEqual(
      options.wslTask,
      options.windowsTask,
      "WSL task id must differ from Windows task id",
    );
  for (const spec of specs) await runHistoryFlow(spec);
  await checkMobileHome();
  console.log("PAIRED HISTORY OPEN PASSED");
} finally {
  if (process.env.PAIRED_HISTORY_EVIDENCE)
    await writeFile(process.env.PAIRED_HISTORY_EVIDENCE, JSON.stringify(evidence, null, 2));
}
