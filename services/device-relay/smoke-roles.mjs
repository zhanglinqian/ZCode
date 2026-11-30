// 中继冒烟测试：两个模拟设备完成 鉴权 → 短配对码 → 配对申请/批准 → 字节流互转 → 断线通知。
// 用法：node smoke-test.mjs ws://127.0.0.1:48731/v1/ws
import { WebSocket } from "ws";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";

const url = process.argv[2];
const mk = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  return {
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: der.toString("base64"),
    deviceId: der.subarray(der.length - 32).toString("hex"),
  };
};
const join = (...parts) => parts.join("\n");
const signWith = (pem, message) => sign(null, Buffer.from(message), pem).toString("base64");
const assert = (cond, message) => {
  if (!cond) throw new Error("ASSERT: " + message);
  console.log("ok -", message);
};
const waiters = [];
class Device {
  constructor(identity, name) {
    this.identity = identity;
    this.name = name;
    this.queue = [];
    this.ws = new WebSocket(url);
    this.opened = new Promise((r) => this.ws.once("open", r));
    this.ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      const waiter = waiters.find((w) => w.device === this && w.match(msg));
      if (waiter) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(msg);
      } else this.queue.push(msg);
    });
  }
  next(match, timeoutMs = 5000) {
    const idx = this.queue.findIndex(match);
    if (idx >= 0) return Promise.resolve(this.queue.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { device: this, match, resolve };
      waiters.push(waiter);
      setTimeout(() => reject(new Error("timeout waiting in " + this.name)), timeoutMs);
    });
  }
  send(msg) {
    this.ws.send(JSON.stringify(msg));
  }
  async auth(role = "main") {
    await this.opened;
    const nonce = randomBytes(16).toString("base64");
    const timestamp = Date.now();
    this.send({
      type: "auth",
      deviceId: this.identity.deviceId,
      role,
      nonce,
      timestamp,
      signature: signWith(
        this.identity.privateKey,
        join("zcode-paired-relay-auth/v1", this.identity.deviceId, nonce, String(timestamp)),
      ),
      device: {
        displayName: this.name,
        platform: "linux",
        appVersion: "test",
        publicKey: this.identity.publicKey,
      },
    });
    return this.next((m) => m.type === "auth_ack" || m.type === "error");
  }
}

const a = new Device(mk(), "A");
const b = new Device(mk(), "B");
assert((await a.auth()).type === "auth_ack", "A(main) 鉴权通过");
assert((await b.auth()).type === "auth_ack", "B(main) 鉴权通过");
// A 的 host 角色连接：同一设备身份，不同角色
const aHost = new Device(a.identity, "A-host");
await aHost.opened;
{
  const nonce = randomBytes(16).toString("base64");
  const timestamp = Date.now();
  aHost.send({
    type: "auth",
    deviceId: a.identity.deviceId,
    role: "host",
    nonce,
    timestamp,
    signature: signWith(
      a.identity.privateKey,
      join("zcode-paired-relay-auth/v1", a.identity.deviceId, nonce, String(timestamp)),
    ),
  });
  assert(
    (await aHost.next((m) => m.type === "auth_ack")).type === "auth_ack",
    "同一设备的 host 角色上线",
  );
  await new Promise((r) => setTimeout(r, 500));
  assert(
    a.ws.readyState === WebSocket.OPEN && !a.queue.some((m) => m.type === "error"),
    "main 连接没有被 host 连接顶掉",
  );
}
b.send({ type: "pair-code-create", requestId: "code-9" });
const code = await b.next((m) => m.type === "pair-code");
const requester = {
  deviceId: a.identity.deviceId,
  displayName: "A",
  platform: "linux",
  appVersion: "test",
  publicKey: a.identity.publicKey,
};
aHost.send({
  type: "pair-request",
  requestId: "r9",
  code: code.code,
  request: {
    pairRequestId: "pair-9",
    requester,
    requestedAt: Date.now(),
    signature: signWith(
      a.identity.privateKey,
      join(
        "zcode-paired-pair/v1",
        requester.deviceId,
        requester.displayName,
        requester.platform,
        requester.appVersion,
        requester.publicKey,
      ),
    ),
  },
});
await b.next((m) => m.type === "pair-incoming");
b.send({
  type: "pair-resolve",
  pairRequestId: "pair-9",
  accept: true,
  device: {
    deviceId: b.identity.deviceId,
    displayName: "B",
    platform: "linux",
    appVersion: "test",
    publicKey: b.identity.publicKey,
    pairedAt: Date.now(),
  },
});
await aHost.next((m) => m.type === "pair-result" && m.outcome === "accepted");
const streamId = "44444444-4444-4444-8444-444444444444";
aHost.send({ type: "stream-open", streamId, targetDeviceId: b.identity.deviceId });
assert(
  (await b.next((m) => m.type === "stream-open")).sourceDeviceId === a.identity.deviceId,
  "host 角色发起的流投递到对端 main 连接",
);
const payload = Buffer.from("role-check 你好".repeat(3000)).toString("base64");
aHost.send({ type: "stream-frame", streamId, data: payload });
assert((await b.next((m) => m.type === "stream-frame")).data === payload, "host→main 字节流转发");
b.send({ type: "stream-frame", streamId, data: Buffer.from("back").toString("base64") });
assert(
  (await aHost.next((m) => m.type === "stream-frame")).data ===
    Buffer.from("back").toString("base64"),
  "main→host 字节流回传",
);

