import {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import {
  TID_SETTINGS_BACK_BUTTON,
  TID_SETTINGS_DATA_BASE_DIR_BROWSE,
  TID_SETTINGS_DATA_BASE_DIR_INPUT,
  TID_SETTINGS_DATA_BASE_DIR_SAVE,
  TID_SETTINGS_DATA_BASE_DIR_STATUS,
  TID_SETTINGS_MEMORY_FILE,
  TID_SETTINGS_MEMORY_SWITCH,
  TID_SETTINGS_PAGE,
  TID_SETTINGS_SECTION_NAV,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  DEFAULT_WORKSPACE,
  getE2EAppDataPaths,
} from "#e2e/helpers/desktop-app";
import { reloadElectronSessionPreservingBrowserProfile } from "#e2e/helpers/e2e-electron-reload";
import { restartIntoWorkspacePreservingProfile } from "#e2e/helpers/model-provider-restart-runtime";
import { releaseControlledReplay, waitForControlledReplay } from "#e2e/helpers/controlled-replay";
import { openSubagentHostWindow } from "#e2e/helpers/subagent-host-window";
import {
  getV4PaneSnapshot,
  prepareV4ConversationE2E,
  selectV4TaskById,
  sendV4Prompt,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";
import {
  ensureProjectExpanded,
  startDraftFromProject,
  waitForTaskRowInProject,
} from "#e2e/helpers/project-sidebar";

const CASE_TIMEOUT_MS = 240_000;
const BEFORE_MARKER = "E2E_CDD01_BEFORE_MIGRATION";
const BEFORE_REPLY = "CDD01_BEFORE_MIGRATION_DONE";
const AFTER_MARKER = "E2E_CDD01_AFTER_MIGRATION";
const AFTER_REPLY = "CDD01_AFTER_MIGRATION_DONE";
const APP_CANARY_NAME = "e2e-cdd01-app-canary.txt";
const APP_CANARY_CONTENT = "CDD01_APP_DATA_CANARY\n";
const PROJECT_CANARY_CONTENT = "CDD01_PROJECT_DATA_CANARY\n";
const injectReceiptCleanupFault = process.env.ZCODE_E2E_CDD01_RECEIPT_CLEANUP_FAULT === "1";
const paths = getE2EAppDataPaths();
const customDataBaseDir = join(paths.homeDir, "cdd01-custom-data-root");
const customAppDataDir = join(customDataBaseDir, ".zcode", "v2");
const oldTasksIndex = join(paths.appDataDir, "tasks-index.sqlite");
const customTasksIndex = join(customAppDataDir, "tasks-index.sqlite");
const bootstrapSettingsFile = join(paths.appDataDir, "setting.json");
const cliDatabase = join(paths.homeDir, ".zcode", "cli", "db", "db.sqlite");
const customCliRoot = join(customDataBaseDir, ".zcode", "cli");
const projectCanary = join(paths.workspace, ".zcode", "e2e-cdd01-project-canary.txt");

describe("CDD06：迁移前校验目标任务库且不覆盖、不重复复制", () => {
  afterEach(async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await browser.electron.restoreAllMocks();
    if ((await readBootstrapDataBaseDir()) === null) {
      if (await $(`[data-testid="${TID_SETTINGS_BACK_BUTTON}"]`).isDisplayed()) {
        await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, { timeout: 15_000 });
      }
      return;
    }
    // 让后续用例回到默认源目录。只有旧 Main/Host 全部退出后才能还原指针。
    await reloadElectronSessionPreservingBrowserProfile(browser, {
      afterElectronProcessExit: async () => {
        const settings = JSON.parse(await readFile(bootstrapSettingsFile, "utf8"));
        delete settings.dataBaseDir;
        await writeFile(bootstrapSettingsFile, JSON.stringify(settings));
      },
    });
  });

  it("CDD03 RESTART：保存后其他窗口不能再次切换启动目录", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await prepareV4ConversationE2E({ skipProvider: true });
    const firstWindow = await browser.getWindowHandle();
    const secondWindow = await openSubagentHostWindow();
    const first = await createMigrationTarget("cdd03-first-");
    const second = await createMigrationTarget("cdd03-second-");
    try {
      await openGeneralSettings();
      await browser.switchToWindow(firstWindow);
      await openGeneralSettings();
      await chooseAndSaveDataBaseDir(first.targetRoot);
      expect(await waitForDataBaseDirResult()).toBe("saved");
      await browser.switchToWindow(secondWindow.handle);
      await chooseAndSaveDataBaseDir(second.targetRoot);
      expect(await waitForDataBaseDirResult()).toBe("error");
      expect(
        await $(`[data-testid="${TID_SETTINGS_DATA_BASE_DIR_STATUS}"]`).getText(),
      ).toMatch(/重启|restart/iu);
      expect(await readBootstrapDataBaseDir()).toBe(first.targetRoot);
      expect(await readdir(second.targetAppDataDir)).toEqual([]);
    } finally {
      await browser.switchToWindow(firstWindow);
      await browser.electron.execute((electron, id) => {
        electron.BrowserWindow.fromId(id)?.destroy();
      }, secondWindow.windowId);
    }
  });

  for (const kind of ["file", "directory", "dangling"] as const) {
    it(`CDD10：源数据含 ${kind} 链接时拒绝迁移，冷启动仍使用源`, async function () {
      this.timeout(CASE_TIMEOUT_MS);
      await prepareV4ConversationE2E({ skipProvider: true });
      const { targetRoot, targetAppDataDir } = await createMigrationTarget(`cdd10-${kind}-`);
      const scratch = await mkdtemp(join(paths.homeDir, "cdd10-link-target-"));
      const linkTarget = join(scratch, "linked-user-data");
      const linkPath = join(paths.appDataDir, `e2e-cdd10-${kind}-link`);
      if (kind === "file") await writeFile(linkTarget, "source-file");
      if (kind === "directory") await mkdir(linkTarget);
      try {
        await symlink(
          linkTarget,
          linkPath,
          kind === "file" ? "file" : process.platform === "win32" ? "junction" : "dir",
        );
      } catch (error) {
        // Windows 没有创建文件 symlink 的权限时，目录 junction 与悬空 junction 仍须实测。
        if (
          process.platform === "win32" &&
          kind === "file" &&
          ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
        ) {
          this.skip();
          return;
        }
        throw error;
      }

      try {
        expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
        await openGeneralSettings();
        await chooseAndSaveDataBaseDir(targetRoot);
        expect(await waitForDataBaseDirResult()).toBe("error");
        const status = await $(`[data-testid="${TID_SETTINGS_DATA_BASE_DIR_STATUS}"]`);
        expect(await status.getText()).toMatch(/symbolic link|符号链接/iu);
        expect(await readBootstrapDataBaseDir()).toBeNull();
        expect(await readdir(targetAppDataDir)).toEqual([]);

        await restartIntoWorkspacePreservingProfile(paths.workspace);
        await openGeneralSettings();
        expect(await readDataBaseDirInput()).toBe(paths.homeDir);
        expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
        expect(await readdir(targetAppDataDir)).toEqual([]);
      } finally {
        await unlink(linkPath);
      }
    });
  }

  it("CDD05：迁移期间复用退出确认，取消退出后仍能保存", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await prepareV4ConversationE2E({ skipProvider: true });
    const { targetRoot } = await createMigrationTarget("cdd05-quit-");
    await openGeneralSettings();
    const confirmation = await browser.electron.mock("dialog", "showMessageBoxSync");
    await confirmation.mockReturnValue(1);

    // 复用真实设置锁将 Host 停在写入前，Main 仍已接受迁移。无需用大文件猜复制耗时。
    const lockDir = `${bootstrapSettingsFile}.lock`;
    await mkdir(lockDir);
    try {
      await writeFile(
        join(lockDir, "owner-e2e-holder.json"),
        `${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: "e2e-holder" })}\n`,
      );
      await chooseAndSaveDataBaseDir(targetRoot);
      await browser.electron.execute((electron) => electron.app.quit());
      await expect(confirmation).toHaveBeenCalledTimes(1);
      await expect(confirmation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          defaultId: 1,
          cancelId: 1,
          detail: expect.stringMatching(
            /Data directory migration is in progress|正在迁移数据目录/u,
          ),
        }),
      );
      expect(await readBootstrapDataBaseDir()).toBeNull();
    } finally {
      await rm(lockDir, { recursive: true, force: true });
    }
    expect(await waitForDataBaseDirResult()).toBe("saved");
    expect(await readBootstrapDataBaseDir()).toBe(targetRoot);
  });

  it("CDD07：取消保留原件和路径；首次重选有效；确认后同一次保存继续", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await prepareV4ConversationE2E({ skipProvider: true });
    const { targetRoot, targetAppDataDir, targetDatabase } =
      await createMigrationTarget("cdd07-malformed-");
    const other = await createMigrationTarget("cdd07-reselect-");
    const sourceSize = (await stat(oldTasksIndex)).size;
    const malformed = Buffer.alloc(sourceSize, 0x58);
    const original = [
      ["", malformed],
      // 留下存在但无待恢复帧的 WAL；非空 WAL 可能让只读 SQLite 重建 SHM。
      ["-wal", Buffer.alloc(0)],
      ["-shm", Buffer.from("original shm")],
      // 首字节为零表示无热回滚日志；否则 SQLite 会拒绝只读打开，并未验证主库损坏。
      ["-journal", Buffer.from("\0original journal")],
    ] as const;
    for (const [suffix, bytes] of original) {
      await writeFile(`${targetDatabase}${suffix}`, bytes, { flag: "wx" });
    }
    const unrelated = join(targetAppDataDir, APP_CANARY_NAME);
    await writeFile(unrelated, "target-only");
    expect(() => readTaskUpdatedAt(targetDatabase, "cdd07-invalid")).toThrow(
      "file is not a database",
    );

    await openGeneralSettings();
    expect(await readDataBaseDirInput()).toBe(paths.homeDir);
    try {
      await mockDataBaseDirRecoveryDialog();
      await chooseAndSaveDataBaseDir(targetRoot);
      await waitForDataBaseDirRecoveryDialog();
      await finishDataBaseDirRecoveryDialog(false);
      expect(await waitForDataBaseDirResult()).toBe("error");
      expect(await readBootstrapDataBaseDir()).toBeNull();
      expect((await readdir(targetAppDataDir)).sort()).toEqual(
        [APP_CANARY_NAME, ...original.map(([suffix]) => `tasks-index.sqlite${suffix}`)].sort(),
      );
      for (const [suffix, bytes] of original) {
        expect(await readFile(`${targetDatabase}${suffix}`)).toEqual(bytes);
      }

      await chooseDataBaseDir(other.targetRoot);
      expect(await readDataBaseDirInput()).toBe(other.targetRoot);
      await mockDataBaseDirRecoveryDialog();
      await chooseAndSaveDataBaseDir(targetRoot);
      await waitForDataBaseDirRecoveryDialog();
      // 确认框不应占用数据库写锁；确认后复制的是最新已提交的源记录。
      const source = new DatabaseSync(oldTasksIndex);
      try {
        insertFixtureTask(source, "cdd07-written-during-dialog");
      } finally {
        source.close();
      }
      await finishDataBaseDirRecoveryDialog(true);
      expect(await waitForDataBaseDirResult()).toBe("saved");
      expect(await readBootstrapDataBaseDir()).toBe(targetRoot);
      expect(readTaskUpdatedAt(targetDatabase, "cdd07-written-during-dialog")).toBe(1);
      expect(await readFile(unrelated, "utf8")).toBe("target-only");
      const archivedMain = (await readdir(targetAppDataDir, { recursive: true })).filter(
        (path) => path !== "tasks-index.sqlite" && path.endsWith("tasks-index.sqlite"),
      );
      expect(archivedMain).toHaveLength(1);
      for (const [suffix, bytes] of original) {
        expect(await readFile(join(targetAppDataDir, `${archivedMain[0]}${suffix}`))).toEqual(
          bytes,
        );
        if (suffix) expect(await pathExists(`${targetDatabase}${suffix}`)).toBe(false);
      }
      expect(await listSqliteMainFiles(targetAppDataDir)).toEqual(
        await listSqliteMainFiles(paths.appDataDir),
      );
    } finally {
      await finishDataBaseDirRecoveryDialog(false);
    }
  });

  it("CDD07：等待原生确认期间目标已变化，拒绝续迁", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await prepareV4ConversationE2E({ skipProvider: true });
    const { targetRoot, targetAppDataDir, targetDatabase } =
      await createMigrationTarget("cdd07-stale-");
    const sourceSize = (await stat(oldTasksIndex)).size;
    const replacement = Buffer.alloc(sourceSize, 0x59);
    await writeFile(targetDatabase, Buffer.alloc(sourceSize, 0x58), { flag: "wx" });
    await openGeneralSettings();
    try {
      await mockDataBaseDirRecoveryDialog();
      await chooseAndSaveDataBaseDir(targetRoot);
      await waitForDataBaseDirRecoveryDialog();
      // 同一文件身份、同样大小，仅改变内容；不能复用旧确认移动新数据。
      await writeFile(targetDatabase, replacement);
      await finishDataBaseDirRecoveryDialog(true);
      expect(await waitForDataBaseDirResult()).toBe("error");
      expect(await readBootstrapDataBaseDir()).toBeNull();
      expect(await readFile(targetDatabase)).toEqual(replacement);
      expect(await readdir(targetAppDataDir)).toEqual(["tasks-index.sqlite"]);
    } finally {
      await finishDataBaseDirRecoveryDialog(false);
    }
  });

  it("CDD08：源库有独立写事务时仍能保存，保留有效目标库且不复制 sidecar 或整库副本", async function () {
    this.timeout(CASE_TIMEOUT_MS);
    await prepareV4ConversationE2E({ skipProvider: true });
    const { targetRoot, targetAppDataDir, targetDatabase } =
      await createMigrationTarget("cdd06-existing-");
    const sourceTaskId = "cdd06-source-only";
    const targetTaskId = "cdd06-target-only";
    const source = new DatabaseSync(oldTasksIndex);
    try {
      source.exec("PRAGMA busy_timeout = 5000; PRAGMA wal_autocheckpoint=0");
      await backup(source, targetDatabase);
      const target = new DatabaseSync(targetDatabase);
      try {
        // 目标本来没有 WAL；只读核验也不能被 SQLite 自动创建 sidecar 的行为干扰。
        target.exec("PRAGMA journal_mode=DELETE");
        insertFixtureTask(target, targetTaskId);
        expect(target.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
      } finally {
        target.close();
      }
      insertFixtureTask(source, sourceTaskId);
      // 保留源连接，保证源 WAL 在点击保存时存在；不能把其 sidecar 混入既有目标库。
      expect((await stat(`${oldTasksIndex}-wal`)).size).toBeGreaterThan(32);
      const targetBytes = await readFile(targetDatabase);
      const sourceSqliteFiles = await listSqliteMainFiles(paths.appDataDir);
      expect(sourceSqliteFiles).toContain("tasks-index.sqlite");

      await openGeneralSettings();
      expect(await readDataBaseDirInput()).toBe(paths.homeDir);
      // 健康目标不需要源快照；旧实现却在保存时尝试取得源写锁，导致 SQLITE_BUSY。
      source.exec("BEGIN IMMEDIATE");
      try {
        await chooseAndSaveDataBaseDir(targetRoot);
        expect(await waitForDataBaseDirResult()).toBe("saved");
        expect(await readBootstrapDataBaseDir()).toBe(targetRoot);
        expect(await readFile(targetDatabase)).toEqual(targetBytes);
      } finally {
        source.exec("ROLLBACK");
      }
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        expect(await pathExists(`${targetDatabase}${suffix}`)).toBe(false);
      }
      expect(await listSqliteMainFiles(paths.appDataDir)).toEqual(sourceSqliteFiles);
      expect(await listSqliteMainFiles(targetAppDataDir)).toEqual(sourceSqliteFiles);
      expect(readTaskUpdatedAt(oldTasksIndex, sourceTaskId)).toBe(1);
      expect(readTaskUpdatedAt(oldTasksIndex, targetTaskId)).toBeNull();
    } finally {
      source.close();
    }

    // 换根后冷启动先进入新根的默认会话，原项目从侧栏打开。
    await restartIntoWorkspacePreservingProfile(join(targetRoot, ".zcode", "workspace", "default"));
    await openGeneralSettings();
    expect(await readDataBaseDirInput()).toBe(targetRoot);
    expect(readTaskUpdatedAt(targetDatabase, targetTaskId)).toBe(1);
    expect(readTaskUpdatedAt(targetDatabase, sourceTaskId)).toBeNull();
  });
});

