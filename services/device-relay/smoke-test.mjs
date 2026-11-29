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
  async auth() {
    await this.opened;
    const nonce = randomBytes(16).toString("base64");
    const timestamp = Date.now();
    this.send({
      type: "auth",
      deviceId: this.identity.deviceId,
      role: "main",
      nonce,
      timestamp,
      signature: signWith(this.identity.privateKey, join("zcode-paired-relay-auth/v1", this.identity.deviceId, nonce, String(timestamp))),
      device: { displayName: this.name, platform: "linux", appVersion: "test", publicKey: this.identity.publicKey },
    });
    return this.next((m) => m.type === "auth_ack" || m.type === "error");
  }
}

const a = new Device(mk(), "A");
const b = new Device(mk(), "B");
assert((await a.auth()).type === "auth_ack", "A 鉴权通过");
assert((await b.auth()).type === "auth_ack", "B 鉴权通过");

// 错误签名必须被拒
const rogue = new Device(mk(), "Rogue");
await rogue.opened;
{
  const timestamp = Date.now();
  rogue.send({ type: "auth", deviceId: rogue.identity.deviceId, nonce: randomBytes(16).toString("base64"), timestamp, signature: signWith(rogue.identity.privateKey, "wrong"), device: { displayName: "x", platform: "linux", appVersion: "t", publicKey: rogue.identity.publicKey } });
  const reply = await rogue.next((m) => m.type === "error");
  assert(reply.error.code === "AUTH_FAILED", "伪造签名的鉴权被拒绝");
  rogue.ws.terminate();
}

// 未配对时不能开流
a.send({ type: "stream-open", streamId: "11111111-1111-4111-8111-111111111111", targetDeviceId: b.identity.deviceId });
assert((await a.next((m) => m.type === "error")).error.code === "NOT_PAIRED", "未配对的设备不能建立字节流");

// 短配对码 + 配对申请
b.send({ type: "pair-code-create", requestId: "code-1" });
const codeMsg = await b.next((m) => m.type === "pair-code");
assert(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$/.test(codeMsg.code), "短配对码格式正确");
const requester = { deviceId: a.identity.deviceId, displayName: "A", platform: "linux", appVersion: "test", publicKey: a.identity.publicKey };
const request = { pairRequestId: "pair-1", requester, requestedAt: Date.now(), signature: signWith(a.identity.privateKey, join("zcode-paired-pair/v1", requester.deviceId, requester.displayName, requester.platform, requester.appVersion, requester.publicKey)) };
a.send({ type: "pair-request", requestId: "pair-1", code: codeMsg.code, request });
const incoming = await b.next((m) => m.type === "pair-incoming");
assert(incoming.pairRequestId === "pair-1" && incoming.request.requester.deviceId === a.identity.deviceId, "配对申请转交到目标设备");
assert((await a.next((m) => m.type === "pair-result")).outcome === "delivered", "发起方收到已转交");
a.send({ type: "pair-request", requestId: "pair-2", code: codeMsg.code, request: { ...request, pairRequestId: "pair-2" } });
assert((await a.next((m) => m.type === "error")).error.code === "PAIR_CODE_INVALID", "同一枚短码不能重复使用");
const selfRecord = { deviceId: b.identity.deviceId, displayName: "B", platform: "linux", appVersion: "test", publicKey: b.identity.publicKey, pairedAt: Date.now() };
b.send({ type: "pair-resolve", pairRequestId: "pair-1", accept: true, device: selfRecord });
const accepted = await a.next((m) => m.type === "pair-result" && m.outcome === "accepted");
assert(accepted.peer.deviceId === b.identity.deviceId, "发起方收到对端设备记录");

// 字节流互转
const streamId = "22222222-2222-4222-8222-222222222222";
a.send({ type: "stream-open", streamId, targetDeviceId: b.identity.deviceId });
const opened = await b.next((m) => m.type === "stream-open");
assert(opened.streamId === streamId && opened.sourceDeviceId === a.identity.deviceId, "目标设备收到开流请求");
const payload = Buffer.from("hello over relay 你好".repeat(4000)).toString("base64");
a.send({ type: "stream-frame", streamId, data: payload });
const frame = await b.next((m) => m.type === "stream-frame");
assert(frame.data === payload && Buffer.from(frame.data, "base64").length > 80000, "字节流按原样转发");
b.send({ type: "stream-close", streamId });
assert((await a.next((m) => m.type === "stream-close")).streamId === streamId, "关流通知对端");

// 撤销：配对关系被删除，对方收到通知，之后不能再建流
a.send({ type: "revoke", targetDeviceId: b.identity.deviceId });
const revoked = await b.next((m) => m.type === "revoked");
assert(revoked.byDeviceId === a.identity.deviceId, "对端收到撤销通知");
a.send({ type: "stream-open", streamId: "33333333-3333-4333-8333-333333333333", targetDeviceId: b.identity.deviceId });
assert((await a.next((m) => m.type === "error")).error.code === "NOT_PAIRED", "撤销后不能再建立字节流");

// 断线通知只在仍有配对关系时发送：用另一对设备验证。
const c = new Device(mk(), "C");
const d = new Device(mk(), "D");
assert((await c.auth()).type === "auth_ack" && (await d.auth()).type === "auth_ack", "C/D 鉴权通过");
d.send({ type: "pair-code-create", requestId: "code-2" });
const code2 = await d.next((m) => m.type === "pair-code");
const reqC = { deviceId: c.identity.deviceId, displayName: "C", platform: "linux", appVersion: "test", publicKey: c.identity.publicKey };
c.send({ type: "pair-request", requestId: "r3", code: code2.code, request: { pairRequestId: "pair-3", requester: reqC, requestedAt: Date.now(), signature: signWith(c.identity.privateKey, join("zcode-paired-pair/v1", reqC.deviceId, reqC.displayName, reqC.platform, reqC.appVersion, reqC.publicKey)) } });
await d.next((m) => m.type === "pair-incoming");
d.send({ type: "pair-resolve", pairRequestId: "pair-3", accept: true, device: { deviceId: d.identity.deviceId, displayName: "D", platform: "linux", appVersion: "test", publicKey: d.identity.publicKey, pairedAt: Date.now() } });
await c.next((m) => m.type === "pair-result" && m.outcome === "accepted");
d.ws.terminate();
const presence = await c.next((m) => m.type === "presence" && m.online === false, 8000);
assert(presence.deviceId === d.identity.deviceId, "对端断线后收到离线通知");
c.ws.terminate();
a.ws.terminate();
console.log("ALL PASSED");
process.exit(0);
