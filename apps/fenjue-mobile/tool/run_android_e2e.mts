import { writeFile, rm } from "node:fs/promises";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
const pages = await (
  await fetch(`${process.env.FENJUE_E2E_CDP_URL ?? "http://127.0.0.1:9229"}/json`)
).json();
const page = pages.find((p: any) => p.type === "page");
const cdp = new WebSocket(page.webSocketDebuggerUrl);
await new Promise<void>((resolve, reject) => {
  cdp.onopen = () => resolve();
  cdp.onerror = reject;
});
let seq = 0;
async function evaluate(expression: string): Promise<any> {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP timeout")), 15000);
    const listener = (event: MessageEvent) => {
      const response = JSON.parse(String(event.data));
      if (response.id !== id) return;
      clearTimeout(timer);
      cdp.removeEventListener("message", listener);
      if (response.result?.exceptionDetails)
        reject(new Error(JSON.stringify(response.result.exceptionDetails)));
      else resolve(response.result?.result?.value);
    };
    cdp.addEventListener("message", listener);
    cdp.send(
      JSON.stringify({
        id,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      }),
    );
  });
}

const defines = "/Volumes/data/.fenjue-mobile-build/android-e2e-defines.json";
const driverToken = randomBytes(32).toString("hex");
const runFile = promisify(execFile);
const chain = `FJ_${driverToken.slice(0, 8)}`;
let chainCreated = false;
let outputLinked = false;
let inputLinked = false;
async function iptables(...args: string[]) {
  return runFile("/Users/ptteng/Library/Android/sdk/platform-tools/adb", [
    "-s",
    "emulator-5556",
    "shell",
    "iptables",
    ...args,
  ]);
}
async function restoreNetwork() {
  if (inputLinked) {
    await iptables("-D", "INPUT", "-j", chain);
    inputLinked = false;
  }
  if (outputLinked) {
    await iptables("-D", "OUTPUT", "-j", chain);
    outputLinked = false;
  }
  if (chainCreated) {
    await iptables("-F", chain);
    await iptables("-X", chain);
    chainCreated = false;
  }
}
const driver = createServer(async (request, response) => {
  if (
    request.method !== "POST" ||
    ![
      "/revoke",
      "/network/drop",
      "/network/drop-inbound",
      "/network/status",
      "/network/restore",
    ].includes(request.url ?? "") ||
    request.headers["x-test-token"] !== driverToken
  ) {
    response.writeHead(403).end();
    return;
  }
  try {
    if (request.url === "/network/status") {
      if (!chainCreated) throw Error("No active test chain");
      const result = await iptables("-L", chain, "-v", "-n", "-x");
      const droppedPackets = result.stdout
        .split("\n")
        .filter((line) => /\bDROP\b/.test(line))
        .reduce((sum, line) => sum + Number(line.trim().split(/\s+/)[0]), 0);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ droppedPackets }));
      return;
    }
    if (request.url === "/network/drop" || request.url === "/network/drop-inbound") {
      const inboundOnly = request.url === "/network/drop-inbound";
      if (
        inboundOnly
          ? process.env.FENJUE_E2E_RECONCILE_ONLY !== "1"
          : process.env.FENJUE_E2E_NETWORK_ONLY !== "1" &&
            process.env.FENJUE_E2E_FAILOVER_ONLY !== "1"
      )
        throw Error("Matching network case required");
      await iptables("-N", chain);
      chainCreated = true;
      await iptables("-A", chain, "-p", "tcp", "--dport", "47319", "-j", "DROP");
      await iptables("-A", chain, "-p", "tcp", "--sport", "47319", "-j", "DROP");
      if (!inboundOnly) {
        await iptables("-I", "OUTPUT", "1", "-j", chain);
        outputLinked = true;
      }
      await iptables("-I", "INPUT", "1", "-j", chain);
      inputLinked = true;
    } else if (request.url === "/network/restore") {
      await restoreNetwork();
    } else
      await evaluate(`(async()=>{
      if(!window.__androidE2EDevice) throw Error('no temporary device');
      await window.zcode.removePairedDevice({deviceId:window.__androidE2EDevice});
    })()`);
    response.writeHead(200).end();
  } catch {
    response.writeHead(500).end();
  }
});
await new Promise<void>((resolve, reject) => {
  driver.once("error", reject);
  driver.listen(0, "127.0.0.1", resolve);
});
const driverPort = (driver.address() as { port: number }).port;
try {
  // 隔离开发实例重启可能回到欢迎页；只走产品已有的API key“暂时跳过”，不伪造登录态。
  const needsSetup = await evaluate(`(async()=>{
    const self=await window.zcode.getPairedDeviceSelf();
    if(self.inboundPort!==47319)throw Error('E2E requires isolated desktop');
    const button=[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='使用 API key');
    button?.click(); return !!button;
  })()`);
  if (needsSetup) {
    let prepared = false;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      prepared = await evaluate(`(()=>{
        const button=[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='暂时跳过');
        button?.click();return !!document.querySelector('[data-testid="sidebar"]');
      })()`);
      if (prepared) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!prepared) throw Error("Isolated desktop workspace not ready");
  }
  const relayOnly = process.env.FENJUE_E2E_RELAY_ONLY === "1";
  const failoverOnly = process.env.FENJUE_E2E_FAILOVER_ONLY === "1";
  const reconcileOnly = process.env.FENJUE_E2E_RECONCILE_ONLY === "1";
  const attachmentOnly = process.env.FENJUE_E2E_ATTACHMENT_ONLY === "1";
  if (
    attachmentOnly &&
    (relayOnly || failoverOnly || reconcileOnly || process.env.FENJUE_E2E_NETWORK_ONLY === "1" ||
      process.env.FENJUE_E2E_REVOKE_ONLY === "1" || process.env.FENJUE_E2E_STORAGE_ONLY === "1" ||
      process.env.FENJUE_E2E_STABILITY_ONLY === "1")
  ) {
    throw Error("Attachment E2E must run as a standalone scenario");
  }
  if ((reconcileOnly || failoverOnly) && relayOnly)
    throw Error("Reconciliation and failover cases must begin on isolated LAN");
  const relayUrl = process.env.FENJUE_E2E_RELAY_URL?.trim() ?? "";
  if (relayOnly || failoverOnly) {
    if (new URL(relayUrl).protocol !== "wss:") throw Error("Trusted WSS endpoint required");
    const configured = await evaluate(
      `window.zcode.setPairedDeviceRelayUrl(${JSON.stringify({ url: relayUrl })})`,
    );
    if (!configured.success) throw Error("Isolated relay configuration failed");
    let online = false;
    const until = Date.now() + 20000;
    while (Date.now() < until) {
      online = await evaluate(
        "(async()=> (await window.zcode.getPairedDeviceSelf()).relayOnline)()",
      );
      if (online) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!online) throw Error("Isolated desktop WSS not online");
  }
  const result = await evaluate(`(async()=>{
  const self=await window.zcode.getPairedDeviceSelf();
  if(self.inboundPort!==47319)throw Error('E2E requires isolated desktop');
  window.__androidE2EDispose?.();
  const code=await window.zcode.createPairedDevicePairingCode();
  const expectedToken=(()=>{const p=JSON.parse(atob(code.code.slice(4).replace(/-/g,'+').replace(/_/g,'/')));return p.v===3?p.token:p.lan.token})();
  window.__androidE2EDispose=window.zcode.onPairedDevicePairingRequested(r=>{
    if(r.requester.displayName==='Android E2E' && r.pairingToken===expectedToken) {
      window.__androidE2EDevice=r.requester.deviceId;
      void window.zcode.resolvePairedDevicePairing({pairRequestId:r.pairRequestId,accept:true});
    }
  });
  return code;
 })()`);
  let pairingCode = result.code;
  if (relayOnly) {
    const code = JSON.parse(Buffer.from(pairingCode.slice(4), "base64url").toString("utf8"));
    if (!code.relayCode) throw Error("Real relay pairing code missing");
    code.lan.hosts = ["127.0.0.1"];
    code.lan.port = 1;
    pairingCode = "ZP2-" + Buffer.from(JSON.stringify(code), "utf8").toString("base64url");
  }
  await writeFile(
    defines,
    JSON.stringify({
      FENJUE_E2E_PAIRING_CODE: pairingCode,
      FENJUE_E2E_RELAY_ONLY: relayOnly,
      FENJUE_E2E_RELAY_URL: relayUrl,
      FENJUE_E2E_DRIVER_URL: `http://10.0.2.2:${driverPort}`,
      FENJUE_E2E_DRIVER_TOKEN: driverToken,
      FENJUE_E2E_REVOKE_ONLY: process.env.FENJUE_E2E_REVOKE_ONLY === "1",
      FENJUE_E2E_NETWORK_ONLY: process.env.FENJUE_E2E_NETWORK_ONLY === "1",
      FENJUE_E2E_STABILITY_ONLY: process.env.FENJUE_E2E_STABILITY_ONLY === "1",
      FENJUE_E2E_RECONCILE_ONLY: reconcileOnly,
      FENJUE_E2E_FAILOVER_ONLY: failoverOnly,
      FENJUE_E2E_STORAGE_ONLY: process.env.FENJUE_E2E_STORAGE_ONLY === "1",
      FENJUE_E2E_ATTACHMENT_ONLY: attachmentOnly,
    }),
    {
      mode: 0o600,
    },
  );
  const child = spawn(
    "flutter",
    [
      "test",
      "integration_test/paired_remote_e2e.dart",
      "-d",
      "emulator-5556",
      "--dart-define-from-file=" + defines,
    ],
    { cwd: new URL("../", import.meta.url), stdio: "inherit" },
  );
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  if (code !== 0) throw Error("Android E2E failed: " + code);
} finally {
  await restoreNetwork();
  await evaluate(`(async()=>{
   window.__androidE2EDispose?.();
   if(window.__androidE2EDevice) {
     await window.zcode.removePairedDevice({deviceId:window.__androidE2EDevice});
     delete window.__androidE2EDevice;
   }
 })()`).catch(() => {});
  await rm(defines, { force: true });
  await new Promise<void>((resolve, reject) =>
    driver.close((error) => (error ? reject(error) : resolve())),
  );
  cdp.close();
}
