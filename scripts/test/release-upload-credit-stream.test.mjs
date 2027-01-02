import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { RTCPeerConnection } from "werift";
import {
  createReleaseUploadCreditStream,
  RELEASE_UPLOAD_CREDIT_WINDOW_BYTES as WINDOW,
  RELEASE_UPLOAD_MAX_FRAME_BYTES as MAX_FRAME,
} from "../../packages/desktop/src/shared/paired-devices/release-upload/creditStream.ts";

function subscription() {
  const listeners = new Set();
  return {
    listeners,
    subscribe(listener) {
      listeners.add(listener);
      return { unSubscribe: () => listeners.delete(listener) };
    },
    emit(value) {
      for (const listener of listeners) listener(value);
    },
  };
}

function rawChannel() {
  return {
    ordered: true,
    maxPacketLifeTime: null,
    maxRetransmits: null,
    readyState: "open",
    onMessage: subscription(),
    stateChange: subscription(),
    bufferedAmount: 0,
    sent: [],
    send(frame) {
      this.sent.push(frame);
    },
    close() {
      this.readyState = "closed";
      this.stateChange.emit("closed");
    },
  };
}

function creditFrame(granted) {
  const frame = Buffer.alloc(9, 1);
  frame.writeBigUInt64BE(BigInt(granted), 1);
  return frame;
}

test(
  "reliable werift channel carries handshake and stops both directions at the credit window",
  { timeout: 20_000 },
  async (t) => {
    const config = { iceServers: [], iceAdditionalHostAddresses: ["127.0.0.1"], iceUseIpv6: false };
    const host = new RTCPeerConnection(config);
    const target = new RTCPeerConnection(config);
    t.after(async () => Promise.all([host.close(), target.close()]));
    const incoming = new Promise((resolve) => target.onDataChannel.subscribe(resolve));
    const outgoing = host.createDataChannel("release-upload", { ordered: true });
    const opened = outgoing.stateChange.watch((state) => state === "open", 10_000);
    await host.setLocalDescription(await host.createOffer());
    await target.setRemoteDescription(host.localDescription);
    await target.setLocalDescription(await target.createAnswer());
    await host.setRemoteDescription(target.localDescription);
    const remote = await incoming;
    if (remote.readyState !== "open")
      await remote.stateChange.watch((state) => state === "open", 10_000);
    await opened;
    const source = createReleaseUploadCreditStream(outgoing);
    const destination = createReleaseUploadCreditStream(remote);
    const hello = Buffer.from("hello");
    const helloReceived = once(destination, "data");
    const helloConsumed = once(source, "credit");
    source.write(hello);
    assert.deepEqual(await helloReceived, [hello]);
    assert.deepEqual(await helloConsumed, [WINDOW]);

    const payload = Buffer.alloc(WINDOW, 0x7f);
    for (let offset = 0; offset < WINDOW; offset += MAX_FRAME - 1) {
      payload.writeUInt32BE(offset, offset);
    }
    async function receiveWindow(stream) {
      stream.setManualConsumption();
      const chunks = [];
      let received = 0;
      await new Promise((resolve) => {
        function onData(data) {
          chunks.push(data);
          received += data.length;
          if (received < WINDOW) return;
          stream.off("data", onData);
          resolve();
        }
        stream.on("data", onData);
      });
      assert.deepEqual(Buffer.concat(chunks), payload);
    }
    const received = [receiveWindow(source), receiveWindow(destination)];
    for (const stream of [source, destination]) {
      assert.equal(stream.tryWrite(payload), true);
      assert.equal(stream.writableCredit, 0);
      assert.equal(stream.tryWrite(Buffer.of(1)), false);
    }
    await Promise.all(received);
    assert.equal(source.writableCredit, 0);
    assert.equal(destination.writableCredit, 0);
    const returned = once(source, "credit");
    destination.consume(WINDOW);
    assert.deepEqual(await returned, [WINDOW]);
    assert.equal(destination.writableCredit, 0);
    const resumed = once(destination, "data");
    assert.equal(source.tryWrite(Buffer.of(1)), true);
    assert.deepEqual(await resumed, [Buffer.of(1)]);
    source.destroy();
    destination.destroy();
  },
);