describe("CDD01：修改数据存储路径后原任务仍可继续", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    // 自定义数据根在隔离 HOME 内；afterSession 等进程退出后统一清理。Windows 上
    // 直接删当前数据根会撞上 Agent 正在使用的 plugin-workspace 目录句柄。
    await clearAppData();
    await rm(projectCanary, { force: true });
  });

  if (process.env.ZCODE_E2E_CDD06_PRECOMMIT === "1") {
    it("CDD06 PRECOMMIT：终止提交前的 Host，冷启动从原根恢复并续聊", async function () {
      this.timeout(CASE_TIMEOUT_MS);
      await prepareV4ConversationE2E({ resetDraftBeforeProvider: true });
      await sendV4Prompt(BEFORE_MARKER);
      await waitForV4TimelineContaining(BEFORE_REPLY, 60_000);
      const sessionId = await waitForCompletedSession();
      const { targetRoot } = await createMigrationTarget("cdd06-precommit-");
      const targetApp = join(targetRoot, ".zcode", "v2");
      const targetIndex = join(targetApp, "tasks-index.sqlite");
      const receipt = join(targetApp, ".data-directory-migration.jsonl");
      const gate = join(targetRoot, ".e2e-cdd06-precommit");
      const sourceSelection = await readBootstrapDataBaseDir();

      await openGeneralSettings();
      expect(await readDataBaseDirInput()).toBe(paths.homeDir);
      await chooseAndSaveDataBaseDir(targetRoot);
      await browser.waitUntil(() => pathExists(gate), {
        timeout: 30_000,
        timeoutMsg: "真实 Host 没有到达迁移提交前屏障",
      });
      const events = (await readFile(receipt, "utf8"))
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events[0]).toMatchObject({ event: "begin", id: expect.any(String) });
      expect(events.at(-1)).toMatchObject({ event: "complete", database: expect.any(String) });
      const targetUpdatedAt = readTaskUpdatedAt(targetIndex, sessionId);
      expect(targetUpdatedAt).not.toBeNull();
      expect(await readBootstrapDataBaseDir()).toBe(sourceSelection);

      const gatePid = Number(await readFile(gate, "utf8"));
      await browser.electron.execute((electron, expectedPid) => {
        const hosts = electron.app.getAppMetrics().filter((m) => m.name?.startsWith("zcode-host"));
        if (hosts.length !== 1 || hosts[0]?.pid !== expectedPid) {
          throw new Error("屏障 PID 必须是当前隔离实例的唯一窗口 Host");
        }
        process.kill(expectedPid, "SIGKILL");
      }, gatePid);
      await browser.waitUntil(
        () =>
          browser.electron.execute(
            (electron, pid) => !electron.app.getAppMetrics().some((metric) => metric.pid === pid),
            gatePid,
          ),
        { timeout: 30_000, timeoutMsg: "迁移 Host 尚未退出" },
      );
      await restartIntoWorkspacePreservingProfile(paths.workspace, {
        afterElectronProcessExit: async () => {
          expect(await readBootstrapDataBaseDir()).toBe(sourceSelection);
          expect(await pathExists(receipt)).toBe(true);
        },
      });
      await openGeneralSettings();
      expect(await readDataBaseDirInput()).toBe(paths.homeDir);
      expect(await readBootstrapDataBaseDir()).toBe(sourceSelection);
      await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
      await ensureProjectExpanded(DEFAULT_WORKSPACE);
      await selectV4TaskById(sessionId);
      await waitForV4TimelineContaining(BEFORE_MARKER, 60_000);
      await waitForV4TimelineContaining(BEFORE_REPLY, 60_000);
      const sourceUpdatedAt = readTaskUpdatedAt(oldTasksIndex, sessionId);
      expect(sourceUpdatedAt).not.toBeNull();
      await sendV4Prompt(AFTER_MARKER);
      await waitForV4TimelineContaining(AFTER_REPLY, 60_000);
      expect(await waitForCompletedSession()).toBe(sessionId);
      await waitForTaskIndexAdvance(oldTasksIndex, sessionId, sourceUpdatedAt!);
      expect(readTaskUpdatedAt(targetIndex, sessionId)).toBe(targetUpdatedAt);
    });
  }

  if (process.env.ZCODE_E2E_CDD03A_BUSY === "1") {
    it("CDD03：另一窗口任务运行中拒绝迁移，任务空闲后可重试", async function () {
      this.timeout(CASE_TIMEOUT_MS);
      expect(paths.homeDir).toBe(process.env.ZCODE_E2E_HOME_DIR);
      const migrationWindow = await browser.getWindowHandle();
      const taskWindow = await openSubagentHostWindow();
      try {
        await prepareV4ConversationE2E({ resetDraftBeforeProvider: true });
        await startDraftFromProject(DEFAULT_WORKSPACE);
        const busyMarker = "E2E_CDD03A_BUSY_RUNNING";
        const busyReply = "CDD03A_BUSY_STREAMING";
        await sendV4Prompt(busyMarker);
        // 受控流发出首段正文后停住；等到关卡登记才说明本轮确实处于 streaming。
        await waitForControlledReplay("cdd03a-busy-running");
        await waitForV4TimelineContaining(busyReply, 60_000);
        await waitForV4Pane(
          (snapshot) =>
            Boolean(snapshot.sessionId && snapshot.sessionId !== "draft") && snapshot.canStop,
          "CDD03a 迁移前任务没有进入 streaming",
          60_000,
        );
        const sessionId = (await getV4PaneSnapshot()).sessionId;
        if (!sessionId || sessionId === "draft") throw new Error("CDD03a 缺少迁移前 sessionId");
        await waitForTaskRowInProject(sessionId, DEFAULT_WORKSPACE);
        const originalProject = readTaskProjectId(oldTasksIndex, sessionId);
        expect(originalProject).toEqual(expect.any(String));

        const { targetRoot, targetDatabase } = await createMigrationTarget("cdd03a-busy-");
        await browser.switchToWindow(migrationWindow);
        await openGeneralSettings();
        expect(await readDataBaseDirInput()).toBe(paths.homeDir);
        await chooseAndSaveDataBaseDir(targetRoot);
        expect(await waitForDataBaseDirResult()).toBe("error");
        expect(await readBootstrapDataBaseDir()).toBeNull();
        expect(await readdir(join(targetRoot, ".zcode", "v2"))).toEqual([]);
        expect(await pathExists(targetDatabase)).toBe(false);
        expect(readTaskProjectId(oldTasksIndex, sessionId)).toBe(originalProject);
        await browser.switchToWindow(taskWindow.handle);
        await waitForV4Pane(
          (snapshot) => snapshot.sessionId === sessionId && snapshot.canStop,
          "CDD03 忙态拒绝后原任务必须继续运行",
          30_000,
        );
        // 修复依据：确认拒绝后先释放真实受控流；只有同一任务转回 idle，才允许重试迁移。
        await releaseControlledReplay("cdd03a-busy-running");
        await waitForV4TimelineContaining(busyMarker, 60_000);
        await waitForV4TimelineContaining(busyReply, 60_000);
        await waitForV4Pane(
          (snapshot) => snapshot.sessionId === sessionId && !snapshot.canStop,
          "CDD03 释放受控流后任务没有回到 idle",
          60_000,
        );
        await browser.switchToWindow(migrationWindow);
        await chooseAndSaveDataBaseDir(targetRoot);
        expect(await waitForDataBaseDirResult()).toBe("saved");
        expect(await readBootstrapDataBaseDir()).toBe(targetRoot);
        expect(readTaskProjectId(targetDatabase, sessionId)).toBe(originalProject);
      } finally {
        await browser.switchToWindow(migrationWindow);
        await browser.electron.execute((electron, id) => {
          electron.BrowserWindow.fromId(id)?.destroy();
        }, taskWindow.windowId);
      }
    });
  }

  if (process.env.ZCODE_E2E_CDD06_RESTORE === "1") {
    it("CDD06 RESTORE：从迁移前副本冷启动并续聊", async function () {
      this.timeout(CASE_TIMEOUT_MS);
      expect(paths.homeDir).toBe(process.env.ZCODE_E2E_HOME_DIR);
      await prepareV4ConversationE2E({ resetDraftBeforeProvider: true });
      await startDraftFromProject(DEFAULT_WORKSPACE);
      await sendV4Prompt(BEFORE_MARKER);
      await waitForV4TimelineContaining(BEFORE_REPLY, 60_000);
      const sessionId = await waitForCompletedSession();
      await waitForTaskRowInProject(sessionId, DEFAULT_WORKSPACE);
      const originalProject = readTaskProjectId(oldTasksIndex, sessionId);
      expect(originalProject).toEqual(expect.any(String));

      const copyRoot = await mkdtemp(join(paths.homeDir, "cdd06-restore-copy-"));
      const sourceRoot = join(paths.homeDir, ".zcode");
      const snapshotRoot = join(copyRoot, "before");
      const retainedRoot = join(copyRoot, "after");
      const snapshotSettings = join(snapshotRoot, relative(sourceRoot, bootstrapSettingsFile));
      let originalSettings = "";
      await restartIntoWorkspacePreservingProfile(paths.workspace, {
        afterElectronProcessExit: async () => {
          // Windows 的 SQLite 和 CLI 文件均在进程退出后复制，避免混入并发写入。
          originalSettings = await readFile(bootstrapSettingsFile, "utf8");
          await cp(sourceRoot, snapshotRoot, { recursive: true, errorOnExist: true, force: false });
          const snapshotIndex = join(snapshotRoot, relative(sourceRoot, oldTasksIndex));
          const db = new DatabaseSync(snapshotIndex, { readOnly: true });
          try {
            expect(db.prepare("PRAGMA integrity_check").get()).toMatchObject({
              integrity_check: "ok",
            });
          } finally {
            db.close();
          }
          expect(readTaskProjectId(snapshotIndex, sessionId)).toBe(originalProject);
        },
      });

      const { targetRoot, targetDatabase } = await createMigrationTarget("cdd06-restore-target-");
      await openGeneralSettings();
      expect(await readDataBaseDirInput()).toBe(paths.homeDir);
      await chooseAndSaveDataBaseDir(targetRoot);
      expect(await waitForDataBaseDirResult()).toBe("saved");
      expect(await readBootstrapDataBaseDir()).toBe(targetRoot);
      expect(readTaskProjectId(targetDatabase, sessionId)).toBe(originalProject);

      await restartIntoWorkspacePreservingProfile(paths.workspace, {
        afterElectronProcessExit: async () => {
          expect(await readBootstrapDataBaseDir()).toBe(targetRoot);
          expect(await readFile(snapshotSettings, "utf8")).toBe(originalSettings);
          await rename(sourceRoot, retainedRoot);
          try {
            await rename(snapshotRoot, sourceRoot);
          } catch (error) {
            await rename(retainedRoot, sourceRoot);
            throw error;
          }
          expect(await readFile(bootstrapSettingsFile, "utf8")).toBe(originalSettings);
        },
      });

      await openGeneralSettings();
      expect(await readDataBaseDirInput()).toBe(paths.homeDir);
      expect(await readBootstrapDataBaseDir()).not.toBe(targetRoot);
      await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON);
      expect(readTaskProjectId(oldTasksIndex, sessionId)).toBe(originalProject);
      await waitForTaskRowInProject(sessionId, DEFAULT_WORKSPACE);
      await selectV4TaskById(sessionId);
      await waitForV4TimelineContaining(BEFORE_MARKER, 60_000);
      await waitForV4TimelineContaining(BEFORE_REPLY, 60_000);
      const sourceUpdatedAt = readTaskUpdatedAt(oldTasksIndex, sessionId);
      const targetUpdatedAt = readTaskUpdatedAt(targetDatabase, sessionId);
      if (sourceUpdatedAt === null || targetUpdatedAt === null) {
        throw new Error("恢复前后任务索引必须包含原任务");
      }
      await sendV4Prompt(AFTER_MARKER);
      await waitForV4TimelineContaining(AFTER_REPLY, 60_000);
      expect(await waitForCompletedSession()).toBe(sessionId);
      await waitForTaskIndexAdvance(oldTasksIndex, sessionId, sourceUpdatedAt);
      expect(readTaskProjectId(oldTasksIndex, sessionId)).toBe(originalProject);
      expect(readTaskUpdatedAt(targetDatabase, sessionId)).toBe(targetUpdatedAt);
    });
  }

  const title = injectReceiptCleanupFault
    ? "CDD01 EACCES：提交后凭据清理失败，冷重启核验并清除凭据，原任务继续"
    : "idle + 空目标保存后立即冷重启，App 使用新根且 CLI/项目路径不变";
  it(title, async function () {
    this.timeout(CASE_TIMEOUT_MS);

    await prepareV4ConversationE2E({ resetDraftBeforeProvider: true });
    await sendV4Prompt(BEFORE_MARKER);
    await waitForV4TimelineContaining(BEFORE_REPLY, 60_000);
    const sessionId = await waitForCompletedSession();

    await rm(customDataBaseDir, { force: true, recursive: true });
    await mkdir(customDataBaseDir, { recursive: true });
    expect(await readdir(customDataBaseDir)).toEqual([]);
    await writeFile(join(paths.appDataDir, APP_CANARY_NAME), APP_CANARY_CONTENT, "utf8");
    const providerLock = join("runtime", "provider", "fixture", "zcode-builtin.json.lock");
    await mkdir(join(paths.appDataDir, providerLock), { recursive: true });
    await writeFile(join(paths.appDataDir, providerLock, "owner-fixture.json"), "fixture");
    await mkdir(dirname(projectCanary), { recursive: true });
    await writeFile(projectCanary, PROJECT_CANARY_CONTENT, "utf8");
    expect(await pathExists(cliDatabase)).toBe(true);

    await openGeneralSettings();
    expect(await readDataBaseDirInput()).toBe(paths.homeDir);
    await chooseAndSaveDataBaseDir(customDataBaseDir);
    expect(await waitForDataBaseDirResult()).toBe("saved");

    expect(await readBootstrapDataBaseDir()).toBe(customDataBaseDir);
    expect(await readFile(join(customAppDataDir, APP_CANARY_NAME), "utf8")).toBe(
      APP_CANARY_CONTENT,
    );
    expect(await pathExists(customTasksIndex)).toBe(true);
    const migrationReceipt = join(customAppDataDir, ".data-directory-migration.jsonl");
    if (injectReceiptCleanupFault) {
      const rawReceipt = await readFile(migrationReceipt, "utf8");
      const events = rawReceipt
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      const { dataDirectorySelectionId } = JSON.parse(
        await readFile(bootstrapSettingsFile, "utf8"),
      );
      expect(dataDirectorySelectionId).toEqual(expect.any(String));
      expect(events[0]).toMatchObject({ event: "begin", id: dataDirectorySelectionId });
      expect(events.at(-1)).toMatchObject({ event: "complete", database: expect.any(String) });
    } else {
      expect(await pathExists(migrationReceipt)).toBe(false);
    }
    expect(await pathExists(join(customAppDataDir, "setting.json"))).toBe(false);
    expect(await pathExists(join(customAppDataDir, providerLock))).toBe(false);
    expect(await pathExists(customCliRoot)).toBe(false);
    expect(await readFile(projectCanary, "utf8")).toBe(PROJECT_CANARY_CONTENT);

    // CDD01 的临时产品边界是保存后不再发起任何写操作并立即完整重启；
    // 这条测试约束不能冒充 busy guard 或 pending-restart write block 已实现。
    await restartIntoWorkspacePreservingProfile(
      join(customDataBaseDir, ".zcode", "workspace", "default"),
      {
        afterElectronProcessExit: async () => {
          expect(await pathExists(migrationReceipt)).toBe(injectReceiptCleanupFault);
        },
      },
    );
    await ensureProjectExpanded(DEFAULT_WORKSPACE);
    await selectV4TaskById(sessionId);
    await waitForV4TimelineContaining(BEFORE_MARKER, 60_000);
    await waitForV4TimelineContaining(BEFORE_REPLY, 60_000);
    await waitForV4Pane(
      (snapshot) => snapshot.sessionId === sessionId && !snapshot.canStop,
      "CDD01 冷重启后原任务没有恢复到 idle",
      60_000,
    );

    await openGeneralSettings();
    expect(await readDataBaseDirInput()).toBe(customDataBaseDir);
    expect(await readBootstrapDataBaseDir()).toBe(customDataBaseDir);
    expect(await pathExists(migrationReceipt)).toBe(false);
    await closeSettings(sessionId);

    const oldUpdatedAtBeforeFollowup = readTaskUpdatedAt(oldTasksIndex, sessionId);
    const customUpdatedAtBeforeFollowup = readTaskUpdatedAt(customTasksIndex, sessionId);
    expect(oldUpdatedAtBeforeFollowup).not.toBeNull();
    expect(customUpdatedAtBeforeFollowup).not.toBeNull();

    await sendV4Prompt(AFTER_MARKER);
    await waitForV4TimelineContaining(AFTER_REPLY, 60_000);
    await waitForV4Pane(
      (snapshot) => snapshot.sessionId === sessionId && !snapshot.canStop,
      "CDD01 新路径下的同任务 follow-up 没有完成",
      60_000,
    );
    await waitForTaskIndexAdvance(
      customTasksIndex,
      sessionId,
      customUpdatedAtBeforeFollowup as number,
    );

    expect(readTaskUpdatedAt(oldTasksIndex, sessionId)).toBe(oldUpdatedAtBeforeFollowup);
    expect(await pathExists(cliDatabase)).toBe(true);
    expect(await pathExists(customCliRoot)).toBe(false);
    expect(await readFile(projectCanary, "utf8")).toBe(PROJECT_CANARY_CONTENT);
    await verifyProjectMemoryAfterDataDirectoryChange();
  });
});

