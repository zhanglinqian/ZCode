import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const chunkModule = new URL("./sctp/src/chunk.js", import.meta.resolve("werift"));
const { AbortChunk, DataChunk, HeartbeatChunk, SackChunk, parsePacket, serializePacket } = require(fileURLToPath(chunkModule));
const { SCTP } = require(fileURLToPath(new URL("./sctp.js", chunkModule)));

function data(tsn, sequence = 0) {
  const chunk = new DataChunk(3);
  chunk.tsn = tsn;
  chunk.streamId = 0;
  chunk.streamSeqNum = sequence;
  chunk.protocol = 53;
  chunk.userData = Buffer.from([sequence]);
  return chunk;
}

function fixture(t, { enabled = true, initialTsn = 100, maxChunks = 128 } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = [];
  const delivered = [];
  const transport = {
    type: "dtls",
    async send(packet) { sent.push(...parsePacket(packet)[3]); },
  };
  const association = new SCTP(transport);
  association.state = "connected";
  association.remotePort = 5000;
  association.lastReceivedTsn = initialTsn;
  association.onReceive.subscribe((_, __, bytes) => delivered.push(...bytes));
  t.after(() => association.stop());
  if (enabled) association.enableGapAckDelay(5, maxChunks);
  return {
    association, transport, sent, delivered,
    sacks: () => sent.filter((chunk) => chunk.type === 3),
    async receive(...chunks) {
      const packet = serializePacket(5000, 5000, association.localVerificationTag, {
        bytes: Buffer.concat(chunks.map((chunk) => chunk.bytes)),
      });
      await association.handleData(packet);
    },
    async tick(ms) {
      t.mock.timers.tick(ms);
      await Promise.resolve();
    },
  };
}

for (const initialTsn of [100, 0xfffffffe]) {
  test(`发布 SCTP 暂存缺口反馈，补齐后按序交付并立即确认 (${initialTsn})`, async (t) => {
    const { receive, sacks, delivered, tick } = fixture(t, { initialTsn });
    await receive(data((initialTsn + 2) >>> 0, 1), data((initialTsn + 3) >>> 0, 2));
    await tick(4);
    assert.equal(sacks().length, 0);
    await receive(data((initialTsn + 1) >>> 0));
    assert.deepEqual(delivered, [0, 1, 2]);
    assert.deepEqual(sacks().map((sack) => [sack.cumulativeTsn, sack.gaps]), [[(initialTsn + 3) >>> 0, []]]);
    await tick(5);
    assert.equal(sacks().length, 1);
  });
}

test("发布 SCTP 真实缺口到期给出原生 SACK，后续 DATA 不延长期限", async (t) => {
  const { receive, sacks, tick } = fixture(t);
  await receive(data(102, 1));
  await tick(4);
  await receive(data(103, 2));
  assert.equal(sacks().length, 0);
  await tick(1);
  assert.deepEqual(sacks().map((sack) => [sack.cumulativeTsn, sack.gaps]), [[100, [[2, 3]]]]);
});

test("发布 SCTP 计时器回调尚未执行时也遵守缺口等待期限", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { receive, sacks, tick } = fixture(t);
  await receive(data(102, 1));
  now = 6;
  await receive(data(103, 2));
  assert.deepEqual(sacks().map((sack) => sack.gaps), [[[2, 3]]]);
  await tick(5);
  assert.equal(sacks().length, 1);
});

for (const fillGap of [true, false]) {
  test(`发布 SCTP 正常处理反向纯 SACK 并继续原等待（${fillGap ? "补齐" : "到期"}）`, async (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const { association, receive, sacks, tick } = fixture(t, { maxChunks: 2 });
    const reverseSack = new SackChunk();
    reverseSack.cumulativeTsn = association.lastSackedTsn;
    await receive(reverseSack);
    assert.equal(association.gapAckDelay.pending, undefined);

    await receive(data(102, 1));
    const pending = association.gapAckDelay.pending;
    const { timer, deadline } = pending;
    now = 4;
    await tick(4);
    reverseSack.cumulativeTsn = (reverseSack.cumulativeTsn + 1) >>> 0;
    await receive(reverseSack);
    assert.equal(association.lastSackedTsn, reverseSack.cumulativeTsn);
    assert.equal(sacks().length, 0);
    assert.equal(association.gapAckDelay.pending, pending);
    assert.equal(pending.count, 1);
    assert.equal(pending.timer, timer);
    assert.equal(pending.deadline, deadline);

    if (fillGap) await receive(data(101));
    now = 5;
    await tick(1);
    assert.deepEqual(sacks().map((sack) => [sack.cumulativeTsn, sack.gaps]),
      fillGap ? [[102, []]] : [[100, [[2, 2]]]]);
  });
}

for (const mixed of [false, true]) {
  test(`发布 SCTP 对${mixed ? "混合包" : "到期后到达的纯 SACK"}立即反馈缺口`, async (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const { association, receive, sacks, tick } = fixture(t);
    await receive(data(102, 1));
    const reverseSack = new SackChunk();
    reverseSack.cumulativeTsn = association.lastSackedTsn;
    now = mixed ? 4 : 5;
    await receive(reverseSack, ...(mixed ? [data(103, 2)] : []));
    assert.deepEqual(sacks().map((sack) => sack.gaps), [[[2, mixed ? 3 : 2]]]);
    await tick(5);
    assert.equal(sacks().length, 1);
  });
}

test("发布 SCTP 收到对端 ABORT 后取消待发 SACK", async (t) => {
  const { receive, sacks, tick, association } = fixture(t);
  await receive(data(102, 1));
  await receive(new AbortChunk());
  assert.equal(association.state, "closed");
  await tick(5);
  assert.equal(sacks().length, 0);
});