test("destroy emits terminal close once after onClosed and rejects late frames", () => {
  const channel = rawChannel();
  const events = [];
  const data = [];
  const stream = createReleaseUploadCreditStream(channel, () => events.push("onClosed"));
  stream.on("close", () => events.push("close"));
  stream.on("data", (chunk) => data.push(chunk));
  channel.onMessage.emit(Buffer.of(0, 1));
  stream.destroy();
  stream.destroy();
  channel.onMessage.emit(Buffer.of(0, 2));
  assert.deepEqual(events, ["onClosed", "close"]);
  assert.deepEqual(data, [Buffer.of(1)]);
  assert.equal(stream.destroyed, true);
  assert.equal(channel.readyState, "closed");
  assert.equal(channel.onMessage.listeners.size, 0);
});

test("default handshake buffers at most one window before delivery and rejects inbound excess", async () => {
  const channel = rawChannel();
  const stream = createReleaseUploadCreditStream(channel);
  const data = Buffer.alloc(MAX_FRAME);
  let sent = 0;
  while (sent < WINDOW) {
    const bytes = Math.min(MAX_FRAME - 1, WINDOW - sent);
    channel.onMessage.emit(data.subarray(0, bytes + 1));
    sent += bytes;
  }
  assert.equal(channel.sent.length, 0);
  const [delivered] = await once(stream, "data");
  assert.equal(delivered.length, WINDOW);
  assert.deepEqual(channel.sent, [creditFrame(2 * WINDOW)]);

  const overrun = rawChannel();
  const receiver = createReleaseUploadCreditStream(overrun);
  receiver.setManualConsumption();
  receiver.on("data", () => {});
  const errors = [];
  receiver.on("error", (error) => errors.push(error));
  for (let offset = 0; offset <= WINDOW; offset += MAX_FRAME - 1) overrun.onMessage.emit(data);
  assert.equal(errors[0]?.message, "paired-device.release-upload.receiveCreditExceeded");
  assert.equal(errors[0]?.terminal, true);
});

test("invalid peer grants, frames, raw queue and send failure close and unsubscribe", () => {
  for (const [trigger, reason] of [
    [(channel) => channel.onMessage.emit(creditFrame(WINDOW + 1)), "invalidPeerCredit"],
    [
      (channel, stream) => {
        stream.write(Buffer.of(2));
        channel.onMessage.emit(creditFrame(WINDOW + 1));
        channel.onMessage.emit(creditFrame(WINDOW + 1));
      },
      "invalidPeerCredit",
    ],
    [(channel) => channel.onMessage.emit(Buffer.alloc(MAX_FRAME + 1)), "invalidFrame"],
    [
      (channel, stream) => {
        stream.setManualConsumption();
        channel.onMessage.emit(Buffer.of(0, 2));
        stream.consume(1);
        assert.equal(channel.sent.length, 0);
      },
      "invalidConsumption",
    ],
    [
      (channel, stream) => {
        channel.bufferedAmount = 2 * WINDOW;
        stream.write(Buffer.of(2));
        assert.equal(channel.sent.length, 0);
      },
      "rawSendQueueExceeded",
    ],
    [
      (channel, stream) => {
        let creditAtSend;
        channel.send = () => {
          creditAtSend = stream.writableCredit;
          throw new Error("send failed");
        };
        assert.equal(stream.tryWrite(Buffer.of(2)), false);
        assert.equal(creditAtSend, WINDOW - 1);
      },
      "dataChannelWriteFailed",
    ],
  ]) {
    const channel = rawChannel();
    const closed = [];
    const stream = createReleaseUploadCreditStream(channel, (error) => closed.push(error));
    trigger(channel, stream);
    stream.destroy();
    assert.equal(stream.destroyed, true);
    assert.equal(closed.length, 1);
    assert.equal(closed[0]?.message, `paired-device.release-upload.${reason}`);
    assert.equal(channel.readyState, "closed");
    assert.equal(channel.onMessage.listeners.size, 0);
    assert.equal(channel.stateChange.listeners.size, 0);
  }
});