async function verifyProjectMemoryAfterDataDirectoryChange(): Promise<void> {
  const memoryDirectory = join("memories", "projects", "cdd01-memory-0000000000000000", "memory");
  const homeFile = "cdd01-home-memory.md";
  const appFile = "cdd01-app-memory.md";
  for (const [cliRoot, file] of [
    [join(paths.homeDir, ".zcode", "cli"), homeFile],
    [customCliRoot, appFile],
  ] as const) {
    const directory = join(cliRoot, memoryDirectory);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, file), `# ${file}\n`, "utf8");
  }

  await openGeneralSettings();
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "memory"), { timeout: 15_000 });
  const memorySwitch = $(`[data-testid="${TID_SETTINGS_MEMORY_SWITCH}"]`);
  await memorySwitch.waitForExist({ timeout: 15_000 });
  if ((await memorySwitch.getAttribute("aria-checked")) !== "true") {
    await clickTestIdByDom(TID_SETTINGS_MEMORY_SWITCH, { timeout: 15_000 });
  }

  const expectedFile = $(`[data-testid="${testId(TID_SETTINGS_MEMORY_FILE, homeFile)}"]`);
  const decoyFile = $(`[data-testid="${testId(TID_SETTINGS_MEMORY_FILE, appFile)}"]`);
  await browser.waitUntil(
    async () => (await expectedFile.isExisting()) || (await decoyFile.isExisting()),
    {
      timeout: 15_000,
      timeoutMsg: "CDD01 项目记忆页没有列出任一目录的测试文件",
    },
  );
  expect(await expectedFile.isExisting()).toBe(true);
  expect(await decoyFile.isExisting()).toBe(false);
}

