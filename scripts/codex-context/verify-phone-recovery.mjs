/** Real Android recovery against an isolated validation app and an already paired synthetic session. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
const run = promisify(execFile);
const serial = process.env.FENJUE_ANDROID_DEVICE;
const pkg = process.env.FENJUE_PHONE_PACKAGE;
if (
  !serial ||
  !pkg?.endsWith(".codexvalidation") ||
  process.env.FENJUE_ALLOW_PHONE_NETWORK_TEST !== "1"
)
  throw Error("Explicit device, isolated package and network-test opt-in required");
const port = Number(process.env.FENJUE_PHONE_CDP_PORT ?? 9245);
const shell = async (...args) => (await run("adb", ["-s", serial, "shell", ...args])).stdout.trim();
const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = pages.find((p) => p.type === "page");
if (!page) throw Error("No validation WebView");
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.onopen = resolve;
  socket.onerror = reject;
});
let sequence = 0;
const pending = new Map();
socket.onmessage = (event) => {
  const message = JSON.parse(event.data);
  const wait = pending.get(message.id);
  if (!wait) return;
  clearTimeout(wait.timer);
  pending.delete(message.id);
  if (message.result?.exceptionDetails) wait.reject(Error("WebView evaluation failed"));
  else wait.resolve(message.result?.result?.value);
};
const evaluate = (expression) =>
  new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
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
  });
const waitFor = async (expression, timeout = 120000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await evaluate(expression);
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw Error("Recovery assertion timed out: " + expression.slice(0, 100));
};
const wifi = await shell("settings", "get", "global", "wifi_on");
const mobile = await shell("settings", "get", "global", "mobile_data");
const marker = "E2E_CODEX_PHONE_RECOVERY_" + Date.now();
let networkChanged = false;
try {
  if (!(await shell("pidof", pkg))) throw Error("Validation app not running");
  if (
    !(await shell("dumpsys", "window"))
      .split("\n")
      .some((line) => line.includes("mCurrentFocus=") && line.includes(pkg))
  )
    throw Error("Validation app must be foreground");
  if (await evaluate('!!document.querySelector("[role=dialog]")'))
    throw Error("Close dialogs before the recovery probe");
  const sid = await evaluate(
    'document.querySelector("[data-session-pane-root]")?.dataset.sessionId',
  );
  if (!sid || sid === "draft") throw Error("A persisted synthetic session is required");
  if (
    (await evaluate('document.querySelector("[data-testid=execution-engine-select]")?.value')) !==
    "codex"
  )
    throw Error("Switch to Codex before the probe");
  const prompt = `${marker}: Remember CX03-ORCHID-731. Run exactly this read-only shell command: printf CX03_TOOL_4826; sleep 15. Then reply CX03_DONE and the marker CX03-ORCHID-731. Do not modify files.`;
  await evaluate(
    `(()=>{const e=document.querySelector('[data-testid=v4-composer-input]');e.focus();const r=document.createRange();r.selectNodeContents(e);const s=window.getSelection();s.removeAllRanges();s.addRange(r);document.execCommand('insertText',false,${JSON.stringify(prompt)});return true})()`,
  );
  await waitFor(
    `document.querySelector('[data-testid=v4-composer-input]')?.innerText.trim() === ${JSON.stringify(prompt)}`,
  );
  await waitFor('!!document.querySelector("[data-testid=v4-composer-send]:not(:disabled)")');
  await evaluate('document.querySelector("[data-testid=v4-composer-send]").click();true');
  await waitFor(
    `document.body.innerText.includes(${JSON.stringify(marker)}) && !!document.querySelector('[data-testid=v4-stop]')`,
  );
  console.log("PASS: input admitted before network loss");
  networkChanged = true;
  if (mobile === "1") await shell("svc", "data", "disable");
  await shell("svc", "wifi", "disable");
  await waitFor(
    `/(?:重连|重试|未连接|连接中|连接已断|恢复连接|连接断开|Reconnect|Reconnecting)/i.test(document.body.innerText)`,
    90000,
  );
  console.log("PASS: physical network loss observed by the remote UI");
  if (wifi !== "0") await shell("svc", "wifi", "enable");
  if (mobile === "1") await shell("svc", "data", "enable");
  networkChanged = false;
  await waitFor(
    `document.querySelector('[data-session-pane-root]')?.dataset.sessionId === ${JSON.stringify(sid)} && document.querySelector('[data-testid=execution-engine-select]')?.value === 'codex' && !document.querySelector('[data-testid=execution-engine-select]')?.disabled && document.body.innerText.includes('CX03_DONE')`,
    180000,
  );
  const rows = await evaluate(
    `Array.from(document.querySelectorAll('[data-testid^="v4-row-"]')).filter(e=>e.innerText.includes(${JSON.stringify(marker)})).length`,
  );
  if (rows !== 1) throw Error("Expected one admitted input row, got " + rows);
  console.log("PASS: same session, Codex engine, completed turn and one input restored");
  // 恢复后真实续聊再次读取断线前事实，排除只显示缓存页面。
  const followup =
    "Do not use tools. Repeat the CX03 project marker and the exact shell output marker from the previous turn. Finish with CX03_RESUMED.";
  await evaluate(
    `(()=>{const e=document.querySelector('[data-testid=v4-composer-input]');e.focus();document.execCommand('insertText',false,${JSON.stringify(followup)});return true})()`,
  );
  await waitFor('!!document.querySelector("[data-testid=v4-composer-send]:not(:disabled)")');
  await evaluate('document.querySelector("[data-testid=v4-composer-send]").click();true');
  await waitFor(
    `document.body.innerText.includes('CX03_RESUMED') && !document.querySelector('[data-testid=v4-stop]')`,
    180000,
  );
  // 只检查本次回复，不能让旧历史或问题正文中的标记掩盖上下文丢失。
  const text = await evaluate(
    'Array.from(document.querySelectorAll("[data-testid^=v4-row-]")).map(e=>e.innerText).filter(t=>t.includes("CX03_RESUMED")).at(-1) ?? ""',
  );
  if (!text.includes("CX03-ORCHID-731") || !text.includes("CX03_TOOL_4826"))
    throw Error("Recovered context missing");
  const result = {
    passed: true,
    sessionId: sid,
    marker,
    admittedInputRows: rows,
    physicalDevice: true,
    engine: "codex",
    continuation: text,
  };
  if (process.env.FENJUE_PHONE_RESULT)
    await writeFile(process.env.FENJUE_PHONE_RESULT, JSON.stringify(result, null, 2));
  console.log("PASS: real Codex continuation after physical phone network recovery");
} finally {
  if (networkChanged) {
    if (wifi !== "0") await shell("svc", "wifi", "enable");
    if (mobile === "1") await shell("svc", "data", "enable");
  }
  socket.close();
}
