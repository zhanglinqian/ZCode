// 普通APK配对、进程回收验收；仅操作指定ADB设备，不安装/卸载或清数据。
// 必须读取本轮新导出的层级，避免冷启动期间复用旧XML而误判已重连。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
const run = promisify(execFile),
  adb = "/Users/ptteng/Library/Android/sdk/platform-tools/adb";
const pkg = "dev.fenjue.fenjue_mobile";
const device = process.env.FENJUE_ANDROID_DEVICE ?? "emulator-5556";
if (!device || device.startsWith("-")) throw Error("Invalid Android device serial");
const uiApproval = process.env.FENJUE_E2E_UI_APPROVAL === "1";
const shell = (...args) =>
  run(adb, ["-s", device, "shell", ...args], { maxBuffer: 2 * 1024 * 1024 });
async function xml() {
  for (let i = 0; i < 4; i++) {
    await shell("rm", "-f", "/sdcard/fenjue-probe.xml");
    await shell("uiautomator", "dump", "/sdcard/fenjue-probe.xml");
    try {
      const x = (await shell("cat", "/sdcard/fenjue-probe.xml")).stdout;
      if (x.includes("<hierarchy")) return x;
    } catch {}
  }
  throw Error("fresh UI hierarchy unavailable");
}
function decodeXml(value) {
  return value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (entity) => {
    const named = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };
    if (named[entity]) return named[entity];
    const hex = /^&#x([\da-f]+);$/i.exec(entity);
    const decimal = /^&#(\d+);$/.exec(entity);
    const point = hex ? Number.parseInt(hex[1], 16) : decimal ? Number(decimal[1]) : NaN;
    return Number.isInteger(point) && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
  });
}
function nodes(x) {
  return [...x.matchAll(/<node\s+([^>]+)>/g)].map((m) =>
    Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], decodeXml(a[2])])),
  );
}
async function tap(n) {
  if (!n) throw Error("UI node absent");
  const a = n.bounds.match(/\d+/g).map(Number);
  await shell("input", "tap", String((a[0] + a[2]) >> 1), String((a[1] + a[3]) >> 1));
}
async function waitUI(predicate, seconds = 60) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    let x;
    try {
      x = await xml();
    } catch {
      await new Promise((r) => setTimeout(r, 500));
      continue;
    }
    if (predicate(x)) return x;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw Error("UI wait expired");
}
const pages = await (await fetch("http://127.0.0.1:9229/json")).json();
const ws = new WebSocket(pages.find((p) => p.type === "page").webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
let seq = 0;
async function evaluate(expression) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(Error("CDP timeout")), 15000);
    const listener = (e) => {
      const m = JSON.parse(e.data);
      if (m.id !== id) return;
      clearTimeout(t);
      ws.removeEventListener("message", listener);
      if (m.result?.exceptionDetails) reject(Error("CDP expression failed"));
      else resolve(m.result?.result?.value);
    };
    ws.addEventListener("message", listener);
    ws.send(
      JSON.stringify({
        id,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      }),
    );
  });
}
try {
  const info = await evaluate(
    `(async()=>{const self=await window.zcode.getPairedDeviceSelf();if(self.inboundPort!==47319)throw Error('isolated only');const code=await window.zcode.createPairedDevicePairingCode();const expected=(()=>{const p=JSON.parse(atob(code.code.slice(4).replace(/-/g,'+').replace(/_/g,'/')));return p.v===3?p.token:p.lan.token})();window.__restartProbeDispose=window.zcode.onPairedDevicePairingRequested(r=>{if(r.requester.displayName==='Android 手机'&&r.pairingToken===expected){window.__restartProbeId=r.requester.deviceId;if(${uiApproval}){const approve=()=>{const dialog=[...document.querySelectorAll('[data-pair-request-id]')].find(e=>e.dataset.pairRequestId===r.pairRequestId);const b=dialog?.querySelector('[data-testid=paired-request-accept]');if(!b)return false;b.click();return true};if(!approve()){const observer=new MutationObserver(()=>{if(approve())observer.disconnect()});observer.observe(document.body,{subtree:true,childList:true});window.__restartProbeObserver=observer}}else{void window.zcode.resolvePairedDevicePairing({pairRequestId:r.pairRequestId,accept:true})}}});return{code:code.code,name:self.displayName}})()`,
  );
  let x = await waitUI(
    (x) => nodes(x).filter((n) => n.class === "android.widget.EditText").length === 3,
  );
  let fields = nodes(x).filter((n) => n.class === "android.widget.EditText");
  if (
    fields[1].text !== "Android 手机" ||
    nodes(x).some(
      (n) =>
        n.class === "android.widget.Button" &&
        /(?:&#10;|\n)(?:darwin|win32|linux|android)$/.test(n["content-desc"] || ""),
    )
  )
    throw Error("Probe requires empty native directory with default name");
  x = await xml();
  await tap(nodes(x).find((n) => n["content-desc"] === "清空配对码"));
  x = await xml();
  fields = nodes(x).filter((n) => n.class === "android.widget.EditText");
  await tap(fields[2]);
  for (let i = 0; i < info.code.length; i += 16) {
    await shell("input", "text", info.code.slice(i, i + 16));
    await new Promise((r) => setTimeout(r, 100));
  }
  await shell("input", "keyevent", "4");
  x = await xml();
  const entered = nodes(x).find((n) => n.class === "android.widget.EditText" && n.hint === "电脑配对码")?.text ?? "";
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  if (entered !== info.code) {
    console.error(JSON.stringify({
      expectedLength: info.code.length,
      enteredLength: entered.length,
      expectedSha256: digest(info.code),
      enteredSha256: digest(entered),
    }));
    throw Error("Android pairing field differs from generated code");
  }
  console.log("pairing code entered exactly");
  await tap(nodes(x).find((n) => n["content-desc"] === "配对电脑"));
  await waitUI((x) => x.includes("配对已保存"), 95);
  console.log("normal APK pairing persisted");
  const peerId = await evaluate("window.__restartProbeId");
  if (!peerId) throw Error("approval identity absent");
  x = await waitUI((x) => x.includes("已配对设备") && x.includes(info.name));
  await tap(
    nodes(x).find(
      (n) => (n["content-desc"] || n.text || "").includes(info.name) && n.clickable === "true",
    ),
  );
  await waitUI((x) => x.includes("新建任务"), 90);
  console.log("normal APK opened real target home");
  await shell("am", "force-stop", pkg);
  let pid = "";
  try {
    pid = (await shell("pidof", pkg)).stdout.trim();
  } catch {}
  if (pid) throw Error("old process remained");
  console.log("old Android process absent");
  await shell("am", "start", "-n", `${pkg}/.MainActivity`);
  x = await waitUI(
    (x) =>
      x.includes("已配对设备") && x.includes(info.name) && !x.includes("android.webkit.WebView"),
    30,
  );
  console.log("secure paired directory survived force-stop");
  await tap(
    nodes(x).find(
      (n) => (n["content-desc"] || n.text || "").includes(info.name) && n.clickable === "true",
    ),
  );
  await waitUI((x) => x.includes("新建任务"), 90);
  console.log("cold start reauthenticated and opened target home");
  await evaluate(`window.zcode.removePairedDevice({deviceId:${JSON.stringify(peerId)}})`);
  await waitUI((x) => x.includes("撤销") || x.includes("重新配对"), 30);
  await shell("input", "keyevent", "4");
  await waitUI((x) => x.includes("已配对设备") && !x.includes(info.name), 30);
  console.log("revocation cleared persisted directory");
} finally {
  await evaluate(
    `(async()=>{window.__restartProbeDispose?.();window.__restartProbeObserver?.disconnect();if(window.__restartProbeId){await window.zcode.removePairedDevice({deviceId:window.__restartProbeId});delete window.__restartProbeId;}})()`,
  ).catch(() => {});
  await shell("rm", "-f", "/sdcard/fenjue-probe.xml").catch(() => {});
  ws.close();
}