async function waitForCompletedSession(): Promise<string> {
  const snapshot = await waitForV4Pane(
    (current) => Boolean(current.sessionId && current.sessionId !== "draft" && !current.canStop),
    "CDD01 迁移前任务没有完成",
    60_000,
  );
  if (!snapshot.sessionId || snapshot.sessionId === "draft") {
    throw new Error(`CDD01 缺少迁移前 sessionId: ${String(snapshot.sessionId)}`);
  }
  return snapshot.sessionId;
}

async function openGeneralSettings(): Promise<void> {
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
    timeout: 15_000,
    timeoutMsg: "CDD01 没有找到设置入口",
  });
  await browser.waitUntil(
    async () =>
      browser.execute(
        (settingsPageTestId) =>
          Boolean(document.querySelector(`[data-testid="${settingsPageTestId}"]`)),
        TID_SETTINGS_PAGE,
      ),
    { timeout: 15_000, timeoutMsg: "CDD01 设置页没有打开" },
  );
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "general"), {
    timeout: 15_000,
    timeoutMsg: "CDD01 设置页没有常规分区入口",
  });
  await browser.waitUntil(async () => (await readDataBaseDirInput()) !== null, {
    timeout: 15_000,
    timeoutMsg: "CDD01 常规设置没有数据存储路径控件",
  });
}

