import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  PAIRED_DEVICE_RELAY_PRODUCT_ID,
  p2pCapabilitySigningPayload,
  relayAuthSigningPayload,
} from "@zcode/shared/paired-devices";
import { WebSocketServer } from "ws";

function identity() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  return {
    deviceId: createHash("sha256").update(der).digest("hex").slice(0, 32),
    publicKey: der.toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
    displayName: "Test device",
    platform: "linux",
    appVersion: "4.2.10",
    productId: "fenjue",
  };
}

function publicIdentity({ privateKey: _privateKey, ...device }) {
  return device;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "fenjue-release-peer-"));
  const children = [];
  t.after(async () => {
    for (const { child, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
    await rm(root, { recursive: true });
  });
  const bundle = join(root, "output", "peer.mjs");
  execFileSync(process.execPath, [fileURLToPath(new URL("./build.mjs", import.meta.url)), bundle]);
  const keys = { host: identity(), main: identity() };
  function start(role, base, relay, cert, stun) {
    const control = join(base, "control");
    const args = [bundle, "--role", role, "--base", base, "--relay", relay, "--interface", "eth0"];
    if (stun) args.push("--stun", stun);
    if (role === "host") args.push("--control-dir", control);
    const child = spawn(process.execPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(cert ? { NODE_EXTRA_CA_CERTS: cert } : {}) },
    });
    const exited = once(child, "close");
    children.push({ child, exited });
    const output = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk) => {
      output.stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output.stderr += chunk;
    });
    return { child, exited, output, control };
  }
  async function configure(role, identities) {
    const base = join(root, role);
    await mkdir(base, { mode: 0o700, recursive: true });
    await writeFile(join(base, "identities.json"), JSON.stringify(identities), { mode: 0o600 });
    return base;
  }
  return { root, keys, start, configure };
}

async function waitFor(check) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("condition did not become true");
}

test("bundle rejects cleartext relay, peer secrets, mismatched identity and cross-product config", async (t) => {
  const { keys, start, configure } = await fixture(t);
  const configured = { host: keys.host, main: publicIdentity(keys.main) };
  const base = await configure("host", configured);
  const cleartext = start("host", base, "ws://127.0.0.1:1");
  assert.equal((await cleartext.exited)[0], 2);
  const externalStun = start(
    "host",
    base,
    "wss://127.0.0.1:1",
    undefined,
    "stun:external.invalid:3480",
  );
  assert.equal((await externalStun.exited)[0], 2);
  for (const identities of [
    keys,
    { ...configured, host: { ...keys.host, privateKey: keys.main.privateKey } },
    { ...configured, main: { ...configured.main, deviceId: keys.host.deviceId } },
    { ...configured, main: { ...configured.main, productId: "zcode" } },
    { ...configured, main: { ...configured.main, clientRole: "controller" } },
  ]) {
    await configure("host", identities);
    const rejected = start("host", base, "wss://127.0.0.1:1");
    assert.notEqual((await rejected.exited)[0], 0);
    assert.equal(rejected.output.stdout, "");
    assert.match(rejected.output.stderr, /identit/i);
    assert.doesNotMatch(rejected.output.stderr, /PRIVATE KEY/);
  }
});

