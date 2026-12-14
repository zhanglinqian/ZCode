import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deflateSync } from "node:zlib";
import { Key } from "webdriverio";
import { TID_TASK_ITEM } from "@zcode/shared/test-ids";
import { clearAppData } from "#e2e/helpers/desktop-app";
import { getToastMessages } from "#e2e/helpers/conversation-session-toast";
import { ensureToolCrossProductFullAccessMode } from "#e2e/helpers/conversation-session-tool-cross-product";
import {
  clickV4Send,
  getV4PaneSnapshot,
  getV4SessionTitle,
  pasteV4ComposerImageAttachment,
  prepareV4ConversationE2E,
  sendV4Prompt,
  setV4ComposerText,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  waitForV4Pane,
  waitForV4RowAttachments,
  waitForV4TimelineContaining,
} from "#e2e/helpers/v4-conversation";

const CASE_TIMEOUT_MS = 180_000;
const SEED_MARKER = "E2E_EXPORT_MD_SEED";
const DONE_MARKER = "EXPORT_MD_DONE";
/** 「输出文件被清理」用例的独立标记：让它的首轮请求匹配自己的夹具，不与首个用例抢同一个。 */
const GONE_MARKER = "E2E_EXPORT_MD_GONE";
// 长正文 + 大图场景：正文先攒出 128 KiB 以上的缓冲余量，再让一张超过单片上限的图片 data URL 落在它后面。
const LONG_TEXT_MARKER = "E2E_EXPORT_MD_LONG_TEXT";
const IMAGE_MARKER = "E2E_EXPORT_MD_IMAGE";
// 两轮各有自己的回复标记：第二轮发送时时间线里已经有第一轮的回复，共用标记会让等待立即通过。
const LONG_TEXT_REPLY = "EXPORT_MD_LONG_TEXT_DONE";
const IMAGE_REPLY = "EXPORT_MD_IMAGE_DONE";
// 长正文夹具：首标记 + 45000 个伪随机汉字 + 尾标记 = 135000 字节，落在原缺陷的失败区间（缓冲余量 128–384 KiB）内。
// 期望值不在用例里重新生成，而是运行时从 case 夹具读出同一条响应——单一数据源，两边不可能漂移。
const CASE_NAME = "conversation-session-export-markdown";
const LONG_TEXT_FIXTURE_ID = "export-markdown-long-text";
const LONG_TEXT_HEAD = "EXPORT_MD_LONG_HEAD";
// 后台命令场景：行上没有 bash_output display；命令结束后 text 被换成完成摘要，导出靠「Background command "」识别它。
const BACKGROUND_MARKER = "E2E_EXPORT_MD_BACKGROUND";
const BACKGROUND_REPLY = "EXPORT_MD_BACKGROUND_DONE";
const BACKGROUND_HEAD = "EXPORT_MD_BG_HEAD";
const BACKGROUND_TAIL = "EXPORT_MD_BG_TAIL";
const BACKGROUND_LINE_COUNT = 40;
// 普通命令的输出里引用了启动回执：输出只有三行、远低于落输出文件的门槛，但中间那行含「Output is being written to:」。
// 期望值不在用例里另写一份：断言用的三行必须与夹具里那条命令的真实输出一致。
const FOREGROUND_QUOTED_MARKER = "E2E_EXPORT_MD_FOREGROUND_QUOTED";
const FOREGROUND_QUOTED_REPLY = "EXPORT_MD_FG_QUOTED_DONE";
const FOREGROUND_QUOTED_HEAD = "EXPORT_MD_FG_HEAD";
const FOREGROUND_QUOTED_TAIL = "EXPORT_MD_FG_TAIL";
// 图片被清理场景：独立标记与回复，理由同上（等待不能被别的轮次抢先满足）。
const IMAGE_GONE_MARKER = "E2E_EXPORT_MD_LOST_PICTURE";
const IMAGE_GONE_REPLY = "EXPORT_MD_IMAGE_GONE_DONE";
const IMAGE_NOT_EMBEDDED = "图片未能内嵌（";
const LONG_TEXT_TAIL = "EXPORT_MD_LONG_TAIL";
// 标题故意含文件系统敏感字符（: ?）与连续空白：导出文件名必须清洗它们。
const CUSTOM_TITLE = "Export: Markdown?  E2E";
const EXPORTED_TITLE_STEM = "Export Markdown E2E";
// 命令输出共 800 行编号行，首尾各有一个标记行。协议只把开头部分（display=bash_output）交给客户端，
// 完整内容在输出文件里；导出经只读查询把完整内容取回来。HEAD / TAIL 用来区分「开头部分」与「全文」。
const OUTPUT_HEAD_MARKER = "EXPORT_MD_OUTPUT_HEAD";
const OUTPUT_TAIL_MARKER = "EXPORT_MD_OUTPUT_TAIL";
// 输出文件已被系统清理时，导出回退为开头部分，并在截断说明里写明这件事（文案片段）。
const BASH_OUTPUT_FILE_GONE = "完整输出文件已不在本机";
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

    // Bash 大输出：完整内容在输出文件里，协议只带开头部分（display=bash_output）。
    // 导出必须取回完整内容——路径由 CLI 侧从会话库读出（serialization.artifactPath），
    // 校验后分块读文件，所以这里断言的是 800 行一行不少、首尾标记都在。
    // 回归原因：改造前导出的是开头 384 行 + 「命令输出过长，以下只是开头部分」。
    const toolStart = markdown.indexOf("工具调用: Bash");
    const outputLabelIndex = markdown.indexOf("**输出**", toolStart);
    const assistantStart = markdown.indexOf("### 助手", toolStart);
    expect(toolStart).toBeGreaterThanOrEqual(0);
    expect(outputLabelIndex).toBeGreaterThan(toolStart);
    expect(assistantStart).toBeGreaterThan(outputLabelIndex);
    // 说明段 = 工具行开头到「输出」小标题之前（含入参）；正文段 = 「输出」小标题之后到助手回复之前。
    const beforeOutput = markdown.slice(toolStart, outputLabelIndex);
    const outputBody = markdown.slice(outputLabelIndex, assistantStart);

    // 完整输出：800 行一行不少，首尾标记都在。
    expect(countOutputLines(outputBody)).toBe(OUTPUT_LINE_COUNT);
    expect(outputBody).toContain(OUTPUT_HEAD_MARKER);
    expect(outputBody).toContain(OUTPUT_TAIL_MARKER);
    // 取的是原始输出文件，不是给模型看的 <persisted-output> 包装。
    expect(outputBody).not.toContain("<persisted-output>");
    expect(outputBody).not.toContain("zcode-export-streamed-artifact");
    // 既然取到了全文，就不能再说「只是开头部分」。
    expect(beforeOutput).not.toContain("命令输出过长");
    // 导出结果必须与磁盘上的完整文件逐字一致：证明取回的是原件而不是别的东西。
    // outputBody 里除了正文还有结构件（「输出」小标题、开/闭代码块的围栏行），比较前先剥掉。
    const fullPath = await readBashOutputFilePath(taskId, "toolu_e2e_export_markdown_bash");
    const fullOutput = await readFile(fullPath, "utf8");
    expect(countOutputLines(fullOutput)).toBe(OUTPUT_LINE_COUNT);
    // 两边都去掉首尾空白再比：流式代码块闭合前会补一个换行（与既有的工具原件流式路径同一形态），
    // 所以导出正文比原文件多一个末尾空行；这里要证明的是内容逐字一致，不是末尾换行符的个数。
    const fencedBody = normalizeLineEndings(extractFencedBody(outputBody));
    const want = normalizeLineEndings(fullOutput.trimEnd());
    expect(fencedBody.trimEnd()).toBe(want);

    // 成功 toast 出现；全程不弹保存对话框（对话框会让导出卡在等待，文件不会落地）。
    await waitForToastContainingPrefix("已导出「");

    // toast 的「在文件管理器中显示」：打开系统文件管理器并定位到导出的文件，不能用默认应用打开文件。
    // 只拦截 Electron 的 shell 接口，菜单、preload、IPC 与主进程都走真实链路。
    // 回归原因：原实现把它接到 openInFileManager，而那个方法对文件路径的语义是「默认程序打开」。
    // 主断言是 showItemInFolder 的调用次数与参数——原实现在 mac 上走子进程 `open <文件>`，
    // 根本不经过 shell.openPath，所以只看 openPath 零次守不住；openPath 只守 Win/Linux 分支。
    const reveal = await browser.electron.mock("shell", "showItemInFolder");
    await reveal.mockReturnValue(undefined);
    const openPath = await browser.electron.mock("shell", "openPath");
    await openPath.mockResolvedValue("");
    try {
      const showAction = $(
        '//*[@id="zcode-toast-host"]//button[normalize-space(.)="在文件管理器中显示"]',
      );
      await showAction.waitForDisplayed({ timeout: 15_000 });
      await showAction.click();
      await browser.waitUntil(
        async () => {
          await reveal.update();
          return reveal.mock.calls.length >= 1;
        },
        { timeout: 15_000, timeoutMsg: "点击「在文件管理器中显示」后没有调用 shell.showItemInFolder" },
      );
      expect(reveal.mock.calls).toHaveLength(1);
      // 参数是导出文件的完整路径，不是下载目录。
      expect(String(reveal.mock.calls[0]?.[0])).toBe(exported.path);
      await openPath.update();
      expect(openPath.mock.calls).toHaveLength(0);
    } finally {
      await reveal.mockRestore();
      await openPath.mockRestore();
    }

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
    expect(countOutputLines(await readFile(exported.path, "utf8"))).toBe(OUTPUT_LINE_COUNT);
  });

  it("输出文件被系统清理后再导出：回退为开头部分并如实标注，导出不失败", async function () {
    this.timeout(CASE_TIMEOUT_MS);

    await prepareV4ConversationE2E();
    await setRendererLocale("zh-CN");
    await ensureToolCrossProductFullAccessMode();
    // 首轮用本用例自己的夹具 export-markdown-seed-gone（按 GONE 标记匹配）：export-markdown-seed 带
    // maxMatches: 1，已被上一个用例消费，同一个 prompt 再发一次会 Missing Fixture → 500 → turn.failed
    // （全量跑稳定复现、单独跑不复现，就是因为它）。final 夹具没有次数上限，按请求体里的 SEED 标记 +
    // 工具调用 ID 匹配，所以 prompt 里两个标记都要带。
    await sendV4Prompt(
      `${SEED_MARKER} ${GONE_MARKER}: run the large output command once, then reply with "${DONE_MARKER}".`,
    );
    // 只等 assistant 行：prompt 里也带着回复标记的字面量。
    await waitForV4AssistantMessageContaining(DONE_MARKER, 60_000);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.state === "idle" &&
        snapshot.queueCount === 0 &&
        Boolean(snapshot.sessionId && snapshot.sessionId !== "draft"),
      "文件清理 case 没有回到 idle 并绑定正式 session",
      45_000,
    );
    const taskId = (await getV4PaneSnapshot()).sessionId;
    if (!taskId || taskId === "draft") {
      throw new Error(`文件清理 case 缺少 taskId: ${String(taskId)}`);
    }

    // 模拟系统清理临时目录：把这次工具调用的输出文件删掉。路径从隔离会话库读（只读打开）。
    const outputPath = await readBashOutputFilePath(taskId, "toolu_e2e_export_markdown_bash");
    await rm(outputPath, { force: true });

    const downloadsDir = await readMainDownloadsDir();
    const isolatedHome = process.env.ZCODE_E2E_HOME_DIR;
    if (!isolatedHome) {
      throw new Error("文件清理 case 缺少 ZCODE_E2E_HOME_DIR，无法确认下载目录已隔离");
    }
    expect(isPathInside(downloadsDir, isolatedHome)).toBe(true);
    // 同一 spec 里前一个用例导出的文件还在下载目录里：这里只认本会话的那一个。
    expect(await listOwnExportFiles(downloadsDir, taskId)).toEqual([]);

    await exportThroughTaskContextMenu(taskId);
    // 读不到文件不是失败：导出照常落盘，只是内容回退。
    const exportedPath = await waitForOwnedExportFile(downloadsDir, taskId);
    const markdown = await readFile(exportedPath, "utf8");
    await waitForToastContainingPrefix("已导出「");
    // 读不到输出文件不是失败：不能出现「导出失败：…」的 toast。
    // getToastMessages 返回字符串数组，要用「任一条以该前缀开头」来判，不能用 toContain（那是整串相等）。
    const toastMessages = await getToastMessages();
    expect(toastMessages.some((message) => message.startsWith("导出失败"))).toBe(false);

    const toolStart = markdown.indexOf("工具调用: Bash");
    const outputLabelIndex = markdown.indexOf("**输出**", toolStart);
    const assistantStart = markdown.indexOf("### 助手", toolStart);
    expect(toolStart).toBeGreaterThanOrEqual(0);
    expect(outputLabelIndex).toBeGreaterThan(toolStart);
    expect(assistantStart).toBeGreaterThan(outputLabelIndex);
    const beforeOutput = markdown.slice(toolStart, outputLabelIndex);
    const outputBody = markdown.slice(outputLabelIndex, assistantStart);

    // 回退为开头部分：行数大于 0 且不足 800，尾部标记不在（它只在完整文件里）。
    const lineCount = countOutputLines(outputBody);
    expect(lineCount).toBeGreaterThan(0);
    expect(lineCount).toBeLessThan(OUTPUT_LINE_COUNT);
    expect(outputBody).toContain(OUTPUT_HEAD_MARKER);
    expect(outputBody).not.toContain(OUTPUT_TAIL_MARKER);
    // 既然只是开头，就必须在输出之前如实说明——既说明只是开头，也说明完整文件已不在本机。
    expect(beforeOutput).toContain("命令输出过长，以下只是开头部分");
    expect(beforeOutput).toContain(BASH_OUTPUT_FILE_GONE);
    // 回退后重渲染的这一行仍是独立的一行：标题必须独占一行，且与上一段之间空一行。
    // 回归原因：取不到全文时整行重渲染，重渲染的片段被一律标成「上一片的延续」，拼接时前面不换行，
    // 标题就粘在了上一段助手正文的末尾（真实会话里是「…选一个稳定的锚点。### 工具调用: Bash」），
    // Markdown 渲染时它不成其为标题；上一段若以代码围栏结尾，关闭围栏还会和标题同行、让代码块不闭合。
    expect(markdown).toContain("\n\n### 工具调用: Bash\n");
    expect(markdown).not.toMatch(/[^\n]### 工具调用: Bash/u);
  });

  it("长正文后的超大图片：分块不超单片上限，图片内嵌且与原件逐字一致", async function () {
    this.timeout(CASE_TIMEOUT_MS);

    await prepareV4ConversationE2E();
    await setRendererLocale("zh-CN");

    // 第一轮：一段 135000 字节的中文长正文，让落盘缓冲在图片之前攒到 128 KiB 以上。
    await sendV4Prompt(
      `${LONG_TEXT_MARKER}: reply with the long text, then end with "${LONG_TEXT_REPLY}".`,
    );
    // 只等 assistant 行：用户 prompt 里也带着回复标记的字面量，按整条时间线等会在用户消息上屏时就满足。
    // 标记在长正文**之后**，所以它出现即长正文已全部输出。
    await waitForV4AssistantMessageContaining(LONG_TEXT_REPLY, 60_000);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.state === "idle" &&
        snapshot.queueCount === 0 &&
        Boolean(snapshot.sessionId && snapshot.sessionId !== "draft"),
      "长正文轮次没有回到 idle 并绑定正式 session",
      45_000,
    );
    const taskId = (await getV4PaneSnapshot()).sessionId;
    if (!taskId || taskId === "draft") {
      throw new Error(`长正文大图 case 缺少 taskId: ${String(taskId)}`);
    }

    // 第二轮：粘贴一张 base64 后约 830 KB 的 PNG。图片必须整体内嵌，编排层把它作为**一个**片段让出；
    // 落盘层要把这个片段切开，且切出的第一片加上缓冲里已有的正文不能超过主进程的 512 KiB 单片上限。
    // 回归原因：切片上限原先按本片起点算、没扣缓冲已有字节，缓冲余量 > 128 KiB 时合并块超限，
    // 整次导出失败（export_chunk_failed: chunk_too_large）。
    const png = buildLargePng();
    const imageFileName = `export-large-${Date.now()}.png`;
    await setV4ComposerText(`${IMAGE_MARKER}: describe the image, then end with "${IMAGE_REPLY}".`);
    await pasteV4ComposerImageAttachment(imageFileName, { base64: png.base64 });
    await clickV4Send();
    // 同理只等 assistant 行；第一轮的助手回复不含这个标记，不会被它抢先满足。
    await waitForV4AssistantMessageContaining(IMAGE_REPLY, 60_000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle" && snapshot.queueCount === 0,
      "图片轮次发送完成后没有回到 idle",
      60_000,
    );
    // 等图片缩略图真正挂到 user 行上：附件引用就绪后导出才读得到图。
    await waitForV4RowAttachments(60_000, [imageFileName]);

    const downloadsDir = await readMainDownloadsDir();
    const isolatedHome = process.env.ZCODE_E2E_HOME_DIR;
    if (!isolatedHome) {
      throw new Error("长正文大图 case 缺少 ZCODE_E2E_HOME_DIR，无法确认下载目录已隔离");
    }
    expect(isPathInside(downloadsDir, isolatedHome)).toBe(true);
    // 两个用例共用同一个隔离 HOME 与下载目录：这里不能假设目录为空，只认**本会话**的那一个文件
    // （文件名带会话 ID；本用例不重命名，标题取会话默认标题，所以不去拼完整文件名）。
    expect(await listOwnExportFiles(downloadsDir, taskId)).toEqual([]);

    await exportThroughTaskContextMenu(taskId);
    // 失败形态是「导出失败：export_chunk_failed: chunk_too_large」的 toast 且没有文件；等到文件即成功。
    const exportedPath = await waitForOwnedExportFile(downloadsDir, taskId);

    const markdown = await readFile(exportedPath, "utf8");
    // 长正文逐字完整：直接拿夹具里的响应正文比对，而不是只看首尾标记。
    const longTextReply = await readFixtureReplyText(LONG_TEXT_FIXTURE_ID);
    const longTextBody = longTextReply.slice(
      longTextReply.indexOf(LONG_TEXT_HEAD),
      longTextReply.indexOf(LONG_TEXT_TAIL) + LONG_TEXT_TAIL.length,
    );
    expect(longTextBody.length).toBeGreaterThan(45_000);
    expect(markdown).toContain(longTextBody);
    // 图片以 data URL 内嵌，且 base64 载荷与粘贴的原件逐字一致（不是占位、不是缩略图）。
    expect(markdown).toContain(`![${imageFileName}](data:image/png;base64,${png.base64})`);
    await waitForToastContainingPrefix("已导出「");
    // 成功导出不留临时文件。
    expect(
      (await listDirectory(downloadsDir)).filter((name) => name.endsWith(TEMP_FILE_SUFFIX)),
    ).toEqual([]);
  });

  it("后台命令的输出：命令已结束的行也能取回完整输出", async function () {
    this.timeout(CASE_TIMEOUT_MS);

    await prepareV4ConversationE2E();
    await setRendererLocale("zh-CN");
    await ensureToolCrossProductFullAccessMode();
    // 模型发一次 run_in_background 的 Bash 调用；回放夹具给的是后台启动回执。
    await sendV4Prompt(`${BACKGROUND_MARKER}: start the background command once, then reply with "${BACKGROUND_REPLY}".`);
    await waitForV4AssistantMessageContaining(BACKGROUND_REPLY, 60_000);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.state === "idle" &&
        snapshot.queueCount === 0 &&
        Boolean(snapshot.sessionId && snapshot.sessionId !== "draft"),
      "后台命令轮没有回到 idle 并绑定正式 session",
      45_000,
    );
    const taskId = (await getV4PaneSnapshot()).sessionId;
    if (!taskId || taskId === "draft") {
      throw new Error(`后台命令 case 缺少 taskId: ${String(taskId)}`);
    }

    // 后台命令的输出文件从启动起就在写：等它写出结束标记再导出，否则断言的是半截输出。
    // （命令还在跑时导出会走「仍在运行」分支并如实标注，那是另一条路径，本用例不测它。）
    const bgOutputPath = await readBashOutputFilePath(taskId, "toolu_e2e_export_markdown_bg");
    await waitUntilAsync(async () => (await readFile(bgOutputPath, "utf8")).includes(BACKGROUND_TAIL), 30_000);

    const downloadsDir = await readMainDownloadsDir();
    await exportThroughTaskContextMenu(taskId);
    const exportedPath = await waitForOwnedExportFile(downloadsDir, taskId);
    const markdown = await readFile(exportedPath, "utf8");
    await waitForToastContainingPrefix("已导出「");

    // 命令已结束：协议行上的 text 是完成摘要（product-projection 的 applyBackgroundTaskNotificationBlock
    // 在通知那一轮按 tool-use-id 把工具行的 output 换成了它；启动回执只在命令运行期间可见）。
    // 这句原样保留——它是这次调用的终态事实……
    const toolStart = markdown.indexOf("工具调用: Bash");
    const outputLabelIndex = markdown.indexOf("**输出**", toolStart);
    const assistantStart = markdown.indexOf("### 助手", toolStart);
    expect(toolStart).toBeGreaterThanOrEqual(0);
    expect(outputLabelIndex).toBeGreaterThan(toolStart);
    expect(assistantStart).toBeGreaterThan(outputLabelIndex);
    expect(markdown.slice(toolStart, assistantStart)).toContain(
      'Background command "background lines" completed (exit code 0)',
    );
    // ……完整输出跟在后面：40 行一行不少、首尾标记都在，且与磁盘上的文件逐字一致。
    const outputBody = markdown.slice(outputLabelIndex, assistantStart);
    expect(outputBody).toContain(BACKGROUND_HEAD);
    expect(outputBody).toContain(BACKGROUND_TAIL);
    expect(outputBody.match(/^bg-line-\d{3}$/gmu)?.length).toBe(BACKGROUND_LINE_COUNT);
    const fenced = normalizeLineEndings(extractFencedBody(outputBody));
    const original = normalizeLineEndings(await readFile(bgOutputPath, "utf8"));
    expect(fenced.trimEnd()).toBe(original.trimEnd());
    // 命令已经跑完，所以不该出现「仍在运行」的标注，也不该说文件不在。
    expect(markdown.slice(toolStart, assistantStart)).not.toContain("仍在运行");
    expect(markdown.slice(toolStart, assistantStart)).not.toContain(BASH_OUTPUT_FILE_GONE);
  });

  it("普通命令的输出里引用了启动回执：不当成后台命令，不写不实的「输出过长、文件已不在」", async function () {
    this.timeout(CASE_TIMEOUT_MS);

    await prepareV4ConversationE2E();
    await setRendererLocale("zh-CN");
    await ensureToolCrossProductFullAccessMode();
    // 一次普通的前台 Bash：输出只有三行，中间那行原样带着后台命令启动回执里的那句话
    // （真实会话里常见：命令打印的是日志、导出文件或测试输出，里面就有这句话）。
    await sendV4Prompt(
      `${FOREGROUND_QUOTED_MARKER}: run the short foreground command once, then reply with "${FOREGROUND_QUOTED_REPLY}".`,
    );
    await waitForV4AssistantMessageContaining(FOREGROUND_QUOTED_REPLY, 60_000);
    await waitForV4ConversationState(
      (snapshot) =>
        snapshot.state === "idle" &&
        snapshot.queueCount === 0 &&
        Boolean(snapshot.sessionId && snapshot.sessionId !== "draft"),
      "普通命令轮没有回到 idle 并绑定正式 session",
      45_000,
    );
    const taskId = (await getV4PaneSnapshot()).sessionId;
    if (!taskId || taskId === "draft") {
      throw new Error(`普通命令 case 缺少 taskId: ${String(taskId)}`);
    }

    const downloadsDir = await readMainDownloadsDir();
    const isolatedHome = process.env.ZCODE_E2E_HOME_DIR;
    if (!isolatedHome) {
      throw new Error("普通命令 case 缺少 ZCODE_E2E_HOME_DIR，无法确认下载目录已隔离");
    }
    expect(isPathInside(downloadsDir, isolatedHome)).toBe(true);
    expect(await listOwnExportFiles(downloadsDir, taskId)).toEqual([]);

    await exportThroughTaskContextMenu(taskId);
    const exportedPath = await waitForOwnedExportFile(downloadsDir, taskId);
    const markdown = await readFile(exportedPath, "utf8");
    await waitForToastContainingPrefix("已导出「");

    const toolStart = markdown.indexOf("### 工具调用: Bash\n");
    const outputLabelIndex = markdown.indexOf("**输出**", toolStart);
    const assistantStart = markdown.indexOf("### 助手", toolStart);
    expect(toolStart).toBeGreaterThanOrEqual(0);
    expect(outputLabelIndex).toBeGreaterThan(toolStart);
    expect(assistantStart).toBeGreaterThan(outputLabelIndex);
    const beforeOutput = markdown.slice(toolStart, outputLabelIndex);
    const outputBody = markdown.slice(outputLabelIndex, assistantStart);

    // 输出逐字完整：三行都在，包括那句被引用的启动回执。这条调用不是后台命令、也没取全文，
    // 所以走普通路径——输出在「**输出**」后一个普通的 ```text 围栏里（不是 128 根反引线的流式围栏，
    // extractFencedBody 认不了它），这里直接按围栏切出来比。
    expect(normalizeLineEndings(outputBody)).toContain(
      "```text\n" +
        `${FOREGROUND_QUOTED_HEAD}\n` +
        "Output is being written to: /tmp/not-a-real-output-file.log.\n" +
        `${FOREGROUND_QUOTED_TAIL}\n` +
        "```",
    );
    // 回归原因：识别后台命令的判据原先是「行上文本**包含**『Output is being written to:』」。
    // 这条命令不是后台命令、从来没有输出文件，却因此被当成后台命令去取全文；取不到之后写出了
    // 「命令输出过长，以下只是开头部分。完整输出文件已不在本机，无法取回。」——两句话都不实：
    // 输出只有一百来字节，下面写出的就是全文。
    expect(beforeOutput).not.toContain("命令输出过长");
    expect(beforeOutput).not.toContain(BASH_OUTPUT_FILE_GONE);
    expect(beforeOutput).not.toContain("仍在运行");
    expect(outputBody).not.toContain(BASH_OUTPUT_FILE_GONE);
  });

  it("图片文件被清理后再导出：不再静默少一张图，清单行下写明未能内嵌", async function () {
    this.timeout(CASE_TIMEOUT_MS);

    await prepareV4ConversationE2E();
    await setRendererLocale("zh-CN");
    await ensureToolCrossProductFullAccessMode();
    const png = buildLargePng();
    const imageFileName = `export-image-gone-${Date.now()}.png`;
    await setV4ComposerText(`${IMAGE_GONE_MARKER}: describe the image, then end with "${IMAGE_GONE_REPLY}".`);
    await pasteV4ComposerImageAttachment(imageFileName, { base64: png.base64 });
    await clickV4Send();
    await waitForV4AssistantMessageContaining(IMAGE_GONE_REPLY, 60_000);
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle" && snapshot.queueCount === 0,
      "图片被清理轮发送完成后没有回到 idle",
      60_000,
    );
    const taskId = (await getV4PaneSnapshot()).sessionId;
    if (!taskId || taskId === "draft") {
      throw new Error(`图片被清理 case 缺少 taskId: ${String(taskId)}`);
    }
    // 等图片真正挂到 user 行上，附件引用就绪后导出才会去读它。
    await waitForV4RowAttachments(60_000, [imageFileName]);

    // 模拟系统清理：把这张图在 artifact store 里的文件删掉。路径按产品同一规则定位——
    // <数据根>/cli/artifacts/<会话目录>/ 下文件名含 artifactId 的那一个（见 locateArtifactFile）。
    const attachmentUri = await readImageAttachmentUri(taskId);
    const artifactId = decodeURIComponent(attachmentUri.split("/").at(-1) ?? "");
    const isolatedHome = process.env.ZCODE_E2E_HOME_DIR;
    if (!isolatedHome) {
      throw new Error("图片被清理 case 缺少 ZCODE_E2E_HOME_DIR，无法定位隔离数据根");
    }
    const artifactFile = await findArtifactFileContainingId(isolatedHome, taskId, artifactId);
    await rm(artifactFile, { force: true });

    const downloadsDir = await readMainDownloadsDir();
    expect(isPathInside(downloadsDir, isolatedHome)).toBe(true);
    await exportThroughTaskContextMenu(taskId);
    // 图片读不到不是失败：导出照常落盘。
    const exportedPath = await waitForOwnedExportFile(downloadsDir, taskId);
    const markdown = await readFile(exportedPath, "utf8");
    await waitForToastContainingPrefix("已导出「");

    // 清单行还在（记录这次调用带了什么附件）……
    expect(markdown).toContain(imageFileName);
    // ……下面紧跟一行「未能内嵌」及原因；没有 data URL（没有把缩略图或占位当成原图）。
    expect(markdown).toContain(IMAGE_NOT_EMBEDDED);
    expect(markdown).not.toContain(`![${imageFileName}](data:image/png;base64,`);
    // 不能出现「导出失败」的 toast。
    const toastMessages = await getToastMessages();
    expect(toastMessages.some((message) => message.startsWith("导出失败"))).toBe(false);
  });
});

