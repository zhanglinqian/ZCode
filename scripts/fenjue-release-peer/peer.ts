import { unwatchFile, watchFile, type Stats } from "node:fs";
import { appendFile, lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { verifyDeviceMessage } from "../../packages/desktop/src/shared/paired-devices/deviceIdentity.js";
import { createRelayClient } from "../../packages/desktop/src/shared/paired-devices/relayClient.js";
import { createReleaseUploadEndpoint } from "../../packages/desktop/src/shared/paired-devices/release-upload/index.js";
import { startReleaseUploadControl } from "../../packages/desktop/src/shared/paired-devices/release-upload/control.js";
import { loadPeerConfig, parsePeerArgs, usage } from "./config.js";

function log(message: string) {
  process.stderr.write(`fenjue-release-peer: ${message}\n`);
}

/** gap-ack 预算环境变量解析：非法或缺省返回 undefined（用 endpoint 默认 5/128）；越界截到补丁上限。 */
function parseGapAckBudget(raw: string | undefined, max: number): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? Math.min(value, max) : undefined;
}

async function runPeer(options: ReturnType<typeof parsePeerArgs>) {
  const { role, base, relayUrl, interfaceName, controlDirectory, stunUrl } = options;
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    log("TLS certificate verification is required");
    return 1;
  }

  const shutdown = Promise.withResolvers<number>();
  let stopping = false;
  function stop(exitCode: number) {
    stopping = true;
    shutdown.resolve(exitCode);
  }
  const onShutdown = () => stop(0);
  process.once("SIGTERM", onShutdown);
  process.once("SIGINT", onShutdown);
  if (role === "host") {
    process.stdin.once("end", onShutdown);
    process.stdin.once("close", onShutdown);
    process.stdin.once("error", onShutdown);
    process.stdin.resume();
  }

  try {
    const config = await loadPeerConfig(base, role).catch(() => undefined);
    if (stopping) return await shutdown.promise;
    if (!config || config.revoked) {
      log(config ? "pair revoked" : "invalid or insecure identities.json");
      return 1;
    }
    const { self, peer, path, fingerprint, revokedPath } = config;
    let revoked = false;
    let revocation: Promise<void> | undefined;
    let authenticated = false;
    const online = Promise.withResolvers<void>();
    function revoke(persist: boolean) {
      if (revoked) return;
      revoked = true;
      const close = endpoint.revokePeer(peer.deviceId);
      const save = persist
        ? writeFile(revokedPath, "\n", { flag: "wx", mode: 0o600, flush: true })
        : undefined;
      revocation = Promise.allSettled([close, save]).then((results) => {
        if (results.some((result) => result.status === "rejected"))
          log("pair revocation cleanup failed");
        log(persist ? "pair revoked" : "identity configuration changed");
      });
    }

    const relay = createRelayClient({
      url: relayUrl,
      role,
      identity: async () => self,
      onOnline() {
        if (stopping || revoked) return;
        relay.syncPair(peer.deviceId);
        authenticated = true;
        online.resolve();
        log("relay authenticated");
      },
      onOffline() {
        if (authenticated && !stopping) log("relay disconnected");
        authenticated = false;
        endpoint.resetRelay();
      },
      onRevoked(deviceId) {
        if (authenticated && deviceId === peer.deviceId) revoke(true);
      },
      onReleaseUploadCapability(message) {
        if (authenticated && !revoked && !stopping) endpoint.handleCapability(message);
      },
      onReleaseUploadSignal(message) {
        if (authenticated && !revoked && !stopping) endpoint.handleSignal(message);
      },
      onReleaseUploadError(error) {
        endpoint.handleError(error);
        if (!error.requestId && error.code === "AUTH_FAILED") {
          log("relay authentication failed");
          stop(1);
        }
      },
      // Relay diagnostics may include input supplied by the remote server. Emit local lifecycle messages only.
      logger: { info() {}, warn() {} },
    });
    const endpoint = createReleaseUploadEndpoint({
      role,
      relay,
      pairedDeviceProductId: "fenjue",
      async resolvePeer(deviceId) {
        if (revoked || stopping || deviceId !== peer.deviceId) return undefined;
        onIdentityChanged(await lstat(path).catch(() => undefined));
        return !revoked && !stopping ? peer : undefined;
      },
      verifyPeerSignature: verifyDeviceMessage,
      getIdentity: async () => self,
      getStunUrls: async () => [stunUrl],
      interfaceName,
      receiveUploads: role === "main",
      enableSctpGapAckDelay: role === "main",
      gapAckDelayMs: parseGapAckBudget(process.env.FENJUE_RELEASE_UPLOAD_SCTP_GAP_ACK_MS, 120),
      gapAckMaxTsns: parseGapAckBudget(process.env.FENJUE_RELEASE_UPLOAD_SCTP_GAP_ACK_TSNS, 4096),
      onTelemetry(sample) {
        const line = JSON.stringify(sample);
        log(`upload-stats ${line}`);
        // 行渊接收端走 journald；构建机的 peer 有可写的 --base 目录，留一份跨轮可 grep 的文件。
        void appendFile(join(base, "upload-stats.jsonl"), `${line}\n`, { flag: "a" }).catch(
          () => {},
        );
      },
      tuneUploadSocket: true,
    });

    // The file is provisioned for a single pair. Any change closes its active lease/association
    // before restart can load a different authorization. Keep Main alive while RelayClient backs off.
    function onIdentityChanged(current: Stats | undefined) {
      if (
        !current ||
        current.dev !== fingerprint.dev ||
        current.ino !== fingerprint.ino ||
        current.mode !== fingerprint.mode ||
        current.uid !== fingerprint.uid ||
        current.size !== fingerprint.size ||
        current.mtimeMs !== fingerprint.mtimeMs ||
        current.ctimeMs !== fingerprint.ctimeMs
      ) {
        revoke(false);
        stop(1);
      }
    }
    watchFile(path, { interval: 1_000 }, onIdentityChanged);
    let stopControl: (() => Promise<void>) | undefined;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (controlDirectory) {
        stopControl = await startReleaseUploadControl({
          privateDirectory: controlDirectory,
          createEndpoint: async () => endpoint,
        });
      }
      onIdentityChanged(await lstat(path).catch(() => undefined));
      if (!stopping) {
        relay.start();
        if (role === "host") {
          startupTimer = setTimeout(() => {
            log("relay authentication timed out");
            stop(1);
          }, 10_000);
          await Promise.race([online.promise, shutdown.promise]);
          clearTimeout(startupTimer);
          if (!stopping && authenticated && !revoked) process.stdout.write("READY\n");
        }
      }
      return await shutdown.promise;
    } finally {
      clearTimeout(startupTimer);
      unwatchFile(path, onIdentityChanged);
      relay.stop();
      await revocation;
      if (stopControl) await stopControl();
      else await endpoint.dispose();
    }
  } finally {
    process.off("SIGTERM", onShutdown);
    process.off("SIGINT", onShutdown);
    if (role === "host") {
      process.stdin.pause();
      process.stdin.off("end", onShutdown);
      process.stdin.off("close", onShutdown);
      process.stdin.off("error", onShutdown);
    }
  }
}

async function main() {
  let options: ReturnType<typeof parsePeerArgs>;
  try {
    options = parsePeerArgs(process.argv.slice(2));
  } catch {
    log(usage);
    return 2;
  }
  try {
    return await runPeer(options);
  } catch {
    log("peer startup or cleanup failed");
    return 1;
  }
}

process.exitCode = await main();
