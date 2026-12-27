import { createHash, generateKeyPairSync } from "node:crypto";
import { createServer, connect, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PairedDeviceId } from "@zcode/shared/paired-devices";

vi.mock("electron", () => ({ MessageChannelMain: class {} }));

import { measureProbeRtt } from "../src/host/pairedDeviceConnection.js";
import { startInboundPairedDeviceAcceptor } from "../src/main/paired-devices/inboundAcceptor.js";
import { encodeFrame, type PairedDeviceIdentity } from "../src/shared/paired-devices/index.js";

/**
 * 探测发起端的真实 TCP 测量（docs/paired-devices §4「周期探测与切换」）。
 *
 * 回归：measureProbeRtt 曾把 stream.off 取成独立函数调用，丢失 this 后在收到 probe-ack 时
 * 抛 TypeError 且 Promise 永不落定，transportProbeInFlight 永远为 true、5 分钟探测彻底失效。
 * 这里必须用真实 net.Socket（Readable 的 removeListener 会访问 this._readableState）而不是内存桩。
 */

function makeIdentity(seed: string): PairedDeviceIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  return {
    deviceId: createHash("sha256")
      .update(seed)
      .update(publicKeyDer)
      .digest("hex")
      .slice(0, 32) as PairedDeviceId,
    publicKey: publicKeyDer.toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    displayName: seed,
    platform: "darwin",
    appVersion: "test",
  };
}

const servers: Server[] = [];
const sockets: Socket[] = [];

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) server.close();
});

async function listen(onConnection: (socket: Socket) => void): Promise<number> {
  const server = createServer((socket) => {
    sockets.push(socket);
    onConnection(socket);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

async function connectTo(port: number): Promise<Socket> {
  return await new Promise<Socket>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    sockets.push(socket);
    const onError = (error: Error): void => reject(error);
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.off("error", onError);
      resolve(socket);
    });
  });
}

describe("探测发起端 measureProbeRtt（真实 TCP）", () => {
  const target = makeIdentity("target");

  it("目标端 acceptor 回 probe-ack：测得 rtt 并清理监听", async () => {
    const acceptor = startInboundPairedDeviceAcceptor({
      identity: async () => target,
      resolvePeerRecord: async () => undefined,
      isPairingTokenValid: async () => false,
      getPrimaryHostProcess: () => undefined,
      logger: { info: () => {}, warn: () => {} },
    });
    const port = await listen((socket) => acceptor.handleRelayStream(socket));
    const socket = await connectTo(port);
    const measured = await measureProbeRtt(socket, 2_000);
    expect(measured.ok).toBe(true);
    if (measured.ok) expect(measured.rttMs).toBeGreaterThanOrEqual(0);
    expect(socket.listenerCount("data")).toBe(0);
    expect(socket.listenerCount("error")).toBe(0);
    expect(socket.listenerCount("close")).toBe(0);
  });

  it("目标端不回包：到时限返回 timeout，不挂起", async () => {
    const port = await listen(() => {});
    const socket = await connectTo(port);
    const started = performance.now();
    const measured = await measureProbeRtt(socket, 80);
    expect(measured).toEqual({ ok: false, error: "paired-device.probe.timeout" });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("目标端直接关流：返回 closed", async () => {
    const port = await listen((socket) => socket.end());
    const socket = await connectTo(port);
    const measured = await measureProbeRtt(socket, 2_000);
    expect(measured).toEqual({ ok: false, error: "paired-device.probe.closed" });
  });

  it("目标端回拒绝帧（旧版本不认识 probe）：返回 unexpectedFrame", async () => {
    const port = await listen((socket) => {
      socket.once("data", () => {
        socket.write(encodeFrame({ type: "hello-reject", reason: "malformed" }));
      });
    });
    const socket = await connectTo(port);
    const measured = await measureProbeRtt(socket, 2_000);
    expect(measured).toEqual({ ok: false, error: "paired-device.probe.unexpectedFrame" });
  });
});