test(
  "real WSS client signs each role, waits for auth, revokes its lease and obeys role lifetime",
  { timeout: 20_000 },
  async (t) => {
    const { root, keys, start, configure } = await fixture(t);
    const cert = join(root, "cert.pem");
    const key = join(root, "key.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "ignore" },
    );
    const tls = createServer({ key: await readFile(key), cert: await readFile(cert) });
    const relay = new WebSocketServer({ server: tls });
    const connections = new Map();
    t.after(() => {
      for (const socket of relay.clients) socket.terminate();
      relay.close();
      tls.close();
    });
    relay.on("connection", (socket) => {
      socket.once("message", (auth) => {
        const messages = [];
        socket.on("message", (message) => messages.push(JSON.parse(message)));
        const frame = JSON.parse(auth);
        connections.set(frame.role, { socket, frame, messages });
      });
    });
    tls.listen(0, "127.0.0.1");
    await once(tls, "listening");
    const url = `wss://127.0.0.1:${tls.address().port}/v1/ws`;
    const hostBase = await configure("host", { host: keys.host, main: publicIdentity(keys.main) });
    const mainBase = await configure("main", { host: publicIdentity(keys.host), main: keys.main });
    const host = start("host", hostBase, url, cert, "stun:127.0.0.1:3480");
    const main = start("main", mainBase, url, cert);
    main.child.stdin.end();
    await waitFor(() => connections.size === 2);
    assert.equal(host.output.stdout, "");
    for (const [role, { socket, frame }] of connections) {
      assert.equal(frame.type, "auth");
      assert.equal(frame.deviceId, keys[role].deviceId);
      assert.equal(frame.device.publicKey, keys[role].publicKey);
      assert.ok(
        verify(
          null,
          Buffer.from(relayAuthSigningPayload(frame.deviceId, frame.nonce, frame.timestamp)),
          createPublicKey({
            key: Buffer.from(frame.device.publicKey, "base64"),
            type: "spki",
            format: "der",
          }),
          Buffer.from(frame.signature, "base64"),
        ),
      );
      socket.send(
        JSON.stringify({ type: "auth_ack", deviceId: frame.deviceId, serverTs: Date.now() }),
      );
    }
    await waitFor(() => host.output.stdout.includes("READY\n"));
    assert.equal(host.output.stdout, "READY\n");
    const mainRelay = connections.get("main");
    await waitFor(() => mainRelay.messages.some((message) => message.type === "pair-sync"));
    assert.equal(
      mainRelay.messages.find((message) => message.type === "pair-sync").targetDeviceId,
      keys.host.deviceId,
    );
    for (const [role, { messages }] of connections) {
      const capability = messages.find((message) => message.type === "p2p-capability");
      assert.ok(capability);
      assert.ok(
        verify(
          null,
          Buffer.from(
            p2pCapabilitySigningPayload(
              keys[role].deviceId,
              1,
              PAIRED_DEVICE_RELAY_PRODUCT_ID,
              role,
            ),
          ),
          createPublicKey(keys[role].privateKey),
          Buffer.from(capability.signature, "base64"),
        ),
      );
    }
    assert.equal(main.child.exitCode, null);
    const { endpoint, capability } = JSON.parse(
      await readFile(join(host.control, "control.json"), "utf8"),
    );
    const prepare = (peerDeviceId) =>
      fetch(`${endpoint}/prepare`, {
        method: "POST",
        headers: { authorization: `Bearer ${capability}` },
        body: JSON.stringify({ runId: "peer-test", peerDeviceId, expiresAt: Date.now() + 30_000 }),
      });
    const hostRelay = connections.get("host");
    hostRelay.socket.send(JSON.stringify({ type: "revoked", byDeviceId: "f".repeat(32) }));
    assert.equal((await prepare("f".repeat(32))).status, 409);
    const prepared = await prepare(keys.main.deviceId);
    assert.equal(prepared.status, 200);
    const { descriptorPath } = await prepared.json();
    await readFile(descriptorPath);
    hostRelay.socket.send(JSON.stringify({ type: "revoked", byDeviceId: keys.main.deviceId }));
    await waitFor(() => host.output.stderr.includes("pair revoked"));
    host.child.stdin.end();
    assert.equal((await host.exited)[0], 0);
    await assert.rejects(readFile(descriptorPath), { code: "ENOENT" });
    await assert.rejects(readFile(join(host.control, "control.json")), { code: "ENOENT" });
    const restarted = start("host", hostBase, url, cert);
    assert.notEqual((await restarted.exited)[0], 0);
    assert.match(restarted.output.stderr, /pair revoked/);
    mainRelay.socket.terminate();
    await waitFor(() => connections.get("main") !== mainRelay);
    const reconnected = connections.get("main");
    reconnected.socket.send(
      JSON.stringify({ type: "auth_ack", deviceId: keys.main.deviceId, serverTs: Date.now() }),
    );
    await waitFor(() => reconnected.messages.some((message) => message.type === "pair-sync"));
    await configure("main", { host: publicIdentity(identity()), main: keys.main });
    assert.equal((await main.exited)[0], 1);
    assert.match(main.output.stderr, /identity configuration changed/);
  },
);