/** 轮询等到异步条件成立；用于「等后台命令把输出写完」这类没有 DOM 信号的等待。 */
async function waitUntilAsync(check: () => Promise<boolean>, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("异步条件在限定时间内未成立");
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
}

/**
 * 只读打开隔离会话库，取这个会话里最新一条图片附件的引用 uri（zcode-artifact://<会话>/<artifactId>）。
 * 附件在 part 表里是 type=file、mime=image/*，引用在 url 字段。
 */
async function readImageAttachmentUri(sessionId: string): Promise<string> {
  const home = process.env.ZCODE_E2E_HOME_DIR;
  if (!home) throw new Error("缺少 ZCODE_E2E_HOME_DIR，无法定位隔离会话库");
  // 与 readBashOutputFilePath 同一位置：E2E 隔离 HOME 下的数据根是 .zcode。
  const db = new DatabaseSync(join(home, ".zcode", "cli", "db", "db.sqlite"), { readOnly: true });
  try {
    const row = db
      .prepare(
        `select json_extract(data, '$.url') as url
         from part
         where session_id = ? and json_extract(data, '$.type') = 'file'
           and json_extract(data, '$.mime') like 'image/%'
         order by time_created desc limit 1`,
      )
      .get(sessionId) as { url?: unknown } | undefined;
    if (typeof row?.url !== "string" || !row.url.startsWith("zcode-artifact://")) {
      throw new Error(`会话 ${sessionId} 里没有找到图片附件的引用`);
    }
    return row.url;
  } finally {
    db.close();
  }
}