test("发布 SCTP 遇到重复 DATA 或含非首 DATA 的控制包时发送原生反馈", async (t) => {
  const { receive, sacks, sent, tick } = fixture(t);
  await receive(data(102, 1));
  await receive(data(102, 1));
  assert.deepEqual(sacks()[0].duplicates, [102]);
  await receive(new HeartbeatChunk(), data(103, 2));
  assert.ok(sent.some((chunk) => chunk.type === 5));
  assert.deepEqual(sacks()[1].gaps, [[2, 3]]);
  await tick(5);
  assert.equal(sacks().length, 2);
});

for (const sequence of [[230], [102, 104, 101, 105, 106]]) {
  test(`发布 SCTP 超过序号距离或 DATA 数预算立即反馈 (${sequence})`, async (t) => {
    const { receive, sacks, tick } = fixture(t, { maxChunks: 4 });
    for (const tsn of sequence) await receive(data(tsn, 1));
    assert.equal(sacks().length, 1);
    await tick(5);
    assert.equal(sacks().length, 1);
  });
}

test("发布 SCTP 异步发送 SACK 期间保留新反馈，并在关闭时取消待发计时", async (t) => {
  const { association, receive, sacks, transport, tick } = fixture(t);
  const send = transport.send;
  const pending = Promise.withResolvers();
  transport.send = async (packet) => {
    await send(packet);
    if (sacks().length === 1) await pending.promise;
  };
  const first = receive(data(101));
  try {
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(sacks().length, 1);
    await receive(data(103, 2));
    assert.equal(sacks().length, 1);
  } finally {
    pending.resolve();
    await first;
  }
  await tick(5);
  assert.deepEqual(sacks().map((sack) => sack.gaps), [[], [[2, 2]]]);
  await receive(data(104, 3));
  assert.deepEqual(sacks()[2].gaps, [[2, 3]]);
  await receive(data(102, 1));
  assert.equal(sacks()[3].cumulativeTsn, 104);
  await receive(data(106, 5));
  assert.equal(sacks().length, 4);
  await association.stop();
  await tick(5);
  assert.equal(sacks().length, 4);
});

test("同一乱序输入下，合并暂时缺口反馈并保持字节交付一致", async (t) => {
  const outcomes = [];
  for (const enabled of [false, true]) {
    await t.test(enabled ? "合并反馈" : "原生反馈", async (t) => {
      const { receive, sacks, delivered } = fixture(t, { enabled });
      for (const [tsn, sequence] of [[102, 1], [103, 2], [104, 3], [101, 0]]) {
        await receive(data(tsn, sequence));
      }
      outcomes.push({ gaps: sacks().filter((sack) => sack.gaps.length).length, delivered });
    });
  }
  assert.deepEqual(outcomes, [
    { gaps: 3, delivered: [0, 1, 2, 3] },
    { gaps: 0, delivered: [0, 1, 2, 3] },
  ]);
});

test("未启用策略的 SCTP association 即时确认缺口", async (t) => {
  const { receive, sacks } = fixture(t, { enabled: false });
  await receive(data(102, 1));
  assert.deepEqual(sacks()[0].gaps, [[2, 2]]);
});

test("桌面使用的 werift ESM 入口也提供实例级接收策略", async (t) => {
  const { RTCPeerConnection } = await import("werift");
  const connection = new RTCPeerConnection({ iceServers: [] });
  t.after(() => connection.close());
  connection.createDataChannel("release-upload");
  assert.equal(typeof connection.sctpTransport.sctp.enableGapAckDelay, "function");
});

test("实际 werift DataChannel 丢失 DATA 后重传并完整交付", { timeout: 15_000 }, async (t) => {
  const { RTCPeerConnection } = await import("werift");
  const config = { iceServers: [], iceAdditionalHostAddresses: ["127.0.0.1"], iceUseIpv6: false };
  const host = new RTCPeerConnection(config);
  const target = new RTCPeerConnection(config);
  t.after(() => Promise.all([host.close(), target.close()]));
  const incoming = new Promise((resolve) => target.onDataChannel.subscribe(resolve));
  const outgoing = host.createDataChannel("release-upload", { ordered: true });
  const opened = outgoing.stateChange.watch((state) => state === "open", 10_000);
  await host.setLocalDescription(await host.createOffer());
  await target.setRemoteDescription(host.localDescription);
  await target.setLocalDescription(await target.createAnswer());
  await host.setRemoteDescription(target.localDescription);
  const remote = await incoming;
  await opened;
  target.sctpTransport.sctp.enableGapAckDelay(5, 128);

  const carrier = host.sctpTransport.sctp.transport;
  const send = carrier.send.bind(carrier);
  let droppedTsn;
  let retransmissions = 0;
  carrier.send = async (packet) => {
    const [chunk] = parsePacket(packet)[3];
    if (chunk?.type === 0 && droppedTsn === undefined) {
      droppedTsn = chunk.tsn;
      return;
    }
    if (chunk?.type === 0 && chunk.tsn === droppedTsn) retransmissions++;
    await send(packet);
  };
  const confirmations = [];
  const finished = new Promise((resolve) => remote.onMessage.subscribe((bytes) => {
    confirmations.push(bytes[0]);
    if (confirmations.length === 16) resolve();
  }));
  for (let index = 0; index < 16; index++) outgoing.send(Buffer.alloc(512, index));
  await finished;
  assert.equal(retransmissions, 1);
  assert.deepEqual(confirmations, Array.from({ length: 16 }, (_, index) => index));
});
