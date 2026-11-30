// 双端真机运行时回归；两端须已配对、互相连接。切回本机不释放后台连接，也不应让验收失败。
// 用法：node <本文件> <Mac CDP端口> <Windows转发CDP端口> [观察秒数=20]
// 或在每台设备本地独立运行：node <本文件> --local <本机CDP端口> [观察秒数=20]
// 临时探针只计数真实 RPC，不创建业务状态；不向模型发送消息，不使用 connectRemote 幂等缓存。
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";

const localOnly = process.argv[2] === "--local";
const ports = (localOnly ? process.argv.slice(3, 4) : process.argv.slice(2, 4)).map(Number);
const seconds = Number(process.argv[4] ?? 20);
assert.equal(ports.length, localOnly ? 1 : 2);
assert(ports.every(Number.isInteger) && seconds > 0);

async function connect(port) {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find((item) => item.type === "page" && !item.url.includes("devtools"));
  assert(page, `No renderer on ${port}`);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let id = 0;
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };
  return {
    close: () => socket.close(),
    async evaluate(expression) {
      const requestId = ++id;
      const timer = setTimeout(() => pending.get(requestId)?.({ error: "CDP timeout" }), 45_000);
      try {
        const result = new Promise((resolve) => pending.set(requestId, resolve));
        socket.send(
          JSON.stringify({
            id: requestId,
            method: "Runtime.evaluate",
            params: {
              expression,
              awaitPromise: true,
              returnByValue: true,
            },
          }),
        );
        const response = await result;
        assert(!response.error && !response.result?.exceptionDetails, JSON.stringify(response));
        return response.result.result.value;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// 生产包不开放 __testActions；诊断端口下遍历实际挂载的 Provider，给真实服务装可撤销计数器。
function installProbe() {
  window.__pairedStabilityProbe?.dispose();
  const probe = { metadataCalls: 0, projectEvents: 0, accessors: [], restores: [] };
  const element = document.querySelector("#root")?.firstElementChild;
  const key = Object.keys(element ?? {}).find((name) => name.startsWith("__reactFiber$"));
  if (!key) throw new Error("Mounted React tree unavailable");
  let root = element[key];
  while (root.return) root = root.return;
  const queue = [root];
  const seen = new Set();
  const accessors = [];
  while (queue.length) {
    const fiber = queue.pop();
    if (fiber.child) queue.push(fiber.child);
    if (fiber.sibling) queue.push(fiber.sibling);
    const candidates = [fiber.memoizedProps?.services, fiber.memoizedProps?.value];
    // base services 由 Zustand 提供，当前 workspace 的 Provider 可能是混合 accessor；
    // 同时读取真实 hook snapshot，不能把当前会话的目录误当成本机目录。
    let hook = fiber.memoizedState;
    while (hook) {
      candidates.push(hook.memoizedState);
      candidates.push(hook.memoizedState?.current?.value);
      if (Array.isArray(hook.memoizedState?.[1])) candidates.push(...hook.memoizedState[1]);
      const memo = hook.memoizedState;
      if (
        typeof memo?.[0] === "function" &&
        memo[0].toString().includes("listPairedDevices") &&
        memo[0].toString().includes(".saveHost") &&
        typeof memo[1]?.[1]?.remoteProjectService === "object"
      )
        probe.baseServices = memo[1][1];
      hook = hook.next;
    }
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object" || seen.has(candidate)) continue;
      if (
        typeof candidate.systemService !== "object" ||
        typeof candidate.zcodeTaskService !== "object"
      )
        continue;
      seen.add(candidate);
      accessors.push(candidate);
    }
  }
  for (const accessor of accessors) {
    probe.accessors.push(accessor);
    const subscription = accessor.broadcastService.onMessage((event) => {
      if (event.channel === "state:projects") probe.projectEvents++;
    });
    probe.restores.push(() => subscription.dispose());
  }
  // 在真实 MessagePort 出站处计数，避免 hook 已捕获的服务引用绕过探针；只识别 RPC 方法名，不保存载荷。
  const originalPost = MessagePort.prototype.postMessage;
  const decoder = new TextDecoder();
  MessagePort.prototype.postMessage = function (message, ...args) {
    const bytes =
      message instanceof Uint8Array
        ? message
        : message instanceof ArrayBuffer
          ? new Uint8Array(message)
          : null;
    if (bytes) {
      const wire = decoder.decode(bytes);
      if (wire.includes("zcode-task") && wire.includes("getTaskMeta")) probe.metadataCalls++;
    }
    return Reflect.apply(originalPost, this, [message, ...args]);
  };
  probe.restores.push(() => {
    MessagePort.prototype.postMessage = originalPost;
  });
  probe.dispose = () => {
    for (const restore of probe.restores) restore();
  };
  probe.readPeer = async () => {
    const [peer] = await window.zcode.listPairedDevices();
    if (!peer) throw new Error("No paired peer");
    const base = probe.baseServices;
    if (!base) throw new Error("Paired switcher base services unavailable");
    const directoryServices = base.windowProjectDirectory ?? base;
    const directory = await directoryServices.remoteProjectService.readDirectory();
    const host = directory.hosts.find((item) => {
      if (item.target?.kind !== "server") return false;
      const target = new URL(item.target.url);
      return target.protocol === "paired-device:" && target.username === peer.deviceId;
    });
    if (host?.connectionStatus !== "online")
      throw new Error("Peer physical connection is not online");
    const tree = await directoryServices.projectService.readTree({ hostId: host.id });
    const peerSelected =
      document.querySelector('[data-testid="paired-devices-open"]')?.dataset.selectedDeviceId ===
      peer.deviceId;
    const notice = document.querySelector('[data-testid="paired-device-connection-notice"]');
    if (peerSelected && notice)
      throw new Error(`Peer RPC works but sidebar is ${notice.dataset.connectionStatus}`);
    return {
      rpcReady: true,
      platform: peer.platform,
      peerSelected,
      projects: tree.projects.length,
      tasks: tree.tasks.length,
    };
  };
  window.__pairedStabilityProbe = probe;
  return { serviceProviders: probe.accessors.length };
}

const clients = await Promise.all(ports.map(connect));
const snapshots = [];
try {
  for (const client of clients) {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      await client.evaluate(`(${installProbe})()`);
      try {
        await client.evaluate("window.__pairedStabilityProbe.readPeer()");
        ready = true;
        break;
      } catch (error) {
        if (!String(error).includes("Peer RPC accessor unavailable")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    assert(ready, "Peer attachment did not become ready within 30 seconds");
  }
  console.log(
    "PEERS_BEFORE",
    JSON.stringify(
      await Promise.all(
        clients.map((client) => client.evaluate("window.__pairedStabilityProbe.readPeer()")),
      ),
    ),
  );
  // 单个真实失效事件足以触发修复前的双向广播回环。
  await clients[0].evaluate(
    `window.__pairedStabilityProbe.accessors[0].broadcastService.send({channel:"state:projects",payload:{}})`,
  );
  const started = Date.now();
  while (Date.now() - started < seconds * 1000) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(5000, seconds * 1000)));
    const samples = await Promise.all(
      clients.map((client) =>
        client.evaluate(`({
      metadataCalls:window.__pairedStabilityProbe.metadataCalls,
      projectEvents:window.__pairedStabilityProbe.projectEvents,
      reconnecting:document.body.innerText.includes("连接恢复后可以继续操作"),
      sidebarNotice:document.querySelector('[data-testid="paired-device-connection-notice"]')?.dataset.connectionStatus??null
    })`),
      ),
    );
    snapshots.push({ elapsedMs: Date.now() - started, samples });
    console.log(JSON.stringify(snapshots.at(-1)));
    for (const sample of samples) {
      assert(sample.metadataCalls <= 64, `Metadata request storm: ${sample.metadataCalls}`);
      assert(sample.projectEvents <= 32, `Project broadcast loop: ${sample.projectEvents}`);
      assert(!sample.reconnecting, "Renderer entered reconnecting state");
      assert.equal(sample.sidebarNotice, null, "Sidebar retained a stale connection state");
    }
  }
  console.log(
    "PEERS_AFTER",
    JSON.stringify(
      await Promise.all(
        clients.map((client) => client.evaluate("window.__pairedStabilityProbe.readPeer()")),
      ),
    ),
  );
  console.log("PAIRED STABILITY PASSED");
} finally {
  if (process.env.PAIRED_STABILITY_EVIDENCE)
    await writeFile(process.env.PAIRED_STABILITY_EVIDENCE, JSON.stringify(snapshots, null, 2));
  for (const client of clients) {
    await client
      .evaluate(
        "(() => { window.__pairedStabilityProbe?.dispose(); delete window.__pairedStabilityProbe; return true; })()",
      )
      .catch(() => {});
    client.close();
  }
}