/**
 * 在 artifact store 的会话目录里找文件名含 artifactId 的文件（与产品 locateArtifactFile 同一规则）。
 * artifact store 的根是 <数据根>/cli/artifacts（见 create-app 的 createNodeToolArtifactStore）。
 */
async function findArtifactFileContainingId(home: string, sessionId: string, artifactId: string): Promise<string> {
  if (!artifactId) throw new Error("artifactId 为空，无法定位附件文件");
  const sessionDir = join(
    home,
    ".zcode",
    "cli",
    "artifacts",
    sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "unknown",
  );
  const match = (await readdir(sessionDir)).find((entry) => entry.includes(artifactId));
  if (!match) throw new Error(`artifact store 的 ${sessionDir} 下没有含 ${artifactId} 的文件`);
  return join(sessionDir, match);
}


/** 从 case 夹具里读出某条响应的文本（与 wdio 回放服务读的是同一个文件）。 */
async function readFixtureReplyText(fixtureId: string): Promise<string> {
  const fixturePath = resolve(
    `test/e2e/fixtures/upstream/conversation-session/${CASE_NAME}.json`,
  );
  const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as {
    fixtures: { id: string; response?: { text?: unknown } }[];
  };
  const reply = fixture.fixtures.find((item) => item.id === fixtureId)?.response?.text;
  const text = typeof reply === "string" ? reply : (reply as { text?: unknown } | undefined)?.text;
  if (typeof text !== "string") {
    throw new Error(`夹具 ${fixtureId} 的响应没有文本`);
  }
  return text;
}

