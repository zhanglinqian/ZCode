import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as edSign, verify as edVerify } from "node:crypto";
import { lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { Socket as UdpSocket } from "node:dgram";
import http from "node:http";
import { registerHooks } from "node:module";
import { createServer } from "node:net";
import { networkInterfaces, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// 产品源码内部使用 .js 后缀的相对导入指向 .ts 文件（Node strip-only 不做该映射）。
// 这里注册一个仅用于本测试进程的 resolve hook：.js 找不到时回退到同名 .ts；
// 同时对 directRoute/tunnel 做轻量包装，把被 endpoint 吞掉的失败原因暴露到全局诊断槽。
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        error?.code === "ERR_MODULE_NOT_FOUND" &&
        specifier.endsWith(".js")
      ) {
        // 保留原 specifier 形态（相对路径或 "#src/*" imports 映射）只换后缀。
        return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
      }
      throw error;
    }
  },
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!result.source) return result;
    const source =
      typeof result.source === "string"
        ? result.source
        : Buffer.from(result.source).toString("utf8");
    if (url.endsWith("directRoute.ts")) {
      result.source = `${source
        .replace(
          "export async function monitorReleaseUploadRoute(",
          "async function __monitorReleaseUploadRoute(",
        )
        .replace(
          "export type VerifyReleaseUploadRoute =",
          "export type VerifyReleaseUploadRoute =",
        )}\nexport const monitorReleaseUploadRoute = (input) => __monitorReleaseUploadRoute({ ...input, onLost: (error) => { globalThis.__releaseUploadDiagnostics?.routeLost.push(String(error?.stack ?? error)); return input.onLost(error); } });\n`;
    } else if (url.endsWith("tunnel.ts")) {
      result.source = `${source
        .replace(
          "export function attachReleaseUploadTunnel(",
          "function __attachReleaseUploadTunnel(",
        )}\nexport const attachReleaseUploadTunnel = (socket, stream, head, onFailure, onClose) => __attachReleaseUploadTunnel(socket, stream, head, (error) => { globalThis.__releaseUploadDiagnostics?.tunnelFailures.push(String(error?.stack ?? error)); return onFailure(error); }, onClose);\n`;
    }
    return result;
  },
});

globalThis.__releaseUploadDiagnostics = { routeLost: [], tunnelFailures: [] };

const {
  createReleaseUploadEndpoint,
  RELEASE_PUBLISHER_AUTHORITY,
} = await import("../../packages/desktop/src/shared/paired-devices/release-upload/index.ts");
const {
  PAIRED_DEVICE_RELAY_PRODUCT_ID,
  releaseUploadCapabilitySigningPayload,
  releaseUploadSignalSigningPayload,
} = await import("@zcode/shared/paired-devices");

const APPLICATION_PRODUCT_ID = "zcode";
// 本机回归校验字节一致性与撤销清理，代表性制品的持续吞吐由 staging 验收测量。
const UPLOAD_BYTES = 256 * 1024;
const DOWNLINK_BYTES = 64 * 1024;
const CONNECT_TIMEOUT_MS = 20_000;

function createDevice(platform) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    deviceId: randomBytes(16).toString("hex"),
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    displayName: "release-upload-endpoint-test",
    platform,
    appVersion: "test",
    pairedAt: 0,
  };
}

function verifySignature(publicKey, payload, signature) {
  return edVerify(
    null,
    Buffer.from(payload, "utf8"),
    createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }),
    Buffer.from(signature, "base64"),
  );
}

function signWith(device, payload) {
  return edSign(null, Buffer.from(payload, "utf8"), createPrivateKey(device.privateKey)).toString("base64");
}

