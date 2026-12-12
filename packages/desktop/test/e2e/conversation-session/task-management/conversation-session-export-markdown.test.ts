import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Key } from "webdriverio";
import { TID_TASK_ITEM } from "@zcode/shared/test-ids";
import { clearAppData } from "#e2e/helpers/desktop-app";
import { getToastMessages } from "#e2e/helpers/conversation-session-toast";
import { ensureToolCrossProductFullAccessMode } from "#e2e/helpers/conversation-session-tool-cross-product";
import {
  getV4PaneSnapshot,
  getV4SessionTitle,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4Pane,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";

const CASE_TIMEOUT_MS = 180_000;
const SEED_MARKER = "E2E_EXPORT_MD_SEED";
const DONE_MARKER = "EXPORT_MD_DONE";
// 标题故意含文件系统敏感字符（: ?）与连续空白：导出文件名必须清洗它们。
const CUSTOM_TITLE = "Export: Markdown?  E2E";
const EXPORTED_TITLE_STEM = "Export Markdown E2E";
// 命令输出共 800 行编号行，首尾各有一个标记行。协议只把开头部分（display=bash_output）交给导出，
// 全量在 outputPath 指向的本机文件里；HEAD / TAIL 分别只在头部 / 全量里出现，用来区分两者。
const OUTPUT_HEAD_MARKER = "EXPORT_MD_OUTPUT_HEAD";
const OUTPUT_TAIL_MARKER = "EXPORT_MD_OUTPUT_TAIL";
// 不带 g 标志：带 g 的正则在 .test() 里会保留 lastIndex，交替调用时会漏匹配。
const OUTPUT_LINE_PATTERN = /^0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 \d{4}$/u;
const OUTPUT_LINE_COUNT = 800;
function countOutputLines(text: string): number {
  return text.split("\n").filter((line) => OUTPUT_LINE_PATTERN.test(line)).length;
}
const EXPORT_MENU_XPATH =
  '//*[@role="menuitem" and (normalize-space(.)="导出为 Markdown" or normalize-space(.)="Export as Markdown")]';
const TEMP_FILE_SUFFIX = ".zcode-export.partial";

describe("会话导出为 Markdown E2E", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("右键导出：落到下载目录、工具大输出取回原件全文、不弹对话框、无临时文件残留", async function () {
    this.timeout(CASE_TIMEOUT_MS);

    await prepareV4ConversationE2E();
    // 导出文档内的标签与 toast 文案跟随界面语言；固定为 zh-CN，下面的断言才是确定的。
    await setRendererLocale("zh-CN");
    // Bash 是 needsApproval 工具；切到 Full access 让它直接执行，产出超过 resultBudget 的真实输出。
    await ensureToolCrossProductFullAccessMode();
    await sendV4Prompt(`${SEED_MARKER}: run the large output command once, then reply with "${DONE_MARKER}".`);
    await waitForV4TimelineContaining(DONE_MARKER, 60_000);
    await waitForV4Pane(
      (snapshot) => Boolean(snapshot.sessionId && snapshot.sessionId !== "draft"),
      "导出 case 没有建立正式 session",
      45_000,
    );
    const taskId = (await getV4PaneSnapshot()).sessionId;
    if (!taskId || taskId === "draft") {
      throw new Error(`导出 case 缺少 taskId: ${String(taskId)}`);
    }

    // 重命名为含敏感字符的标题。注意输入框会预填当前标题，而当前标题取决于自动标题是否已经生成——
    // 共享的 renameV4Session 不清空预填内容，在这里会把新标题追加在自动标题后面（实测得到
    // "Export: Markdown? E2EExport: Markdown?  E2E"）。所以先全选删除再输入，不与自动标题赛跑。
    await renameSessionReplacingInput(taskId, CUSTOM_TITLE);
    await browser.waitUntil(async () => (await getV4SessionTitle()) === CUSTOM_TITLE, {
      timeout: 30_000,
      timeoutMsg: "会话标题没有更新为自定义值",
    });

    const downloadsDir = await readMainDownloadsDir();
    // 先证明隔离生效：E2E 的下载目录必须落在隔离 HOME 内，否则下面每一步都在写开发者真实目录。
    const isolatedHome = process.env.ZCODE_E2E_HOME_DIR;
    if (!isolatedHome) {
      throw new Error("导出 case 缺少 ZCODE_E2E_HOME_DIR，无法确认下载目录已隔离");
    }
    expect(isPathInside(downloadsDir, isolatedHome)).toBe(true);

    expect((await listDirectory(downloadsDir)).filter((name) => name.endsWith(".md"))).toEqual([]);

    await exportThroughTaskContextMenu(taskId);

    const exported = await waitForExportedFile(downloadsDir);
    // 文件名 = <清洗后的标题>-<会话 ID>.md：带会话 ID 避免重名；标题里的敏感字符与多余空白被清洗。
    expect(exported.name).toBe(`${EXPORTED_TITLE_STEM}-${taskId}.md`);

    const markdown = await readFile(exported.path, "utf8");
    // 头部：标题 + 元信息行（含会话 ID）。
    expect(markdown.startsWith(`# ${CUSTOM_TITLE}\n`)).toBe(true);
    expect(markdown).toContain(`会话 ID：${taskId}`);
    // 正文：用户消息、助手最终回复都在。
    expect(markdown).toContain(SEED_MARKER);
    expect(markdown).toContain(DONE_MARKER);
    // 工具调用：标题与入参 / 输出小标题都在。
    expect(markdown).toContain("工具调用: Bash");
    expect(markdown).toContain("**入参**");
    expect(markdown).toContain("**输出**");

    // Bash 大输出在协议里是 display=bash_output：有界头部 + 真实截断事实 + 全量文件路径
    // （shared/bash-output-display.ts：原始文件不进协议）。导出必须如实反映这件事。
    const toolStart = markdown.indexOf("工具调用: Bash");
    const outputLabelIndex = markdown.indexOf("**输出**", toolStart);
    const assistantStart = markdown.indexOf("### 助手", toolStart);
    expect(toolStart).toBeGreaterThanOrEqual(0);
    expect(outputLabelIndex).toBeGreaterThan(toolStart);
    expect(assistantStart).toBeGreaterThan(outputLabelIndex);
    // 说明段 = 工具行开头到「输出」小标题之前（含入参）；正文段 = 「输出」小标题之后到助手回复之前。
    const beforeOutput = markdown.slice(toolStart, outputLabelIndex);
    const outputBody = markdown.slice(outputLabelIndex, assistantStart);

    // 正文取用户可见的 display.output（开头部分），而不是给模型看的 <persisted-output> 包装。
    expect(outputBody).toContain(OUTPUT_HEAD_MARKER);
    const headLineCount = countOutputLines(outputBody);
    expect(headLineCount).toBeGreaterThan(0);
    expect(headLineCount).toBeLessThan(OUTPUT_LINE_COUNT);
    expect(outputBody).not.toContain("<persisted-output>");
    expect(outputBody).not.toContain("zcode-export-streamed-artifact");
    // 头部不是全部：尾部标记在全量文件的第 802 行，不会出现在开头部分里。
    // （只看正文段——入参的命令文本里也含这两个标记的字面量。）
    expect(outputBody).not.toContain(OUTPUT_TAIL_MARKER);

    // 既然不是全部，就必须在输出之前如实说明，并带上全量文件路径。
    const noticeIndex = beforeOutput.indexOf("命令输出过长，以下只是开头部分");
    expect(noticeIndex).toBeGreaterThanOrEqual(0);
    const notice = beforeOutput.slice(noticeIndex);
    expect(notice).toContain(`/${taskId}/`);
    expect(notice).toContain("-stdout.log");

    // 全量文件确实存在且完整：说明里指的路径不是空头支票（800 行一行不少）。
    const fullPath = readFullPathFromNotice(notice);
    const fullOutput = await readFile(fullPath, "utf8");
    expect(countOutputLines(fullOutput)).toBe(OUTPUT_LINE_COUNT);
    expect(fullOutput).toContain(OUTPUT_TAIL_MARKER);

    // 成功 toast 出现；全程不弹保存对话框（对话框会让导出卡在等待，文件不会落地）。
    await waitForToastContainingPrefix("已导出「");

    // 同一会话重复导出覆盖同一个文件，目录里仍然只有一份。
    // 导出是点击后异步进行的：必须等第二次真的写完（文件被重写）再断言目录状态，
    // 否则会在它还在写临时文件时误判为「残留」。
    const mtimeBefore = (await stat(exported.path)).mtimeMs;
    await exportThroughTaskContextMenu(taskId);
    // commit 的顺序是「关句柄与移除事务 → rename 临时文件覆盖最终文件」，rename 是最后一步。
    // 所以最终文件的 mtime 一变，事务必然已经结束、临时文件必然已经不在：不需要再等。
    await browser.waitUntil(
      async () => (await stat(exported.path)).mtimeMs !== mtimeBefore,
      { timeout: 30_000, timeoutMsg: "第二次导出没有重写导出文件" },
    );
    const filesAfter = await listDirectory(downloadsDir);
    expect(filesAfter.filter((name) => name.endsWith(".md"))).toEqual([exported.name]);
    // 没有遗留半份临时文件。
    expect(filesAfter.filter((name) => name.endsWith(TEMP_FILE_SUFFIX))).toEqual([]);
    expect(countOutputLines(await readFile(exported.path, "utf8"))).toBe(headLineCount);
  });
});

