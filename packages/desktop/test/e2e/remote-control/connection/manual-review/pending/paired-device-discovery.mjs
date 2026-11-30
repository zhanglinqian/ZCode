// 双端 Main 的真实发现投影：不创建/撤销配对，不发送模型消息。
import assert from "node:assert/strict";
import { connect } from "node:net";
async function read(port) {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find((p) => p.type === "page" && !p.url.includes("devtools"));
  assert(page);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  try {
    return await new Promise((r, j) => {
      const timer = setTimeout(() => j(Error("CDP timeout")), 10000);
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.id !== 1) return;
        clearTimeout(timer);
        if (m.result?.exceptionDetails) j(Error("Discovery IPC failed"));
        else r(m.result?.result?.value);
      };
      ws.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: {
            expression:
              "(async()=>({self:await window.zcode.getPairedDeviceSelf(),found:await window.zcode.listDiscoveredPairedDevices()}))()",
            awaitPromise: true,
            returnByValue: true,
          },
        }),
      );
    });
  } finally {
    ws.close();
  }
}
const ports = process.argv.slice(2, 4).map(Number);
assert.equal(ports.length, 2);
let peers;
for (let i = 0; i < 30; i++) {
  peers = await Promise.all(ports.map(read));
  if (peers.every((p, i) => p.found.some((d) => d.deviceId === peers[1 - i].self.deviceId))) break;
  await new Promise((r) => setTimeout(r, 1000));
}
for (const [i, p] of peers.entries()) {
  const target = p.found.find((d) => d.deviceId === peers[1 - i].self.deviceId);
  assert(target, `Peer not discovered on ${ports[i]}`);
  await new Promise((r, j) => {
    const s = connect({ host: target.host, port: target.port });
    s.setTimeout(3000, () => s.destroy(Error("LAN TCP timeout")));
    s.once("connect", () => {
      s.destroy();
      r();
    });
    s.once("error", j);
  });
}
console.log("PASS both Main discovery lists contain the peer; advertised LAN endpoints accept TCP");