/**
 * 生成一张可正常解码、体积可控的大 PNG：伪随机像素（不可压缩）+ 存储滤波器，只用 node:zlib。
 * 不能像 oversized 用例那样截断文件凑大小——生产代码用 Jimp 解码粘贴的图片，截断的 PNG 会被拒绝。
 */
function buildLargePng(): { base64: string; bytes: number } {
  const width = 640;
  const channels = 4;
  const rowBytes = width * channels;
  const targetBytes = 620_000;
  const rows = Math.ceil(targetBytes / (rowBytes + 1));
  const raw = Buffer.alloc(rows * (rowBytes + 1));
  let seed = 0x2f6e2b1;
  for (let y = 0; y < rows; y += 1) {
    const rowStart = y * (rowBytes + 1);
    raw[rowStart] = 0; // 滤波器类型：None
    for (let x = 0; x < rowBytes; x += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[rowStart + 1 + x] = seed >>> 24;
    }
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", (() => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(width, 0);
      ihdr.writeUInt32BE(rows, 4);
      ihdr[8] = 8; // 位深
      ihdr[9] = 6; // 颜色类型：RGBA
      return ihdr;
    })()),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return { base64: png.toString("base64"), bytes: png.length };
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(body));
  return Buffer.concat([length, body, crc]);
}

