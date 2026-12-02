// 隔离开发实例验收；创建一次临时手机配对，结束后移除该配对。
import { connect } from "node:net";
import { generateKeyPairSync, createHash, sign, randomUUID } from "node:crypto";
import {
  createMobileDeviceSessionHandshake,
  completeMobileDeviceSession,
  createDeviceSessionHandshake,
  completeDeviceSession,
} from "../../../packages/desktop/src/shared/paired-devices/deviceSessionCrypto.ts";
import {
  createFrameDecoder,
  encodeFrame,
} from "../../../packages/desktop/src/shared/paired-devices/frameCodec.ts";
const devtoolsUrl = process.env.FENJUE_E2E_CDP_URL ?? "http://127.0.0.1:9229";
const inboundPort = Number(process.env.FENJUE_E2E_INBOUND_PORT ?? "47319");
const uiApproval = process.argv.includes("--ui-approval");
const pages = await (await fetch(`${devtoolsUrl}/json`)).json();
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
const keys = generateKeyPairSync("ed25519");
const der = keys.publicKey.export({ format: "der", type: "spki" });
const deviceId = createHash("sha256").update(der).digest("hex").slice(0, 32);
const identity = {
  deviceId,
  privateKey: keys.privateKey
    .export({ format: "pem", type: "pkcs8" })
    .toString(),
};
const requestId = randomUUID();
let socket: ReturnType<typeof connect> | undefined;
let sawRevocation = false;
try {
  const info = await evaluate(
    `(async()=>{const self=await window.zcode.getPairedDeviceSelf(); if(self.inboundPort!==${inboundPort})throw Error('not isolated test instance'); ${uiApproval ? "" : `window.__mobileApproval=window.zcode.onPairedDevicePairingRequested(r=>{if(r.pairRequestId===${JSON.stringify(requestId)})void window.zcode.resolvePairedDevicePairing({pairRequestId:r.pairRequestId,accept:true})});`}return {self,code:await window.zcode.createPairedDevicePairingCode()}})()`,
  );
  const lan = JSON.parse(
    Buffer.from(info.code.code.slice(4), "base64url").toString(),
  ).lan;
  const requester = {
    deviceId,
    displayName: "Android Protocol Probe",
    platform: "android",
    appVersion: "0.1.0",
    publicKey: der.toString("base64"),
    clientRole: "controller",
  };
  const signature = sign(
    null,
    Buffer.from(
      [
        "zcode-paired-pair/v2",
        deviceId,
        requester.displayName,
        "android",
        "0.1.0",
        requester.publicKey,
        "controller",
      ].join("\n"),
    ),
    keys.privateKey,
  ).toString("base64");
  const pairPending = new Promise<any>((resolve, reject) => {
    const s = connect({ host: "127.0.0.1", port: inboundPort });
    s.setTimeout(70_000, () => s.destroy(new Error("pair timeout")));
    const decoder = createFrameDecoder((frame) => {
      resolve(frame);
      s.destroy();
    });
    s.on("error", reject);
    s.on("data", (chunk) => decoder.push(chunk));
    s.on("connect", () =>
      s.write(
        encodeFrame({
          type: "pair-request",
          request: {
            pairRequestId: requestId,
            requester,
            requestedAt: Date.now(),
            signature,
            pairingToken: lan.token,
          },
          code: lan,
        }),
      ),
    );
  });
  if (uiApproval) {
    let approved = false;
    for (let attempt = 0; attempt < 600; attempt += 1) {
      const dialog = await evaluate(
        `(()=>{const e=document.querySelector('[data-pair-request-id="${requestId}"]');return e?{text:e.innerText,button:!!e.querySelector('[data-testid=paired-request-accept]')}:null})()`,
      );
      if (dialog?.button) {
        if (!/仅控制端|Controller only/.test(dialog.text))
          throw new Error(
            "pairing approval UI did not identify controller-only role",
          );
        await evaluate(
          `document.querySelector('[data-pair-request-id="${requestId}"] [data-testid=paired-request-accept]')?.click()`,
        );
        approved = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!approved)
      throw new Error("controller pairing approval dialog did not appear");
  }
  const pair = await pairPending;
  if (!pair.accepted) throw new Error("pair denied");
  if (process.argv.includes("--check-v1-admission")) {
    const legacyHello = createDeviceSessionHandshake({
      identity,
      peerDeviceId: info.self.deviceId,
    });
    const admitted = await new Promise<boolean>((resolve, reject) => {
      const legacy = connect({ host: "127.0.0.1", port: inboundPort });
      legacy.setTimeout(5000, () => {
        legacy.destroy();
        reject(new Error("v1 admission probe timed out"));
      });
      const decoder = createFrameDecoder((frame: any) => {
        try {
          if (frame.type !== "hello")
            throw Error("Unexpected v1 admission reply");
          completeDeviceSession({
            identity,
            peer: {
              deviceId: info.self.deviceId,
              publicKey: info.self.publicKey,
            },
            own: legacyHello,
            peerHello: frame.hello,
          });
          resolve(true);
          legacy.destroy();
        } catch (error) {
          reject(error);
          legacy.destroy();
        }
      });
      legacy.on("data", (chunk) => decoder.push(chunk));
      legacy.on("error", reject);
      legacy.on("close", () => resolve(false));
      legacy.on("connect", () =>
        legacy.write(encodeFrame({ type: "hello", hello: legacyHello.hello })),
      );
    });
    if (admitted)
      throw Error(
        "FAIL: paired mobile identity admitted to desktop v1 attachment",
      );
    console.log("PASS: mobile identity rejected before desktop v1 hello");
  }
  const own = createMobileDeviceSessionHandshake({
    identity,
    peerDeviceId: info.self.deviceId,
  });
  await new Promise<void>((resolve, reject) => {
    socket = connect({ host: "127.0.0.1", port: inboundPort });
    socket.setTimeout(15000, () =>
      socket!.destroy(new Error("bootstrap timeout")),
    );
    let session: ReturnType<typeof completeMobileDeviceSession>;
    const decoder = createFrameDecoder((frame: any) => {
      try {
        if (frame.type === "hello") {
          session = completeMobileDeviceSession({
            identity,
            peer: {
              deviceId: info.self.deviceId,
              publicKey: info.self.publicKey,
            },
            own,
            peerHello: frame.hello,
          });
          socket!.write(
            encodeFrame({
              type: "data",
              payload: session.seal(
                Buffer.from(
                  JSON.stringify({
                    zcode_type: "bootstrap-request",
                    requestId: "probe-bootstrap",
                    terminalClientSessionId: "probe-terminal",
                  }),
                ),
              ),
            }),
          );
        } else if (frame.type === "data") {
          const payload = JSON.parse(session.open(frame.payload).toString());
          if (payload.zcode_type === "bootstrap-response") {
            if (!payload.success || !payload.result.workspaces?.length)
              throw new Error("bootstrap rejected or empty");
            const target = payload.result.workspaces[0];
            const workspaceKey =
              target.workspaceIdentity?.trim() || target.workspacePath;
            socket!.write(
              encodeFrame({
                type: "data",
                payload: session.seal(
                  Buffer.from(
                    JSON.stringify({
                      zcode_type: "workspace-bridge-open",
                      requestId: "probe-open",
                      bridgeSessionId: "probe-bridge-session",
                      terminalClientSessionId: "probe-terminal",
                      workspaceKey,
                    }),
                  ),
                ),
              }),
            );
          } else if (payload.zcode_type === "workspace-bridge-error") {
            throw new Error("bridge rejected: " + payload.error);
          } else if (payload.zcode_type === "workspace-bridge-ready") {
            if (!payload.bridge) throw new Error("missing bridge");
            socket!.write(
              encodeFrame({
                type: "data",
                payload: session.seal(
                  Buffer.from(
                    JSON.stringify({
                      zcode_type: "paired-device-session-ping",
                      nonce: "0123456789abcdef0123456789abcdef",
                    }),
                    "utf8",
                  ),
                ),
              }),
            );
          } else if (payload.zcode_type === "paired-device-session-pong") {
            if (payload.nonce !== "0123456789abcdef0123456789abcdef")
              throw Error("Heartbeat nonce mismatch");
            resolve();
          } else if (payload.zcode_type === "paired-device-session-revoked") {
            sawRevocation = true;
          }
        }
      } catch (error) {
        reject(error);
        socket!.destroy();
      }
    });
    socket.on("data", (chunk) => decoder.push(chunk));
    socket.on("error", reject);
    socket.on("close", () =>
      reject(new Error("desktop closed before bootstrap")),
    );
    socket.on("connect", () =>
      socket!.write(encodeFrame({ type: "hello", hello: own.hello })),
    );
  });
  const closed = new Promise<void>((resolve, reject) => {
    socket!.once("close", () =>
      sawRevocation
        ? resolve()
        : reject(new Error("Missing authenticated revocation")),
    );
  });
  await evaluate(
    `window.zcode.removePairedDevice({deviceId:${JSON.stringify(deviceId)}})`,
  );
  await closed;
  // 目录已撤销：保留原私钥仍不能用新会话重新进入。
  const staleHello = createMobileDeviceSessionHandshake({
    identity,
    peerDeviceId: info.self.deviceId,
  });
  await new Promise<void>((resolve, reject) => {
    const stale = connect({ host: "127.0.0.1", port: inboundPort });
    let replied = false;
    stale.setTimeout(5000, () => {
      stale.destroy();
      reject(new Error("Revoked identity did not close"));
    });
    stale.on("data", () => {
      replied = true;
    });
    stale.on("error", () => {});
    stale.on("close", () =>
      replied
        ? reject(new Error("Revoked identity received handshake"))
        : resolve(),
    );
    stale.on("connect", () =>
      stale.write(encodeFrame({ type: "hello", hello: staleHello.hello })),
    );
  });
  console.log(
    "PASS: mobile v2 bootstrap/bridge, encrypted ping/pong, authenticated revocation, stale identity reconnect rejected",
  );
} finally {
  socket?.destroy();
  await evaluate(
    `(async()=>{window.__mobileApproval?.();delete window.__mobileApproval;await window.zcode.removePairedDevice({deviceId:${JSON.stringify(deviceId)}})})()`,
  ).catch(() => {});
  cdp.close();
}