/** 内存签名 relay 适配：无外网，直接把 relay 帧路由到对端 endpoint 的 handler。 */
function createRelayAdapter(senderDevice, receiver) {
  return {
    get online() {
      return true;
    },
    async sendReleaseUploadCapability(targetDeviceId, fields) {
      const message = {
        type: "release-upload-capability",
        version: 1,
        purpose: "release-upload",
        relayProductId: PAIRED_DEVICE_RELAY_PRODUCT_ID,
        targetDeviceId,
        ...fields,
        signature: "",
      };
      message.signature = signWith(senderDevice, releaseUploadCapabilitySigningPayload(message));
      queueMicrotask(() => receiver.handleCapability(message));
    },
    async sendReleaseUploadSignal(targetDeviceId, fields) {
      const message = {
        type: "release-upload-signal",
        transcriptVersion: 2,
        purpose: "release-upload",
        relayProductId: PAIRED_DEVICE_RELAY_PRODUCT_ID,
        targetDeviceId,
        ...fields,
        signature: "",
      };
      message.signature = signWith(senderDevice, releaseUploadSignalSigningPayload(message));
      queueMicrotask(() => receiver.handleSignal(message));
    },
  };
}

function createEndpointOptions(role, ownDevice, peerRecord, peerEndpoint, interfaceName, verifyRoute) {
  return {
    role,
    pairedDeviceProductId: APPLICATION_PRODUCT_ID,
    relay: createRelayAdapter(ownDevice, peerEndpoint),
    resolvePeer: async (deviceId) => (deviceId === peerRecord.deviceId ? peerRecord : undefined),
    getStunUrls: async () => [],
    verifyPeerSignature: verifySignature,
    getIdentity: async () => ({
      deviceId: ownDevice.deviceId,
      privateKey: ownDevice.privateKey,
      productId: APPLICATION_PRODUCT_ID,
    }),
    interfaceName,
    receiveUploads: true,
    tuneUploadSocket: true,
    enableSctpGapAckDelay: role === "main",
    // 同机回归隔离 OS 物理网卡和路由探测，保留真实 ICE socket 绑定及候选检查。
    verifyPhysicalSource: async (name, source) =>
      name === interfaceName && networkInterfaces()[name]?.some(({ address }) => address === source),
    verifyRoute,
  };
}

/** 找到本机第一个有非 internal IPv4 地址的接口；candidateRoute 要求源地址落在这样的接口上。 */
function pickLanInterface() {
  const interfaces = networkInterfaces();
  // 多网卡主机用实际 LAN 接口，避免枚举顺序优先选到 VPN 或虚拟交换机。
  const configured = process.env.FENJUE_RELEASE_UPLOAD_INTERFACE;
  const candidates = configured ? [[configured, interfaces[configured]]] : Object.entries(interfaces);
  for (const [name, addresses] of candidates) {
    if (addresses?.some((address) => address.family === "IPv4" && !address.internal)) return name;
  }
  return undefined;
}

/** 占用前先无破坏性检查 127.0.0.1:8443；被占用直接失败报告，不改运行时端口。 */
async function listenPublisherSink() {
  const sink = createServer();
  await new Promise((resolve, reject) => {
    sink.once("error", reject);
    sink.listen(8443, "127.0.0.1", resolve);
  });
  return sink;
}

function connectThroughProxy(proxyEndpoint, capability) {
  const url = new URL(proxyEndpoint);
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: url.hostname,
      port: Number(url.port),
      method: "CONNECT",
      path: RELEASE_PUBLISHER_AUTHORITY,
      headers: { "proxy-authorization": `Bearer ${capability}` },
    });
    request.setTimeout(CONNECT_TIMEOUT_MS, () => request.destroy(new Error("CONNECT timeout")));
    request.on("connect", (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`CONNECT rejected with ${response.statusCode}`));
        return;
      }
      resolve(socket);
    });
    request.on("response", (response) =>
      reject(new Error(`CONNECT got response ${response.statusCode}`)),
    );
    request.on("error", reject);
    request.end();
  });
}

async function queryProxyStatus(descriptor, runId) {
  const url = new URL(descriptor.proxyEndpoint);
  return new Promise((resolve) => {
    const request = http.request(
      {
        host: url.hostname,
        port: Number(url.port),
        path: `/release-upload/${runId}/status`,
        headers: { "proxy-authorization": `Bearer ${descriptor.capability}` },
      },
      (response) => {
        let body = "";
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => resolve({ statusCode: response.statusCode, body }));
      },
    );
    request.on("error", (error) => resolve({ error: String(error) }));
    request.end();
  });
}