/** 从主进程读 Electron 实际使用的下载目录——断言的是真实值，不是配置推算。 */
async function readMainDownloadsDir(): Promise<string> {
  const downloadsDir = (await browser.electron.execute((electron) =>
    electron.app.getPath("downloads"),
  )) as string;
  expect(typeof downloadsDir).toBe("string");
  return downloadsDir;
}

function isPathInside(candidate: string, parent: string): boolean {
  const normalizedParent = parent.endsWith("/") ? parent : `${parent}/`;
  return candidate.startsWith(normalizedParent);
}

async function listDirectory(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort();
  } catch (error) {
    // 目录尚未创建 = 空目录；导出时主进程会 mkdir。
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function waitForExportedFile(downloadsDir: string): Promise<{ name: string; path: string }> {
  let found: { name: string; path: string } | null = null;
  await browser.waitUntil(
    async () => {
      const names = (await listDirectory(downloadsDir)).filter((name) => name.endsWith(".md"));
      if (names.length > 1) {
        throw new Error(`下载目录出现多份导出文件: ${JSON.stringify(names)}`);
      }
      const name = names[0];
      if (!name) return false;
      const path = join(downloadsDir, name);
      // commit 是「写完临时文件 → rename」；最终路径非空即 rename 已发生，内容完整。
      if ((await stat(path)).size === 0) return false;
      found = { name, path };
      return true;
    },
    { timeout: 30_000, timeoutMsg: `下载目录没有出现导出文件: ${downloadsDir}` },
  );
  if (!found) throw new Error("导出文件在等待后消失");
  return found;
}

/** 与 renameV4Session 同一手法：对任务行做真实右键，再点菜单项（走真实 contextmenu 路径）。 */
async function exportThroughTaskContextMenu(taskId: string): Promise<void> {
  const row = $(`[data-testid="${TID_TASK_ITEM}-${taskId}"]`);
  await row.waitForDisplayed({ timeout: 15_000 });
  await row.click({ button: "right" });
  const exportItem = $(EXPORT_MENU_XPATH);
  await exportItem.waitForEnabled({ timeout: 15_000 });
  await exportItem.click();
}

/** 经 renderer test action 切换界面语言，并等到语言真正生效（与轨迹查看器用例同一手法）。 */
async function setRendererLocale(locale: "zh-CN"): Promise<void> {
  const changed = await browser.execute((nextLocale) => {
    const actions = (
      window as typeof window & { __testActions?: Record<string, unknown> }
    ).__testActions;
    const setLocale = actions?.setLocale;
    if (typeof setLocale !== "function") return false;
    (setLocale as (value: string) => void)(nextLocale);
    return true;
  }, locale);
  if (!changed) {
    throw new Error(`导出 case 缺少 renderer locale test action: ${locale}`);
  }
  await browser.waitUntil(
    () =>
      browser.execute((expectedLocale) => {
        const actions = (
          window as typeof window & { __testActions?: Record<string, unknown> }
        ).__testActions;
        const getLocale = actions?.getLocale;
        return typeof getLocale === "function" && getLocale() === expectedLocale;
      }, locale),
    { timeout: 15_000, timeoutMsg: `界面语言没有切换到 ${locale}` },
  );
}

/**
 * 与 renameV4Session 同一入口（侧栏右键 → 重命名任务），但先清空输入框里的预填标题。
 * 用「全选 + 删除」而不是依赖 setValue("") 的清空实现；填完后核对输入框内容再回车。
 */
async function renameSessionReplacingInput(taskId: string, title: string): Promise<void> {
  const row = $(`[data-testid="${TID_TASK_ITEM}-${taskId}"]`);
  await row.waitForDisplayed({ timeout: 15_000 });
  await row.click({ button: "right" });
  const renameItem = $(
    '//*[@role="menuitem" and (normalize-space(.)="重命名任务" or normalize-space(.)="Rename task")]',
  );
  await renameItem.waitForDisplayed({ timeout: 15_000 });
  await renameItem.click();
  const input = $('[role="dialog"] input');
  await input.waitForDisplayed({ timeout: 15_000 });
  // 与 provider-model-metadata-dialog.ts / mention-selection-cases.ts 同一写法：全选用 Key 枚举，
  // 组合键后面跟一个 NULL 键（\uE000）释放修饰键，否则修饰键会保持按下。
  const modifier = process.platform === "darwin" ? Key.Command : Key.Control;
  await browser.keys([modifier, "a", "\uE000"]);
  await browser.keys("Backspace");
  await input.setValue(title);
  const typed = await input.getValue();
  if (typed !== title) {
    throw new Error(`重命名输入框内容不符: ${JSON.stringify(typed)} ≠ ${JSON.stringify(title)}`);
  }
  await browser.keys("Enter");
  await input.waitForExist({ reverse: true, timeout: 15_000 });
}

/** 截断说明是「…完整输出保存在本机：{path}」；冒号后到行尾就是全量文件路径。 */
function readFullPathFromNotice(notice: string): string {
  const marker = "完整输出保存在本机：";
  const index = notice.indexOf(marker);
  if (index < 0) throw new Error(`截断说明里找不到路径标记: ${JSON.stringify(notice)}`);
  const path = notice.slice(index + marker.length).split("\n")[0]?.trim();
  if (!path) throw new Error(`截断说明里的路径为空: ${JSON.stringify(notice)}`);
  return path;
}

/** 成功 toast 的文案含会话标题，按前缀匹配；超时信息带上当前 toast 便于定位。 */
async function waitForToastContainingPrefix(prefix: string): Promise<void> {
  let latest: string[] = [];
  await browser.waitUntil(
    async () => {
      latest = await getToastMessages();
      return latest.some((message) => message.includes(prefix));
    },
    {
      timeout: 15_000,
      timeoutMsg: `没有等到导出成功 toast; latest=${JSON.stringify(latest)}`,
    },
  );
}
