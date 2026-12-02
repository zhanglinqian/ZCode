// 桌面二维码真实UI验收；不批准配对，也不输出一次性令牌。
import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
const endpoint = process.env.FENJUE_E2E_CDP_URL ?? "http://127.0.0.1:9229";
const pages = await (await fetch(`${endpoint}/json`)).json();
const socket = new WebSocket(pages.find((p) => p.type === "page").webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.onopen = resolve;
  socket.onerror = reject;
});
let seq = 0;
async function command(method, params = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("CDP timeout")), 15000);
    const listener = (e) => {
      const m = JSON.parse(e.data);
      if (m.id !== id) return;
      clearTimeout(timer);
      socket.removeEventListener("message", listener);
      if (m.error) reject(Error("CDP command failed"));
      else resolve(m.result);
    };
    socket.addEventListener("message", listener);
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const r = await command("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) throw Error("UI expression failed");
  return r.result?.value;
}
async function waitFor(expression, seconds = 20) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    try {
      const value = await evaluate(expression);
      if (value) return value;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw Error("Pairing QR UI condition failed");
}
try {
  if (
    !(await evaluate(
      "(async()=> (await window.zcode.getPairedDeviceSelf()).inboundPort===47319)()",
    ))
  )
    throw Error("Isolated desktop required");
  if (process.env.FENJUE_E2E_QR_NO_RELOAD === "1") {
    await waitFor('!!document.querySelector("[data-testid=task-settings-button]")');
  } else {
    if (
      !(await evaluate(
        `([...document.querySelectorAll('textarea:not([readonly]):not([disabled]),input:not([readonly]):not([disabled]):not([type=checkbox]):not([type=radio]):not([type=hidden]),[contenteditable=true]')].every(e=>!(e.value??e.innerText??'').trim()))`,
      ))
    )
      throw Error("Unsaved UI input; refusing reload");
    await evaluate("window.__pairingQrReloadMarker=true");
    await command("Page.reload");
    // reload返回时旧DOM可能尚在；等待新上下文，不能点击已销毁的旧页。
    await waitFor(`(()=>{
      if(window.__pairingQrReloadMarker)return false;
      const buttons=[...document.querySelectorAll('button')];
      buttons.find(b=>b.innerText.trim()==='使用 API key')?.click();
      buttons.find(b=>b.innerText.trim()==='暂时跳过')?.click();
      return !!document.querySelector('[data-testid=task-settings-button]');
    })()`);
  }
  await evaluate('document.querySelector("[data-testid=task-settings-button]").click()');
  await waitFor(
    `(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='远程设备'||b.innerText.trim()==='Remote devices');if(!b)return false;b.click();return true;})()`,
  );
  await waitFor('!!document.querySelector("[data-testid=paired-code-generate]")');
  await evaluate('document.querySelector("[data-testid=paired-code-generate]").click()');
  await waitFor(
    '/^ZP[23]-/.test(document.querySelector("[data-testid=paired-code-value]")?.value ?? "")',
  );
  const result = await waitFor(
    `(()=>{const code=document.querySelector('[data-testid=paired-code-value]')?.value;const image=document.querySelector('[data-testid=paired-code-qr]');return code&&image?.src.startsWith('data:image/png;base64,')?{code,src:image.src}:null;})()`,
    10,
  );
  const info = JSON.parse(Buffer.from(result.code.slice(4), "base64url").toString());
  if (info.v === 2 && info.expiresAt <= Date.now()) throw Error("QR code expired");
  const output = process.env.FENJUE_E2E_QR_FIXTURE_DIR;
  if (output) {
    await mkdir(output, { recursive: true, mode: 0o700 });
    await writeFile(`${output}/pairing.png`, Buffer.from(result.src.split(",")[1], "base64"), {
      mode: 0o600,
    });
    await writeFile(
      `${output}/expected.json`,
      JSON.stringify({
        sha256: createHash("sha256").update(result.code).digest("hex"),
        expiresAt: info.expiresAt,
      }) + "\n",
      { mode: 0o600 },
    );
  }
  console.log("Desktop pairing QR ready; same generated code, valid expiry");
} finally {
  socket.close();
}