async function waitForTelemetry(summaries, message, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (summaries.length === 0) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("release-upload endpoint: relay auth failure stays terminal after disconnect", async (t) => {
  const host = createDevice("darwin");
  const peer = createDevice("linux");
  const directory = await mkdtemp(join(homedir(), "release-upload-auth-test-"));
  const options = createEndpointOptions("host", host, peer, {}, "unused", async () => true);
  const endpoint = createReleaseUploadEndpoint({
    ...options,
    relay: {
      ...options.relay,
      async sendReleaseUploadCapability() {
        endpoint.handleError({ code: "AUTH_FAILED", message: "superseded by a newer connection", requestId: "" });
        endpoint.resetRelay();
      },
    },
  });
  t.after(async () => {
    await endpoint.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const runId = "relay-auth-failure";
  const path = await endpoint.prepare({
    runId,
    peerDeviceId: peer.deviceId,
    expiresAt: Date.now() + 20_000,
    privateDirectory: directory,
  });
  const descriptor = JSON.parse(await readFile(path, "utf8"));
  await assert.rejects(connectThroughProxy(descriptor.proxyEndpoint, descriptor.capability), /502/);
  const status = await queryProxyStatus(descriptor, runId);
  assert.equal(status.statusCode, 200);
  assert.deepEqual(JSON.parse(status.body), { failure: "terminal" });
});

test(
  "release-upload endpoint: handshake failure emits one terminal summary on both ends",
  { timeout: 60_000 },
  async (t) => {
    const interfaceName = pickLanInterface();
    assert.notEqual(interfaceName, undefined, "需要一个非 internal IPv4 接口供 ICE host candidate 使用");
    const privateDirectory = await mkdtemp(
      join(process.platform === "win32" ? homedir() : tmpdir(), "release-upload-handshake-test-"),
      { mode: 0o700 },
    );
    const hostDevice = createDevice("darwin");
    const mainDevice = createDevice("darwin");
    const hostRecord = { ...hostDevice };
    const mainRecord = { ...mainDevice };
    const hostTelemetry = [];
    const mainTelemetry = [];
    let hostEndpoint;
    let mainEndpoint;
    const hostOptions = createEndpointOptions(
      "host",
      hostDevice,
      mainRecord,
      {
        get handleCapability() {
          return mainEndpoint.handleCapability;
        },
        get handleSignal() {
          return mainEndpoint.handleSignal;
        },
      },
      interfaceName,
      async () => true,
    );
    const mainOptions = createEndpointOptions(
      "main",
      mainDevice,
      hostRecord,
      {
        get handleCapability() {
          return hostEndpoint.handleCapability;
        },
        get handleSignal() {
          return hostEndpoint.handleSignal;
        },
      },
      interfaceName,
      // Main 在 beforeReady 的路由复核阶段拒绝，触发双端设备握手失败。
      async () => false,
    );
    hostOptions.onTelemetry = (sample) => hostTelemetry.push(sample);
    mainOptions.onTelemetry = (sample) => mainTelemetry.push(sample);
    hostEndpoint = createReleaseUploadEndpoint(hostOptions);
    mainEndpoint = createReleaseUploadEndpoint(mainOptions);
    t.after(async () => {
      await hostEndpoint.dispose();
      await mainEndpoint.dispose();
      await rm(privateDirectory, { recursive: true, force: true });
    });
    const runId = `run-${randomBytes(8).toString("hex")}`;
    const descriptorPath = await hostEndpoint.prepare({
      runId,
      peerDeviceId: mainDevice.deviceId,
      expiresAt: Date.now() + 60_000,
      privateDirectory,
    });
    const descriptor = JSON.parse(await readFile(descriptorPath, "utf8"));
    await assert.rejects(connectThroughProxy(descriptor.proxyEndpoint, descriptor.capability), /502/);
    await waitForTelemetry(hostTelemetry, "握手失败后 host 未在 5s 内输出终态遥测");
    await waitForTelemetry(mainTelemetry, "握手失败后 main 未在 5s 内输出终态遥测");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(hostTelemetry.length, 1, "握手失败时 host 也只能输出一条终态摘要");
    assert.equal(mainTelemetry.length, 1, "握手失败时 main 也只能输出一条终态摘要");
    const [hostSummary] = hostTelemetry;
    const [mainSummary] = mainTelemetry;
    assert.equal(hostSummary.role, "host");
    assert.equal(mainSummary.role, "main");
    assert.equal(hostSummary.stage, "handshake");
    assert.equal(mainSummary.stage, "handshake");
    assert.equal(typeof hostSummary.negotiationId, "string");
    assert.ok(hostSummary.negotiationId.length > 0);
    assert.equal(mainSummary.negotiationId, hostSummary.negotiationId);
    assert.equal(hostSummary.dataBytes, 0);
    assert.equal(mainSummary.dataBytes, 0);
    assert.equal(hostSummary.sender, undefined, "未进入 transport 时不应启用发送端采样");
    assert.equal(mainSummary.gapAck?.enabled, false);
  },
);

test(
  "release-upload endpoint: descriptor -> CONNECT -> byte match and revoke closes the tunnel",
  { timeout: 60_000 },
  async (t) => {
    const interfaceName = pickLanInterface();
    assert.notEqual(interfaceName, undefined, "需要一个非 internal IPv4 接口供 ICE host candidate 使用");

    // 固定 127.0.0.1:8443：先无破坏性探测端口，被占用则停止并报告，不改运行时端口。
    const sink = await listenPublisherSink().then(
      (server) => server,
      (error) => {
        if (error?.code === "EADDRINUSE")
          throw new Error(
            "127.0.0.1:8443 已被占用（release publisher 固定端口），无法安全运行本集成测试；请停用占用方后重试",
          );
        throw error;
      },
    );
    const uplink = [];
    const sinkErrors = [];
    let sinkClosed = 0;
    t.after(() => sink.close());

    const hostDevice = createDevice("darwin");
    const mainDevice = createDevice("darwin");
    const hostRecord = { ...hostDevice };
    const mainRecord = { ...mainDevice };

    // relay 适配需要引用对端 endpoint 的 handler，因此先用 getter 桥接再两段式构造。
    // Windows 放用户 profile 下而不是 %TEMP%：ROG-9 实测 %TEMP% 继承本机自定义组
    // CodexSandboxUsers 的 Allow ACE，产品的 DACL 门禁会（正确地）拒绝；profile 根只含当前用户/SYSTEM/Administrators。
    const privateDirectory = await mkdtemp(
      join(process.platform === "win32" ? homedir() : tmpdir(), "release-upload-endpoint-test-"),
      { mode: 0o700 },
    );
    const directoryInfo = await lstat(privateDirectory);
    if (process.platform === "win32") {
      // Windows 没有 POSIX mode，"私有目录"的前置条件由产品同一套 DACL 校验来断言。
      const { verifyWindowsPrivateDirectoryAcl } = await import(
        "../../packages/desktop/src/shared/paired-devices/release-upload/windowsAcl.ts",
      );
      assert.ok(directoryInfo.isDirectory(), "临时私有目录必须是目录");
      await verifyWindowsPrivateDirectoryAcl(privateDirectory);
    } else {
      assert.equal(directoryInfo.mode & 0o777, 0o700, "临时私有目录必须是 0700");
    }

    const verifyRoute = async () => true;
    let hostEndpoint;
    let mainEndpointReal;
    const hostOptionsReal = createEndpointOptions(
      "host",
      hostDevice,
      mainRecord,
      {
        get handleCapability() {
          return mainEndpointReal.handleCapability;
        },
        get handleSignal() {
          return mainEndpointReal.handleSignal;
        },
      },
      interfaceName,
      verifyRoute,
    );
    const mainOptionsReal = createEndpointOptions(
      "main",
      mainDevice,
      hostRecord,
      {
        get handleCapability() {
          return hostEndpoint.handleCapability;
        },
        get handleSignal() {
          return hostEndpoint.handleSignal;
        },
      },
      interfaceName,
      verifyRoute,
    );
    const hostTelemetry = [];
    const mainTelemetry = [];
    hostOptionsReal.onTelemetry = (sample) => hostTelemetry.push(sample);
    mainOptionsReal.onTelemetry = (sample) => mainTelemetry.push(sample);
    hostEndpoint = createReleaseUploadEndpoint(hostOptionsReal);
    mainEndpointReal = createReleaseUploadEndpoint(mainOptionsReal);
    t.after(async () => {
      await hostEndpoint.dispose();
      await mainEndpointReal.dispose();
    });

    const runId = `run-${randomBytes(8).toString("hex")}`;
    const descriptorPath = await hostEndpoint.prepare({
      runId,
      peerDeviceId: mainDevice.deviceId,
      expiresAt: Date.now() + 60_000,
      privateDirectory,
    });

    // descriptor 落在临时私有目录内且字段完整。
    assert.ok(descriptorPath.startsWith(privateDirectory));
    const descriptor = JSON.parse(await readFile(descriptorPath, "utf8"));
    assert.equal(descriptor.runId, runId);
    assert.equal(descriptor.peerDeviceId, mainDevice.deviceId);
    assert.equal(descriptor.publisherAuthority, RELEASE_PUBLISHER_AUTHORITY);
    assert.match(descriptor.capability, /^[0-9a-f]{64}$/);
    assert.match(descriptor.proxyEndpoint, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/);
    assert.ok(descriptor.expiresAt > Date.now());
    assert.ok(descriptor.leaseEpoch >= 1);

    const upload = Buffer.alloc(UPLOAD_BYTES, 0x3c);
    const echo = Buffer.alloc(DOWNLINK_BYTES, 0xa5);
    const receivedDown = [];
    sink.removeAllListeners("connection");
    sink.on("connection", (upstream) => {
      upstream.on("data", (chunk) => uplink.push(chunk));
      upstream.once("close", () => {
        sinkClosed += 1;
      });
      // sink 侧必须挂 error 监听：对端半途销毁时的 ECONNRESET 不能变成 uncaught。
      upstream.on("error", (error) => sinkErrors.push(error));
      // 收到全部上行后原样回写一段下行，验证 tunnel 双向。
      const poll = setInterval(() => {
        if (Buffer.concat(uplink).length >= UPLOAD_BYTES) {
          clearInterval(poll);
          // 只写不 end：提前 end 会在下行字节经 data channel 抵达前关闭整条 tunnel。
          upstream.write(echo);
        }
      }, 20);
      poll.unref();
    });

    const diagnostics = () =>
      JSON.stringify(
        {
          routeLost: globalThis.__releaseUploadDiagnostics.routeLost,
          tunnelFailures: globalThis.__releaseUploadDiagnostics.tunnelFailures,
        },
        undefined,
        2,
      );
    const tuned = new Set();
    const setBuffer = UdpSocket.prototype.setRecvBufferSize;
    t.mock.method(UdpSocket.prototype, "setRecvBufferSize", function (size) {
      if (size === 2 * 1024 * 1024) tuned.add(this);
      return setBuffer.call(this, size);
    });
    const socket = await connectThroughProxy(descriptor.proxyEndpoint, descriptor.capability).catch(
      (error) => {
        throw new Error(`${error.message}; diagnostics=${diagnostics()}`);
      },
    );
    socket.on("error", (error) => sinkErrors.push(error));
    socket.on("data", (chunk) => receivedDown.push(chunk));
    assert.equal(tuned.size, 2, "both dedicated upload sockets must request the receive buffer");
    socket.write(upload);
    await new Promise((resolve, reject) => {
      const poll = setInterval(() => {
        if (Buffer.concat(receivedDown).length >= DOWNLINK_BYTES) {
          clearInterval(poll);
          resolve();
        }
      }, 20);
      poll.unref();
      socket.once("close", async () => {
        clearInterval(poll);
        const status = await queryProxyStatus(descriptor, runId);
          reject(
            new Error(
              `CONNECT socket closed before downlink completed (uplink=${Buffer.concat(uplink).length}B, downlink=${Buffer.concat(receivedDown).length}B, proxy failure=${JSON.stringify(status)}, sinkErrors=${JSON.stringify(sinkErrors.map(String))}, diagnostics=${diagnostics()})`,
            ),
          );
      });
    });
    assert.ok(
      Buffer.concat(uplink).subarray(0, UPLOAD_BYTES).equals(upload),
      "publisher sink 必须逐字节收到上行 payload",
    );
    assert.ok(
      Buffer.concat(receivedDown).subarray(0, DOWNLINK_BYTES).equals(echo),
      "CONNECT 侧必须逐字节收到 sink 下行 payload",
    );
    assert.deepEqual(hostTelemetry, [], "传输结束前不得提前输出终态摘要");
    assert.deepEqual(mainTelemetry, [], "接收端不得在隧道刚挂接时输出终态摘要");

    // 撤销配对：lease revoke -> proxy close -> CONNECT socket 关闭 -> descriptor 文件清理。
    const socketClosed = new Promise((resolve) => socket.once("close", resolve));
    await hostEndpoint.revokePeer(mainDevice.deviceId);
    await socketClosed;
    // SCTP/DTLS 关闭握手异步传播到 responder 侧 upstream socket，留出短等待窗口。
    await new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const poll = setInterval(() => {
        if (sinkClosed >= 1) {
          clearInterval(poll);
          resolve();
          return;
        }
        if (Date.now() - startedAt > 5_000) {
          clearInterval(poll);
          reject(new Error("撤销后 5s 内 publisher sink 的连接仍未关闭"));
        }
      }, 50);
      poll.unref();
    });
    await waitForTelemetry(hostTelemetry, "撤销后 host 未在 5s 内输出终态遥测");
    await waitForTelemetry(mainTelemetry, "撤销后 main 未在 5s 内输出终态遥测");
    assert.equal(hostTelemetry.length, 1, "host 每条连接只能输出一条终态摘要");
    assert.equal(mainTelemetry.length, 1, "main 每条连接只能输出一条终态摘要");
    const [hostSummary] = hostTelemetry;
    const [mainSummary] = mainTelemetry;
    assert.equal(hostSummary.role, "host");
    assert.equal(mainSummary.role, "main");
    assert.equal(hostSummary.stage, "transport");
    assert.equal(mainSummary.stage, "transport");
    assert.equal(typeof hostSummary.negotiationId, "string");
    assert.ok(hostSummary.negotiationId.length > 0);
    assert.equal(mainSummary.negotiationId, hostSummary.negotiationId);
    assert.ok(hostSummary.durationMs >= 0);
    assert.ok(mainSummary.durationMs >= 0);
    assert.equal(hostSummary.dataBytes, UPLOAD_BYTES, "host 按隧道提交字节计量");
    assert.equal(mainSummary.dataBytes, UPLOAD_BYTES, "main 按写入 upstream 字节计量");
    assert.ok(hostSummary.sender, "host 摘要保留发送端 sender 字段");
    for (const field of ["cwndMin", "cwndMax", "cwndLast", "cwndDrops", "retransmitCountLast", "samples"]) {
      assert.equal(typeof hostSummary.sender[field], "number", `sender.${field} 兼容字段缺失`);
    }
    assert.ok(hostSummary.sender.samples >= 1, "host 进入 transport 时必须立即完成首次采样");
    assert.equal(typeof hostSummary.sender.fastRetransmittedChunks, "number");
    assert.equal(typeof hostSummary.sender.rtoExpirations, "number");
    assert.ok(mainSummary.gapAck, "main 摘要带 gapAck 计数快照");
    assert.equal(mainSummary.gapAck.enabled, true);
    assert.equal(mainSummary.gapAck.delayMs, 5);
    assert.equal(mainSummary.gapAck.maxTsns, 128);
    for (const field of [
      "gapsDelayed",
      "gapsFilled",
      "gapsExpired",
      "gapsLateFilled",
      "gapsNative",
      "gapsClosed",
      "chunksDelayed",
    ]) {
      assert.equal(typeof mainSummary.gapAck[field], "number", `gapAck.${field} 缺失`);
    }
    const remaining = await readdir(privateDirectory);
    assert.deepEqual(remaining, [], "撤销后临时私有目录里不得残留 descriptor 文件");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(hostTelemetry.length, 1, "关闭后不得重复发送 host 终态摘要");
    assert.equal(mainTelemetry.length, 1, "关闭后不得重复发送 main 终态摘要");

    await rm(privateDirectory, { recursive: true, force: true });
  },
);

test(
  "release-upload endpoint: interrupted transport emits one terminal snapshot per connection",
  { timeout: 60_000 },
  async (t) => {
    const interfaceName = pickLanInterface();
    assert.notEqual(interfaceName, undefined, "需要一个非 internal IPv4 接口供 ICE host candidate 使用");
    const sink = await listenPublisherSink();
    const upstreamSockets = new Set();
    const received = [];
    sink.on("connection", (upstream) => {
      upstreamSockets.add(upstream);
      upstream.once("close", () => upstreamSockets.delete(upstream));
      upstream.on("data", (chunk) => received.push(chunk));
      upstream.on("error", () => {});
    });
    t.after(async () => {
      for (const socket of upstreamSockets) socket.destroy();
      await new Promise((resolve) => sink.close(() => resolve()));
    });
    const privateDirectory = await mkdtemp(
      join(process.platform === "win32" ? homedir() : tmpdir(), "release-upload-interrupt-test-"),
      { mode: 0o700 },
    );
    const hostDevice = createDevice("darwin");
    const mainDevice = createDevice("darwin");
    const hostRecord = { ...hostDevice };
    const mainRecord = { ...mainDevice };
    const hostTelemetry = [];
    const mainTelemetry = [];
    let hostEndpoint;
    let mainEndpoint;
    const hostOptions = createEndpointOptions(
      "host",
      hostDevice,
      mainRecord,
      {
        get handleCapability() {
          return mainEndpoint.handleCapability;
        },
        get handleSignal() {
          return mainEndpoint.handleSignal;
        },
      },
      interfaceName,
      async () => true,
    );
    const mainOptions = createEndpointOptions(
      "main",
      mainDevice,
      hostRecord,
      {
        get handleCapability() {
          return hostEndpoint.handleCapability;
        },
        get handleSignal() {
          return hostEndpoint.handleSignal;
        },
      },
      interfaceName,
      async () => true,
    );
    hostOptions.onTelemetry = (sample) => hostTelemetry.push(sample);
    mainOptions.onTelemetry = (sample) => mainTelemetry.push(sample);
    hostEndpoint = createReleaseUploadEndpoint(hostOptions);
    mainEndpoint = createReleaseUploadEndpoint(mainOptions);
    t.after(async () => {
      await hostEndpoint.dispose();
      await mainEndpoint.dispose();
      await rm(privateDirectory, { recursive: true, force: true });
    });
    const descriptorPath = await hostEndpoint.prepare({
      runId: `run-${randomBytes(8).toString("hex")}`,
      peerDeviceId: mainDevice.deviceId,
      expiresAt: Date.now() + 60_000,
      privateDirectory,
    });
    const descriptor = JSON.parse(await readFile(descriptorPath, "utf8"));
    const socket = await connectThroughProxy(descriptor.proxyEndpoint, descriptor.capability);
    socket.on("error", () => {});
    const partial = Buffer.alloc(32 * 1024, 0x5a);
    socket.write(partial);
    const receivedDeadline = Date.now() + 5_000;
    while (Buffer.concat(received).length < partial.length) {
      if (Date.now() > receivedDeadline) throw new Error("sink 未在 5s 内收到中断前的上行字节");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(hostTelemetry, []);
    assert.deepEqual(mainTelemetry, []);
    socket.resetAndDestroy();
    await waitForTelemetry(hostTelemetry, "传输中断后 host 未在 5s 内输出终态遥测");
    await waitForTelemetry(mainTelemetry, "传输中断后 main 未在 5s 内输出终态遥测");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(hostTelemetry.length, 1, "传输中断时 host 也只能输出一条终态摘要");
    assert.equal(mainTelemetry.length, 1, "传输中断时 main 也只能输出一条终态摘要");
    const [hostSummary] = hostTelemetry;
    const [mainSummary] = mainTelemetry;
    assert.equal(hostSummary.role, "host");
    assert.equal(mainSummary.role, "main");
    assert.equal(hostSummary.stage, "transport");
    assert.equal(mainSummary.stage, "transport");
    assert.equal(typeof hostSummary.negotiationId, "string");
    assert.ok(hostSummary.negotiationId.length > 0);
    assert.equal(mainSummary.negotiationId, hostSummary.negotiationId);
    assert.equal(hostSummary.dataBytes, partial.length);
    assert.equal(mainSummary.dataBytes, partial.length);
    assert.ok(hostSummary.sender);
    assert.ok(mainSummary.gapAck);
  },
);