// 回归：main 连接换代不能让它的旧 disconnect 清掉健康 host 连接的流。
const aMainReplacement = new Device(a.identity, "A-main-replacement");
const oldMainClosed = new Promise((resolve) => a.ws.once("close", resolve));
assert((await aMainReplacement.auth()).type === "auth_ack", "main 角色连接换代通过");
await oldMainClosed;
const afterReplacement = Buffer.from("stream survives unrelated role replacement").toString(
  "base64",
);
aHost.send({ type: "stream-frame", streamId, data: afterReplacement });
assert(
  (await b.next((m) => m.type === "stream-frame" && m.streamId === streamId)).data ===
    afterReplacement,
  "另一角色换代后原 host 流仍可转发",
);
b.send({ type: "stream-frame", streamId, data: afterReplacement });
assert(
  (await aHost.next((m) => m.type === "stream-frame" && m.streamId === streamId)).data ===
    afterReplacement,
  "另一角色换代后原流回复仍到创建它的连接",
);

// pair-sync：局域网配对的设备不经中继配对，两侧都声明后中继才登记配对关系。
const c = new Device(mk(), "C");
const d = new Device(mk(), "D");
assert((await c.auth()).type === "auth_ack", "C(main) 鉴权通过");
assert((await d.auth()).type === "auth_ack", "D(main) 鉴权通过");
const syncStream = "55555555-5555-4555-8555-555555555555";
const openSyncStream = async () => {
  c.send({ type: "stream-open", streamId: syncStream, targetDeviceId: d.identity.deviceId });
  return c.next((m) => m.type === "error" && m.error.requestId === syncStream, 3000);
};
assert(
  (await openSyncStream()).error.code === "NOT_PAIRED",
  "未声明的两台设备不能建流（NOT_PAIRED）",
);
c.send({ type: "pair-sync", targetDeviceId: d.identity.deviceId });
assert((await openSyncStream()).error.code === "NOT_PAIRED", "只有一侧声明时不登记配对关系");
d.send({ type: "pair-sync", targetDeviceId: c.identity.deviceId });
// 声明与开流走两条连接，服务端处理顺序不保证；等声明落地后再开流。
await new Promise((r) => setTimeout(r, 500));
c.send({ type: "stream-open", streamId: syncStream, targetDeviceId: d.identity.deviceId });
assert(
  (await d.next((m) => m.type === "stream-open")).sourceDeviceId === c.identity.deviceId,
  "两侧都声明后放行字节流",
);
d.send({ type: "revoke", targetDeviceId: c.identity.deviceId });
assert(
  (await c.next((m) => m.type === "revoked")).byDeviceId === d.identity.deviceId,
  "撤销后通知对端",
);
assert((await openSyncStream()).error.code === "NOT_PAIRED", "撤销后不能再建流");
c.send({ type: "pair-sync", targetDeviceId: d.identity.deviceId });
assert(
  (await openSyncStream()).error.code === "NOT_PAIRED",
  "撤销会清掉声明，单侧重新声明不恢复配对",
);

aHost.ws.terminate();
a.ws.terminate();
aMainReplacement.ws.terminate();
b.ws.terminate();
console.log("ROLES PASSED");
process.exit(0);
