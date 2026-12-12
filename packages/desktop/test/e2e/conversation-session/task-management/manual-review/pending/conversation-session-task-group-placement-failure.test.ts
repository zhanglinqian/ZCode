import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ServiceChannels } from "@zcode/shared";
import { pinE2ELocale } from "#e2e/helpers/desktop-app";
import { isIsolatedE2EHomeDir } from "#e2e/helpers/e2e-runtime-paths";
import { callHandoffHost, installHandoffRpcProbe, restoreHandoffProbes } from "#e2e/helpers/remote-project-handoff-probe";
import {
  getV4PaneSnapshot,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
} from "#e2e/helpers/v4-conversation";

it("GRP06/CR-02：分组写入失败后可重试原任务或关闭提示", async function () {
  this.timeout(180_000);
  const home = process.env.ZCODE_E2E_HOME_DIR;
  if (!isIsolatedE2EHomeDir(home)) throw new Error("分组故障夹具需要隔离的 E2E HOME");
  await prepareV4ConversationE2E();
  await pinE2ELocale("en-US");
  await installHandoffRpcProbe();
  let db: DatabaseSync | undefined;
  try {
    await $('[data-testid="sidebar-view-menu"]').click();
    await $('[data-testid="sidebar-view-grouped"]').click();
    await $('[data-testid="sidebar-view-grouped"]').waitForExist({ reverse: true });
    const title = "E2E_PLACEMENT_FAILURE";
    const { id: groupId } = await callHandoffHost<{ id: string }>(ServiceChannels.TaskGroups, "save", [{ title }]);
    const start = $(`[data-task-group-title="${title}"] [data-testid="task-group-new-task"]`);
    const retry = $('//button[normalize-space(.)="Retry group placement"]');
    const close = $('//button[normalize-space(.)="Retry group placement"]/ancestor::div[button[@aria-label="Close"]][1]/button[@aria-label="Close"]');
    const readTasks = async () =>
      (await callHandoffHost<{ tasks: Array<{ taskId: string }> }>(ServiceChannels.Project, "readTree")).tasks;
    const readMembers = async (taskId: string) =>
      (await callHandoffHost<{ members: Array<{ taskId: string; groupId: string }> }>(ServiceChannels.TaskGroups, "read")).members.filter((member) => member.taskId === taskId);

    db = new DatabaseSync(join(home, ".zcode/v2/tasks-index.sqlite"));
    db.exec("PRAGMA busy_timeout = 5000");
    const quotedGroupId = db.prepare("SELECT quote(?) AS value").get(groupId)?.value;
    if (typeof quotedGroupId !== "string") throw new Error("缺少分组身份");
    const startWithFault = async (marker: string) => {
      const before = new Set((await readTasks()).map(({ taskId }) => taskId));
      // 仅拦目标组的成员写入：任务创建、模型回复及 Host RPC 仍走真实链路。
      db!.exec(`CREATE TRIGGER e2e_reject_group_placement BEFORE INSERT ON task_group_members
        WHEN NEW.group_id = ${quotedGroupId} BEGIN SELECT RAISE(ABORT, 'e2e group placement failure'); END`);
      await start.waitForClickable();
      await start.click();
      await sendV4Prompt(`${marker} 请回复 E2E_PLACEMENT_READY。`);
      await retry.waitForClickable();
      await close.waitForClickable();
      await waitForV4AssistantMessageContaining("E2E_PLACEMENT_READY");
      const taskId = (await getV4PaneSnapshot()).sessionId;
      if (!taskId || taskId === "draft") throw new Error("没有可阅读的已创建会话");
      const newTasks = async () => (await readTasks()).filter((task) => !before.has(task.taskId)).map((task) => task.taskId);
      expect(await newTasks()).toEqual([taskId]);
      expect(await readMembers(taskId)).toHaveLength(0);
      return { taskId, newTasks };
    };

    const first = await startWithFault("E2E_PLACEMENT_RETRY");
    db.exec("DROP TRIGGER e2e_reject_group_placement");
    await retry.click();
    await browser.waitUntil(async () => (await readMembers(first.taskId)).length === 1);
    expect((await readMembers(first.taskId))[0]?.groupId).toBe(groupId);
    expect(await first.newTasks()).toEqual([first.taskId]);
    await retry.waitForExist({ reverse: true });

    const second = await startWithFault("E2E_PLACEMENT_DISMISS");
    db.exec("DROP TRIGGER e2e_reject_group_placement");
    await close.click();
    await retry.waitForExist({ reverse: true });
    expect(await second.newTasks()).toEqual([second.taskId]);
    expect(await readMembers(second.taskId)).toHaveLength(0);
    expect((await getV4PaneSnapshot()).sessionId).toBe(second.taskId);
  } finally {
    try {
      db?.exec("DROP TRIGGER IF EXISTS e2e_reject_group_placement");
    } finally {
      db?.close();
      await restoreHandoffProbes();
    }
  }
});
