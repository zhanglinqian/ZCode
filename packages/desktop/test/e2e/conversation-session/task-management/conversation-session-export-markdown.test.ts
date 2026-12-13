import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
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
const LONG_TEXT_TAIL = "EXPORT_MD_LONG_TAIL";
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
    expect(countOutputLines(await readFile(exported.path, "utf8"))).toBe(headLineCount);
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
});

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
