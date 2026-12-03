/** Physical phone, isolated validation package only. Original network settings are restored. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
const run = promisify(execFile);
const serial = process.env.FENJUE_ANDROID_DEVICE;
const pkg = process.env.FENJUE_PHONE_PACKAGE;
if (
  !serial ||
  !pkg?.endsWith(".codexvalidation") ||
  process.env.FENJUE_ALLOW_PHONE_NETWORK_TEST !== "1" ||
  !process.argv[2]
)
  throw Error("Explicit isolated device/package/network opt-in and synthetic image required");
const port = Number(process.env.FENJUE_PHONE_CDP_PORT ?? 9245);
const shell = async (...args) => (await run("adb", ["-s", serial, "shell", ...args])).stdout.trim();
async function connect() {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = pages.find((page) => page.type === "page");
  if (!page) throw Error("Isolated WebView absent");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let sequence = 0;
  const pending = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data),
      wait = pending.get(message.id);
    if (!wait) return;
    clearTimeout(wait.timer);
    pending.delete(message.id);
    if (message.result?.exceptionDetails) wait.reject(Error("WebView evaluation failed"));
    else wait.resolve(message.result?.result?.value);
  };
  return {
    close: () => socket.close(),
    evaluate: (expression) =>
      new Promise((resolve, reject) => {
        const id = ++sequence,
          timer = setTimeout(() => {
            pending.delete(id);
            reject(Error("WebView timeout"));
          }, 15000);
        pending.set(id, { resolve, reject, timer });
        socket.send(
          JSON.stringify({
            id,
            method: "Runtime.evaluate",
            params: { expression, awaitPromise: true, returnByValue: true },
          }),
        );
      }),
  };
}
const wait = async (client, expression, timeout = 120000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await client.evaluate(expression);
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw Error("Phone media assertion timed out: " + expression.slice(0, 100));
};
async function send(client, text) {
  await client.evaluate(
    `(()=>{const e=document.querySelector('[data-testid=v4-composer-input]');if(!e.__zcodeLexicalInputE2E)throw Error('Lexical acceptance bridge absent');e.__zcodeLexicalInputE2E.focus();e.__zcodeLexicalInputE2E.setText(${JSON.stringify(text)});return true})()`,
  );
  await wait(
    client,
    `document.querySelector('[data-testid=v4-composer-input]')?.innerText.trim()===${JSON.stringify(text)}`,
  );
  await wait(client, `!!document.querySelector('[data-testid=v4-composer-send]:not(:disabled)')`);
  await client.evaluate(`document.querySelector('[data-testid=v4-composer-send]').click();true`);
}
let client = await connect(),
  changed = false;
const wifi = await shell("settings", "get", "global", "wifi_on");
const mobile = await shell("settings", "get", "global", "mobile_data");
const marker = "E2E_PHONE_MEDIA_" + Date.now();
try {
  if (!(await shell("pidof", pkg))) throw Error("Isolated app not running");
  if (
    !(await shell("dumpsys", "window"))
      .split("\n")
      .some((line) => line.includes("mCurrentFocus=") && line.includes(pkg))
  )
    throw Error("Isolated app must be foreground");
  const sid = await client.evaluate(
    `document.querySelector('[data-session-pane-root]')?.dataset.sessionId`,
  );
  if (
    !sid ||
    sid === "draft" ||
    (await client.evaluate(
      `document.querySelector('[data-testid=execution-engine-select]')?.value`,
    )) !== "codex"
  )
    throw Error("Open the synthetic persisted Codex session first");
  await client.evaluate(
    `(()=>{for(const b of document.querySelectorAll('button[aria-label="移除附件"],button[aria-label="Remove attachment"]'))b.click();return true})()`,
  );
  const image = (await readFile(process.argv[2])).toString("base64");
  await client.evaluate(
    `(()=>{const b=atob(${JSON.stringify(image)}),a=Uint8Array.from(b,c=>c.charCodeAt(0)),file=new File([a],'phone-media.png',{type:'image/png'}),d=new DataTransfer();d.items.add(file);const e=document.querySelector('[data-testid=v4-composer-input]');e.focus();e.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true}));return true})()`,
  );
  await wait(client, `!!document.querySelector('[data-composer-attachment-kind]')`);
  await send(
    client,
    `${marker}: Read the exact printed code in the attached image and the color and count of its rectangles. Run a read-only shell command that waits 15 seconds before finishing, to exercise network recovery. Do not modify files or repeat the input marker. Finish with PHONE_IMAGE_DONE.`,
  );
  await wait(
    client,
    `document.body.innerText.includes(${JSON.stringify(marker)}) && !!document.querySelector('[data-testid=v4-stop]')`,
  );
  console.log("PASS phone image upload and single input admission");
  changed = true;
  if (mobile === "1") await shell("svc", "data", "disable");
  await shell("svc", "wifi", "disable");
  await wait(
    client,
    `/(?:重连|重试|未连接|连接中|连接已断|恢复连接|连接断开|Reconnect|Reconnecting)/i.test(document.body.innerText)`,
    90000,
  );
  console.log("PASS physical network loss observed");
  if (wifi !== "0") await shell("svc", "wifi", "enable");
  if (mobile === "1") await shell("svc", "data", "enable");
  changed = false;
  await wait(
    client,
    `document.querySelector('[data-session-pane-root]')?.dataset.sessionId===${JSON.stringify(sid)} && Array.from(document.querySelectorAll('[data-row-id]')).filter(e=>e.classList.contains('group/assistant-row')).at(-1)?.innerText.includes('PHONE_IMAGE_DONE') && Array.from(document.querySelectorAll('[data-row-id]')).filter(e=>e.classList.contains('group/assistant-row')).at(-1)?.innerText.includes('AZURE-7284') && !document.querySelector('[data-testid=v4-stop]')`,
    180000,
  );
  const rows = await client.evaluate(
    `Array.from(document.querySelectorAll('[data-testid^="v4-row-"]')).filter(e=>e.innerText.includes(${JSON.stringify(marker)})).length`,
  );
  if (rows !== 1) throw Error("Image input duplicated after reconnect");
  const imageReply = await client.evaluate(
    `Array.from(document.querySelectorAll('[data-row-id]')).filter(e=>e.classList.contains('group/assistant-row')).at(-1)?.innerText??''`,
  );
  if (!imageReply.includes("AZURE-7284")) throw Error("Image pixels not recovered");
  console.log("PASS replayable gap repair retained image and one accepted input");
  client.close();
  await shell("am", "force-stop", pkg);
  await shell("monkey", "-p", pkg, "1");
  // 冷启动先回到原生设备目录，必须像用户一样打开已配对目标后才有 WebView。
  const targetName = process.env.FENJUE_PHONE_DEVICE_NAME;
  if (!targetName) throw Error("FENJUE_PHONE_DEVICE_NAME required for native cold recovery");
  let opened = false;
  for (let attempt = 0; attempt < 30 && !opened; attempt++) {
    await shell("uiautomator", "dump", "/sdcard/fenjue-codex-recovery.xml");
    const xml = await shell("cat", "/sdcard/fenjue-codex-recovery.xml").catch(() => "");
    const nodes = xml.match(/<node\b[^>]*>/g) ?? [];
    const node = nodes.find((value) => value.includes(`content-desc="${targetName}&#10;`));
    const bounds = node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (bounds) {
      await shell(
        "input",
        "tap",
        String(Math.floor((+bounds[1] + +bounds[3]) / 2)),
        String(Math.floor((+bounds[2] + +bounds[4]) / 2)),
      );
      opened = true;
    } else await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await shell("rm", "-f", "/sdcard/fenjue-codex-recovery.xml");
  if (!opened) throw Error("Paired validation target absent from native directory");
  let pid;
  for (let i = 0; i < 30; i++) {
    pid = await shell("pidof", pkg);
    if (pid) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!/^\d+$/.test(pid ?? "")) throw Error("Isolated app did not restart");
  await run("adb", [
    "-s",
    serial,
    "forward",
    `tcp:${port}`,
    `localabstract:webview_devtools_remote_${pid}`,
  ]);
  let reconnected = false;
  for (let i = 0; i < 60; i++) {
    try {
      client = await connect();
      reconnected = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  if (!reconnected) throw Error("Cold WebView did not become available");
  await wait(
    client,
    `document.querySelector('[data-session-pane-root]')?.dataset.sessionId===${JSON.stringify(sid)} || !!document.querySelector('[data-testid="task-item-${sid}"]')`,
  );
  if (
    await client.evaluate(
      `document.querySelector('[data-session-pane-root]')?.dataset.sessionId!==${JSON.stringify(sid)}`,
    )
  )
    await client.evaluate(
      `document.querySelector('[data-testid="task-item-${sid}"]').click();true`,
    );
  await wait(
    client,
    `document.querySelector('[data-session-pane-root]')?.dataset.sessionId===${JSON.stringify(sid)} && document.querySelector('[data-testid=execution-engine-select]')?.value==='codex' && !document.querySelector('[data-testid=execution-engine-select]')?.disabled`,
  );
  await send(
    client,
    "Inspect the original image from the previous turn again. State its printed code, rectangle color and count. Do not use tools. Finish with PHONE_MEDIA_RESUMED.",
  );
  await wait(
    client,
    `Array.from(document.querySelectorAll('[data-testid^=v4-row-]')).some(e=>e.innerText.includes('PHONE_MEDIA_RESUMED')&&e.innerText.includes('AZURE-7284')) && !document.querySelector('[data-testid=v4-stop]')`,
    180000,
  );
  const resumed = await client.evaluate(
    `Array.from(document.querySelectorAll('[data-testid^="v4-row-"]')).map(e=>e.innerText).filter(t=>t.includes('PHONE_MEDIA_RESUMED')).at(-1)??''`,
  );
  if (!resumed.includes("AZURE-7284") || !/blue|蓝/i.test(resumed))
    throw Error("Cold phone continuation lost image context");
  if (process.env.FENJUE_PHONE_RESULT)
    await writeFile(
      process.env.FENJUE_PHONE_RESULT,
      JSON.stringify(
        {
          passed: true,
          sessionId: sid,
          admittedInputs: rows,
          imageReply,
          resumed,
          physicalDevice: true,
        },
        null,
        2,
      ),
    );
  console.log("PASS phone cold restart and real Codex image continuation");
} finally {
  if (changed) {
    if (wifi !== "0") await shell("svc", "wifi", "enable");
    if (mobile === "1") await shell("svc", "data", "enable");
  }
  client.close();
}