async function closeSettings(expectedSessionId: string): Promise<void> {
  await clickTestIdByDom(TID_SETTINGS_BACK_BUTTON, {
    timeout: 15_000,
    timeoutMsg: "CDD01 设置页返回按钮没有出现",
  });
  await waitForV4Pane(
    (snapshot) => snapshot.sessionId === expectedSessionId,
    `CDD01 返回工作区后没有恢复 Session ${expectedSessionId}`,
    30_000,
  );
}

function readDataBaseDirInput(): Promise<string | null> {
  return browser.execute((inputTestId) => {
    const input = document.querySelector<HTMLInputElement>(`[data-testid="${inputTestId}"]`);
    return input?.value ?? null;
  }, TID_SETTINGS_DATA_BASE_DIR_INPUT);
}

async function chooseAndSaveDataBaseDir(targetRoot: string): Promise<void> {
  await chooseDataBaseDir(targetRoot);
  await clickTestIdByDom(TID_SETTINGS_DATA_BASE_DIR_SAVE, {
    timeout: 15_000,
    timeoutMsg: "数据目录保存按钮不可点击",
  });
}

async function chooseDataBaseDir(targetRoot: string): Promise<void> {
  // 冷重启保留的 WDIO mock registry 会引用旧 Main；直接在当前 Main 安装一次性目录回放。
  await browser.electron.execute((electron, selectedPath) => {
    const original = electron.dialog.showOpenDialog;
    electron.dialog.showOpenDialog = async () => {
      electron.dialog.showOpenDialog = original;
      return { canceled: false, filePaths: [selectedPath] };
    };
  }, targetRoot);
  await clickTestIdByDom(TID_SETTINGS_DATA_BASE_DIR_BROWSE, {
    timeout: 15_000,
    timeoutMsg: "数据目录选择按钮不可点击",
  });
  await browser.waitUntil(async () => (await readDataBaseDirInput()) === targetRoot, {
    timeout: 15_000,
    timeoutMsg: "系统目录选择结果没有写入只读路径框",
  });
}