const PNG_CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function pngCrc32(buffer: Buffer): number {
  let c = -1;
  for (const byte of buffer) c = (PNG_CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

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

/**
 * 同一隔离 HOME 下可能已有别的用例导出的文件：只认本会话（文件名带会话 ID）的那一个。
 * 返回最终路径；目录里出现多于一个匹配即报错。
 */
async function waitForOwnedExportFile(downloadsDir: string, taskId: string): Promise<string> {
  let found: string | null = null;
  await browser.waitUntil(
    async () => {
      const names = await listOwnExportFiles(downloadsDir, taskId);
      if (names.length > 1) {
        throw new Error(`下载目录出现多份同一会话的导出文件: ${JSON.stringify(names)}`);
      }
      const name = names[0];
      if (!name) return false;
      const path = join(downloadsDir, name);
      // commit 是「写完临时文件 → rename」；最终路径非空即 rename 已发生，内容完整。
      if ((await stat(path)).size === 0) return false;
      found = path;
      return true;
    },
    { timeout: 30_000, timeoutMsg: `下载目录没有出现本会话的导出文件: ${taskId}` },
  );
  if (!found) throw new Error("导出文件在等待后消失");
  return found;
}

/** 下载目录里属于该会话的导出文件：文件名形如 `<标题>-<会话 ID>.md`，按会话 ID 段匹配。 */
async function listOwnExportFiles(downloadsDir: string, taskId: string): Promise<string[]> {
  const suffix = `-${taskId}.md`;
  return (await listDirectory(downloadsDir)).filter((name) => name.endsWith(suffix));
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

/**
 * 从隔离 HOME 的会话库里读出一次工具调用的 Bash 输出文件路径（只读打开）。
 * 路径由执行器写在 part 的 state.metadata.serialization.artifactPath 上——它一直在写，只是导出以前不读。
 * 用例用它拿到磁盘上的原件做逐字比对，以及模拟「文件被系统清理」。
 */
async function readBashOutputFilePath(sessionId: string, toolCallId: string): Promise<string> {
  const isolatedHome = process.env.ZCODE_E2E_HOME_DIR;
  if (!isolatedHome) {
    throw new Error("导出 case 缺少 ZCODE_E2E_HOME_DIR，无法定位隔离会话库");
  }
  const dbPath = join(isolatedHome, ".zcode", "cli", "db", "db.sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT json_extract(data, '$.state.metadata.serialization.artifactPath') AS artifact_path
           FROM part
          WHERE session_id = ? AND json_extract(data, '$.type') = 'tool'
            AND json_extract(data, '$.callID') = ?`,
      )
      .get(sessionId, toolCallId) as { artifact_path?: string } | undefined;
    const path = row?.artifact_path;
    if (!path) {
      throw new Error(
        `会话库里没有这次工具调用的输出文件路径: sessionId=${sessionId} toolCallId=${toolCallId}`,
      );
    }
    return path;
  } finally {
    db.close();
  }
}

/** 逐字比对前统一换行：导出的代码块以换行收尾，磁盘文件可能没有。 */
function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

/**
 * 从「输出」小标题开始的那一段里取出流式代码块的正文：第一个开围栏行之后、最后一个闭围栏行之前。
 * 围栏是 128 根反引线（远超任何正文里可能出现的长度），所以按「整行只含反引线」识别，
 * 不会误切到正文里用户内容自带的 ``` 。
 */
function extractFencedBody(section: string): string {
  const FENCE_PREFIX = "`".repeat(64);
  const lines = normalizeLineEndings(section).split("\n");
  const isFenceLine = (line: string) => line.trim().startsWith(FENCE_PREFIX);
  const open = lines.findIndex((line) => isFenceLine(line));
  const close = lines.findLastIndex((line) => isFenceLine(line));
  expect(open).toBeGreaterThan(-1);
  expect(close).toBeGreaterThan(open);
  return lines.slice(open + 1, close).join("\n");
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