type DataBaseDirRecoveryDialogMock = {
  original: Electron.Dialog["showMessageBox"];
  options?: Electron.MessageBoxOptions;
  reply?: (response: Electron.MessageBoxReturnValue) => void;
};

async function mockDataBaseDirRecoveryDialog(): Promise<void> {
  await browser.electron.execute((electron) => {
    const state: DataBaseDirRecoveryDialogMock = { original: electron.dialog.showMessageBox };
    Object.assign(globalThis, { __cddRecoveryDialog: state });
    electron.dialog.showMessageBox = ((...args: unknown[]) => {
      state.options = args.at(-1) as Electron.MessageBoxOptions;
      return new Promise<Electron.MessageBoxReturnValue>((resolve) => {
        state.reply = resolve;
      });
    }) as typeof electron.dialog.showMessageBox;
  });
}

async function waitForDataBaseDirRecoveryDialog(): Promise<void> {
  let options: Electron.MessageBoxOptions | undefined;
  await browser.waitUntil(
    async () => {
      options = await browser.electron.execute(() => {
        const { __cddRecoveryDialog } = globalThis as typeof globalThis & {
          __cddRecoveryDialog?: DataBaseDirRecoveryDialogMock;
        };
        return __cddRecoveryDialog?.options;
      });
      return options !== undefined;
    },
    { timeout: 15_000, timeoutMsg: "未显示迁移坏库的原生确认框" },
  );
  expect(options).toMatchObject({ defaultId: 1, cancelId: 1, buttons: expect.any(Array) });
  expect(options?.buttons).toHaveLength(2);
  const lockDir = `${bootstrapSettingsFile}.lock`;
  if (await pathExists(lockDir)) {
    // 同一文件锁也用于普通设置写入。保留首次观测到的锁持有者，便于区分迁移锁与其他写入。
    let ownerPids: Array<number | null> = [];
    try {
      const ownerFiles = (await readdir(lockDir)).filter((name) => /^owner-(\d+)-/u.test(name));
      ownerPids = ownerFiles.map((name) => Number(/^owner-(\d+)-/u.exec(name)?.[1]) || null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    throw new Error(`CDD07 确认框等待期间观察到设置锁，ownerPids=${JSON.stringify(ownerPids)}`);
  }
}

async function finishDataBaseDirRecoveryDialog(confirmed: boolean): Promise<void> {
  await browser.electron.execute((electron, confirmed) => {
    const state = globalThis as typeof globalThis & {
      __cddRecoveryDialog?: DataBaseDirRecoveryDialogMock;
    };
    const mock = state.__cddRecoveryDialog;
    if (!mock) return;
    electron.dialog.showMessageBox = mock.original;
    delete state.__cddRecoveryDialog;
    mock.reply?.({ response: confirmed ? 0 : 1, checkboxChecked: false });
  }, confirmed);
}

async function waitForDataBaseDirResult(): Promise<string | null> {
  let result: string | null = null;
  await browser.waitUntil(
    async () => {
      result = await browser.execute((statusTestId) => {
        const status = document.querySelector<HTMLElement>(`[data-testid="${statusTestId}"]`);
        return status?.dataset.state ?? null;
      }, TID_SETTINGS_DATA_BASE_DIR_STATUS);
      return result === "saved" || result === "error";
    },
    {
      timeout: 60_000,
      timeoutMsg: "数据目录保存未进入成功或失败状态",
    },
  );
  return result;
}

async function createMigrationTarget(prefix: string) {
  // 按 E2E 冷重启约定放在隔离 HOME 内，交给 runner 在进程退出后清理。
  const targetRoot = await mkdtemp(join(paths.homeDir, prefix));
  const targetAppDataDir = join(targetRoot, ".zcode", "v2");
  await mkdir(targetAppDataDir, { recursive: true });
  return {
    targetRoot,
    targetAppDataDir,
    targetDatabase: join(targetAppDataDir, "tasks-index.sqlite"),
  };
}

function insertFixtureTask(db: DatabaseSync, taskId: string) {
  // 使用夹具专属 workspace key，避免向真实项目侧栏注入无法打开的 CLI 会话。
  db.prepare(
    "INSERT INTO tasks(workspace_key,workspace_path,task_id,title,created_at,updated_at) VALUES(?,?,?,?,1,1)",
  ).run(taskId, paths.workspace, taskId, taskId);
}

async function listSqliteMainFiles(root: string): Promise<string[]> {
  const matches: string[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    try {
      // 按文件头识别整库，而不是只看扩展名；sidecar 和迁移标记不是整库。
      const file = await open(path, "r");
      try {
        const header = Buffer.alloc(16);
        if (
          (await file.read(header)).bytesRead === 16 &&
          header.toString("ascii") === "SQLite format 3\0"
        ) {
          matches.push(relative(root, path));
        }
      } finally {
        await file.close();
      }
    } catch (error) {
      // 正常运行的 Host 仍可能在枚举后删除日志或临时文件。
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return matches.sort();
}

async function readBootstrapDataBaseDir(): Promise<string | null> {
  const settings = JSON.parse(await readFile(bootstrapSettingsFile, "utf8")) as {
    dataBaseDir?: unknown;
  };
  return typeof settings.dataBaseDir === "string" ? settings.dataBaseDir : null;
}

function readTaskProjectId(databasePath: string, sessionId: string): string | null {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const row = db.prepare("SELECT project_id FROM tasks WHERE task_id = ?").get(sessionId);
    return (row?.project_id as string | null | undefined) ?? null;
  } finally {
    db.close();
  }
}

function readTaskUpdatedAt(databasePath: string, sessionId: string): number | null {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    const row = database
      .prepare("SELECT updated_at FROM tasks WHERE task_id = ? LIMIT 1")
      .get(sessionId) as { updated_at: number } | undefined;
    return row?.updated_at ?? null;
  } finally {
    database.close();
  }
}

async function waitForTaskIndexAdvance(
  databasePath: string,
  sessionId: string,
  previousUpdatedAt: number,
): Promise<void> {
  let latest: number | null = null;
  await browser.waitUntil(
    async () => {
      latest = readTaskUpdatedAt(databasePath, sessionId);
      return latest !== null && latest > previousUpdatedAt;
    },
    {
      timeout: 30_000,
      timeoutMsg: `CDD01 新 App 根 task-index 没有推进: previous=${previousUpdatedAt}; latest=${String(latest)}`,
    },
  );
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
