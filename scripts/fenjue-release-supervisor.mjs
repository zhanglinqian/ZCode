import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { constants, homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { beginLinuxRelease } from "./fenjue-release-linux-execution.mjs";
import { openUploadHook } from "./fenjue-release-upload-hook.mjs";

const execFileAsync = promisify(execFile);
const MAX_DURATION_MS = 60 * 60_000;
const RENEW_INTERVAL_MS = 5_000;
const DESCRIPTOR_PATH_ENV = "FENJUE_RELEASE_UPLOAD_DESCRIPTOR_PATH";
const DEADLINE_ENV = "FENJUE_RELEASE_DEADLINE_AT";
const PUBLISHER_BIN_ENV = "FENJUE_RELEASE_PUBLISHER_BIN";
const CONTROL_DIR_ENV = "FENJUE_RELEASE_UPLOAD_CONTROL_DIR";
const REQUIRE_P2P_ENV = "FENJUE_RELEASE_REQUIRE_P2P";
const P2P_RELAY = "wss://47.93.185.158/paired-relay/v1/ws";
const MAX_UPLOAD_ATTEMPTS = 3;
const UPLOAD_CONNECTION_LOST = 75;
const linuxReleaseScript = fileURLToPath(new URL("./fenjue-release-linux.mjs", import.meta.url));
const activeGroups = new Set();

class SupervisorError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function parseInvocation(argv) {
  const separator = argv.indexOf("--");
  if (separator < 0 || !argv[separator + 1]) {
    throw new SupervisorError("expected [options] -- COMMAND [ARG ...]");
  }
  const { values } = parseArgs({
    args: argv.slice(0, separator),
    options: {
      "watch-stdin": { type: "boolean" },
      "linux-release-id": { type: "string" },
      "linux-release-resume": { type: "boolean" },
      "require-p2p": { type: "boolean" },
      "publisher-head": { type: "string" },
      "publisher-go": { type: "string" },
      "publisher-wrapper": { type: "string" },
      "bridge-helper": { type: "string" },
      "run-id": { type: "string" },
      "peer-device-id": { type: "string" },
    },
  });
  const bridge = {
    helper: values["bridge-helper"],
    runId: values["run-id"],
    peerDeviceId: values["peer-device-id"],
  };
  const bridgeRequested = Object.values(bridge).some((value) => value !== undefined);
  if (
    bridgeRequested &&
    (!bridge.helper ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(bridge.runId ?? "") ||
      !bridge.peerDeviceId?.trim() ||
      !process.env.FENJUE_RELEASE_UPLOAD_CONTROL_DIR?.trim())
  ) {
    throw new SupervisorError(
      "bridge mode requires --bridge-helper, a valid --run-id, --peer-device-id and FENJUE_RELEASE_UPLOAD_CONTROL_DIR",
    );
  }
  const head = values["publisher-head"];
  const go = values["publisher-go"];
  const wrapper = values["publisher-wrapper"];
  if (
    (head !== undefined || go !== undefined || wrapper !== undefined) &&
    (!/^[a-f0-9]{40}$/.test(head ?? "") || !go)
  ) {
    throw new SupervisorError(
      "publisher build requires --publisher-head SHA and --publisher-go PATH",
    );
  }
  const requireP2P = values["require-p2p"];
  if (requireP2P && (!head || bridgeRequested)) {
    throw new SupervisorError(
      "--require-p2p requires a pinned publisher and manages its own bridge",
    );
  }
  const args = argv.slice(separator + 1);
  const runId = values["linux-release-id"];
  const resume = values["linux-release-resume"];
  if (
    (runId || resume) &&
    (!runId || !requireP2P || !values["watch-stdin"] || wrapper || args.length !== 7)
  ) {
    throw new SupervisorError(
      "Linux release requires strict P2P, SSH stdin, and release arguments",
    );
  }
  const [version, channel] = args;
  const attempt = resume ? 2 : 1;
  return {
    linuxRelease: runId ? { runId, attempt, version, channel, head } : undefined,
    command: runId
      ? [process.execPath, linuxReleaseScript, "publish", ...args, runId, String(attempt)]
      : args,
    watchStdin: values["watch-stdin"],
    requireP2P,
    bridge: bridgeRequested ? bridge : undefined,
    publisher: head ? { head, go, wrapper } : undefined,
  };
}

function getDeadline(startedAt, inherited) {
  const limit = startedAt + MAX_DURATION_MS;
  if (inherited === undefined) return limit;
  const deadline = Date.parse(inherited);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(inherited) ||
    !Number.isFinite(deadline)
  ) {
    throw new SupervisorError(`${DEADLINE_ENV} must be RFC3339`);
  }
  return Math.min(limit, deadline);
}

async function hasLiveGroupMember(pid) {
  const { stdout } = await execFileAsync("/bin/ps", ["-ax", "-o", "pgid=,stat="], {
    timeout: 1_000,
  });
  return stdout.split("\n").some((line) => {
    const [group, state] = line.trim().split(/\s+/);
    return Number(group) === pid && state && !state.startsWith("Z");
  });
}

async function signalGroup(pid, signal) {
  if (!pid) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") {
      // macOS 实测：SIGTERM 后进程组退出时，kill(-pgid, 0) 可能返回 EPERM。通过 ps 复核存活进程。
      const hasLiveMember = await hasLiveGroupMember(pid);
      if (!hasLiveMember || signal === 0) return hasLiveMember;
    }
    throw error;
  }
}

async function cleanGroup(pid) {
  await stopGroup(pid);
  activeGroups.delete(pid);
}

async function waitForGroupExit(pid) {
  const until = performance.now() + 1_000;
  while (await signalGroup(pid, 0)) {
    if (performance.now() >= until) return false;
    await delay(50);
  }
  return true;
}

async function stopGroup(pid) {
  if (!(await signalGroup(pid, "SIGTERM")) || (await waitForGroupExit(pid))) return;
  if (!(await signalGroup(pid, "SIGKILL")) || (await waitForGroupExit(pid))) return;

  // WSL 的 PID 1 可能暂时保留僵尸后代，复核组内是否还有存活进程。
  if (await hasLiveGroupMember(pid))
    throw new SupervisorError(`process group ${pid} did not terminate`);
}

function windowsJobArgs(command) {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    fileURLToPath(new URL("./fenjue-release-windows-runner.ps1", import.meta.url)),
    "-Node",
    process.execPath,
    "-Invocation",
    Buffer.from(JSON.stringify(command)).toString("base64"),
  ];
}

async function stopWindowsJob(child, closed) {
  child.stdin.end();
  const watchdog = new AbortController();
  try {
    const result = await Promise.race([closed, delay(8_000, null, { signal: watchdog.signal })]);
    if (result !== null) return result;
    child.kill(); // Job 的 kill-on-close 保证强杀 runner 时不会留下发布进程。
    throw new SupervisorError("Windows runner did not confirm Job exit");
  } finally {
    watchdog.abort();
  }
}

async function runChild(label, command, { cwd, env, signal, capture = false }) {
  signal.throwIfAborted();
  const windows = process.platform === "win32";
  const [file, ...args] = command;
  // supervisor 留在 SSH 会话内，发布进程单独由 POSIX 进程组或 Windows Job 所有。
  const child = spawn(windows ? "pwsh" : file, windows ? windowsJobArgs(command) : args, {
    cwd,
    env,
    detached: !windows,
    stdio: [windows ? "pipe" : "ignore", capture ? "pipe" : "inherit", "inherit"],
    windowsHide: true,
  });
  if (!windows && child.pid) activeGroups.add(child.pid);
  const closed = new Promise((resolve) => child.once("close", (code) => resolve({ code })));
  child.stdin?.on("error", () => {
    /* runner 退出时管道可能已关闭，结果由 close 确认。 */
  });
  let stdout = "";
  let completed = false;
  let onAbort;
  try {
    const result = await new Promise((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      child.once("error", (error) =>
        reject(new SupervisorError(`${label} failed to start (${error.code})`)),
      );
      child.once(capture ? "close" : "exit", (code, exitSignal) => {
        resolve({ code: code ?? 128 + constants.signals[exitSignal], stdout });
      });
      if (capture) {
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          stdout += chunk;
          if (stdout.length > 16_384) {
            child.stdout.destroy();
            reject(new SupervisorError(`${label} returned too much output`));
          }
        });
        child.stdout.once("error", () =>
          reject(new SupervisorError(`${label} output could not be read`)),
        );
      }
    });
    completed = true;
    return result;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (windows) {
      const { code } = await stopWindowsJob(child, closed);
      if (!completed && child.pid && code !== 0) {
        throw new SupervisorError(`${label}: Windows runner did not confirm cancellation`);
      }
    } else {
      await cleanGroup(child.pid);
    }
    child.stdout?.destroy();
  }
}

async function runBridge(bridge, action, env, signal) {
  const argv = [bridge.helper, "bridge", action, "-run-id", bridge.runId];
  if (action === "prepare") {
    argv.push("-peer-device-id", bridge.peerDeviceId, "-expires-at", env[DEADLINE_ENV]);
  }
  const label = `bridge ${action}`;
  const timeout = AbortSignal.timeout(action === "prepare" ? 10_000 : 4_000);
  const result = await runChild(label, argv, {
    env,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    capture: action === "prepare",
  }).catch((error) => {
    if (error === timeout.reason) throw new SupervisorError(`${label} timed out`);
    throw error;
  });
  if (result.code !== 0) throw new SupervisorError(`${label} exited with code ${result.code}`);
  return result.stdout;
}

function parseDescriptorPath(stdout) {
  const descriptorPath = stdout.replace(/\r?\n$/, "");
  if (
    !isAbsolute(descriptorPath) ||
    /[\r\n]/.test(descriptorPath) ||
    descriptorPath.includes("\0")
  ) {
    throw new SupervisorError("bridge prepare must return an absolute descriptorPath");
  }
  return descriptorPath;
}

async function renewLease(bridge, env, signal) {
  let nextRenewal = performance.now() + RENEW_INTERVAL_MS;
  while (!signal.aborted) {
    await delay(Math.max(0, nextRenewal - performance.now()), undefined, { signal });
    await runBridge(bridge, "renew", env, signal);
    nextRenewal += RENEW_INTERVAL_MS;
  }
}

async function buildPublisher({ head, go }, path, env, signal) {
  const verifyHead = async () => {
    const git = await runChild("verify pinned publisher source", ["git", "rev-parse", "HEAD"], {
      env,
      signal,
      capture: true,
    });
    if (git.code !== 0 || git.stdout.trim() !== head) {
      throw new SupervisorError("publisher source does not match the pinned commit");
    }
    const status = await runChild(
      "verify publisher worktree",
      [
        "git",
        "status",
        "--porcelain",
        "--untracked-files=all",
        "--",
        "services/release-publisher/production",
      ],
      { env, signal, capture: true },
    );
    if (status.code !== 0 || status.stdout.trim()) {
      throw new SupervisorError("publisher source has local changes");
    }
  };
  await verifyHead();
  const result = await runChild(
    "build pinned publisher",
    [
      go,
      "-C",
      "services/release-publisher/production",
      "build",
      "-mod=readonly",
      "-o",
      path,
      "./cmd/fenjue-release",
    ],
    { env, signal },
  );
  if (result.code !== 0)
    throw new SupervisorError(`publisher build exited with code ${result.code}`);
  await verifyHead();
}

async function readHostConfig(base) {
  let config;
  try {
    config = JSON.parse(await readFile(join(base, "config.json"), "utf8"));
  } catch {
    throw new SupervisorError("P2P Host config.json is missing or invalid");
  }
  if (
    typeof config?.interfaceName !== "string" ||
    !config.interfaceName.trim() ||
    /[\r\n]/.test(config.interfaceName) ||
    config.interfaceName.includes("\0") ||
    typeof config.peerDeviceId !== "string" ||
    !/^[a-f0-9]{32}$/.test(config.peerDeviceId)
  ) {
    throw new SupervisorError("P2P Host config.json requires interfaceName and peerDeviceId");
  }
  return config;
}

function startHost(base, config, env, controller) {
  const windows = process.platform === "win32";
  const child = spawn(
    process.execPath,
    [
      join(base, "peer.mjs"),
      "--role",
      "host",
      "--base",
      base,
      "--relay",
      P2P_RELAY,
      "--interface",
      config.interfaceName,
      "--control-dir",
      env[CONTROL_DIR_ENV],
    ],
    {
      env,
      detached: !windows,
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    },
  );
  if (!windows && child.pid) activeGroups.add(child.pid);
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.stdin.on("error", () => {
    // Host 已退出时 stdin 可能已关闭，由进程事件报告退出。
  });
  let sawReady = false;
  const ready = new Promise((resolve) => {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (line === "READY") {
        sawReady = true;
        resolve();
      }
    });
  });
  child.once("error", () => controller.abort(new SupervisorError("P2P Host failed to start")));
  child.once("exit", () => {
    controller.abort(
      new SupervisorError(sawReady ? "P2P Host exited" : "P2P Host exited before READY"),
    );
  });
  return {
    ready,
    async stop() {
      child.stdin.end();
      const timer = new AbortController();
      try {
        const exited = await Promise.race([
          closed.then(() => true),
          delay(2_000, false, { signal: timer.signal }),
        ]);
        if (!windows) await cleanGroup(child.pid);
        if (exited) return;
        if (windows) child.kill();
        const confirmed = await Promise.race([
          closed.then(() => true),
          delay(2_000, false, { signal: timer.signal }),
        ]);
        if (!confirmed) throw new SupervisorError("P2P Host did not exit");
      } finally {
        timer.abort();
      }
    },
  };
}

async function waitForHost(host, signal) {
  const timeout = AbortSignal.timeout(15_000);
  const startup = AbortSignal.any([signal, timeout]);
  startup.throwIfAborted();
  let abort;
  try {
    await Promise.race([
      host.ready,
      new Promise((_, reject) => {
        abort = () =>
          reject(timeout.aborted ? new SupervisorError("P2P Host READY timed out") : signal.reason);
        startup.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    startup.removeEventListener("abort", abort);
  }
  signal.throwIfAborted();
}

async function uploadWithLeaseRetry(args, cwd, peerDeviceId, env, signal) {
  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt++) {
    const bridge = { helper: env[PUBLISHER_BIN_ENV], peerDeviceId, runId: randomUUID() };
    const lease = new AbortController();
    const leaseSignal = AbortSignal.any([signal, lease.signal]);
    let renewal;
    let result;
    let stopError;
    signal.throwIfAborted();
    try {
      const descriptor = parseDescriptorPath(await runBridge(bridge, "prepare", env, leaseSignal));
      renewal = renewLease(bridge, env, leaseSignal).catch((error) => lease.abort(error));
      result = await runChild("publisher upload", [bridge.helper, ...args], {
        cwd,
        env: { ...env, [DESCRIPTOR_PATH_ENV]: descriptor },
        signal: leaseSignal,
      });
      leaseSignal.throwIfAborted();
    } finally {
      lease.abort();
      await renewal;
      try {
        await runBridge(bridge, "stop", env);
      } catch (error) {
        stopError = error;
        console.error(`[release-supervisor] ${error.message}; Host will close`);
      }
    }
    signal.throwIfAborted();
    if (stopError) throw stopError;
    if (result.code !== UPLOAD_CONNECTION_LOST || attempt === MAX_UPLOAD_ATTEMPTS)
      return result.code;
    // CLI 只在 Host 确认连接故障时返回 75。释放旧租约后由 CLI 重新查询持久 offset。
    console.error(
      `[release-supervisor] P2P disconnected; renewing upload path (${attempt + 1}/${MAX_UPLOAD_ATTEMPTS})`,
    );
  }
}

async function supervise(
  { command, watchStdin, requireP2P, bridge, publisher, linuxRelease },
  deadline,
  onCleanup,
) {
  const env = { ...process.env, [DEADLINE_ENV]: new Date(deadline).toISOString() };
  delete env[DESCRIPTOR_PATH_ENV];
  delete env[PUBLISHER_BIN_ENV];
  const controller = new AbortController();
  const { signal } = controller;
  const onDeadline = () => controller.abort(new SupervisorError("release deadline reached", 124));
  const remaining = deadline - Date.now();
  if (remaining <= 0) onDeadline();
  signal.throwIfAborted();
  const deadlineTimer = setTimeout(onDeadline, remaining);
  const onStdinEnd = () => controller.abort(new SupervisorError("SSH stdin closed", 129));
  const signalHandlers = ["SIGHUP", "SIGINT", "SIGTERM"].map((name) => {
    const handleSignal = () =>
      controller.abort(new SupervisorError(`received ${name}`, 128 + constants.signals[name]));
    process.on(name, handleSignal);
    return [name, handleSignal];
  });

  if (watchStdin) {
    process.stdin.on("end", onStdinEnd);
    process.stdin.on("error", onStdinEnd);
    process.stdin.resume();
  }

  let prepareAttempted = false;
  let renewal;
  let publisherDir;
  let controlDir;
  let host;
  let uploadHook;
  let finishLinuxRelease;
  try {
    // 先让已关闭的 SSH stdin 发出 EOF，然后才启动 helper 或发布进程。
    if (watchStdin) await new Promise((resolve) => setImmediate(resolve));
    signal.throwIfAborted();
    if (linuxRelease) finishLinuxRelease = await beginLinuxRelease({ ...linuxRelease, deadline });
    if (publisher) {
      if (publisher.wrapper) {
        const wrapper = await readFile(publisher.wrapper, "utf8");
        if (!wrapper.includes(PUBLISHER_BIN_ENV)) {
          throw new SupervisorError("release wrapper must support FENJUE_RELEASE_PUBLISHER_BIN");
        }
        if (
          requireP2P &&
          !["FENJUE_RELEASE_UPLOAD_NODE", "FENJUE_RELEASE_UPLOAD_SCRIPT"].every((name) =>
            wrapper.includes(name),
          )
        ) {
          throw new SupervisorError("release wrapper must support the supervised P2P upload hook");
        }
      }
      publisherDir = await mkdtemp(join(tmpdir(), "fenjue-release-publisher-"));
      const filename = process.platform === "win32" ? "fenjue-release.exe" : "fenjue-release";
      const path = join(publisherDir, filename);
      await buildPublisher(publisher, path, env, signal);
      env[PUBLISHER_BIN_ENV] = path;
    }
    if (requireP2P) {
      const base = join(homedir(), ".fenjue-release", "p2p");
      const config = await readHostConfig(base);
      if (process.platform === "win32") {
        const routeHelper = join(base, "fenjue-route-helper.exe");
        await access(routeHelper).catch(() => {
          throw new SupervisorError(
            "P2P Host requires fenjue-route-helper.exe in its base directory",
          );
        });
        env.FENJUE_RELEASE_UPLOAD_ROUTE_HELPER = routeHelper;
      }
      // Windows 从用户 profile 继承 DACL，Host 在写入 capability 前复核权限。
      controlDir = await mkdtemp(join(homedir(), ".fenjue-release-control-"));
      env[CONTROL_DIR_ENV] = controlDir;
      env[REQUIRE_P2P_ENV] = "1";
      signal.throwIfAborted();
      host = startHost(base, config, env, controller);
      await waitForHost(host, signal);
      uploadHook = await openUploadHook((args, cwd) =>
        uploadWithLeaseRetry(args, cwd, config.peerDeviceId, env, signal),
      );
    }
    if (bridge) {
      prepareAttempted = true;
      env[DESCRIPTOR_PATH_ENV] = parseDescriptorPath(
        await runBridge(bridge, "prepare", env, signal),
      );
      renewal = renewLease(bridge, env, signal).catch((error) => controller.abort(error));
    }
    const result = await runChild("release command", command, {
      env: { ...env, ...uploadHook?.env },
      signal,
    });
    signal.throwIfAborted();
    if (uploadHook) {
      const uploadExit = uploadHook.exitCode;
      if (result.code === 0 && uploadExit === undefined) {
        throw new SupervisorError("release command did not invoke the supervised P2P upload hook");
      }
      if (uploadExit && result.code !== uploadExit) {
        throw new SupervisorError(
          "release wrapper did not propagate the upload exit code",
          uploadExit,
        );
      }
    }
    return result.code;
  } finally {
    const sshEnded = signal.reason instanceof SupervisorError && signal.reason.exitCode === 129;
    controller.abort();
    clearTimeout(deadlineTimer);
    await renewal;
    if (prepareAttempted || renewal) {
      try {
        await runBridge(bridge, "stop", env);
      } catch (error) {
        console.error(`[release-supervisor] ${error.message}; Host lease will expire`);
      }
    }
    try {
      await uploadHook?.close();
      await host?.stop();
      if (controlDir) await rm(controlDir, { recursive: true, force: true });
    } finally {
      if (publisherDir) {
        // 只删除本次 mkdtemp 产生的独立构建目录。
        await rm(publisherDir, { recursive: true, force: true });
      }
      if (watchStdin) {
        process.stdin.pause();
        process.stdin.off("end", onStdinEnd);
        process.stdin.off("error", onStdinEnd);
      }
      for (const [name, listener] of signalHandlers) process.off(name, listener);
    }
    if (finishLinuxRelease) {
      // 取消期间 hook 可能丢失子命令的错误，仍须逐一确认已启动的进程组退出。
      onCleanup((exitCode) => {
        if (activeGroups.size !== 0)
          throw new SupervisorError("Linux release process group cleanup is unconfirmed");
        return finishLinuxRelease(exitCode, sshEnded);
      });
    }
  }
}

let finishLinuxRelease;
try {
  const startedAt = Date.now();
  if (!["darwin", "linux", "win32"].includes(process.platform)) {
    throw new SupervisorError("this supervisor requires macOS, Linux/WSL or Windows");
  }
  const invocation = parseInvocation(process.argv.slice(2));
  process.exitCode = await supervise(
    invocation,
    getDeadline(startedAt, process.env[DEADLINE_ENV]),
    (finish) => {
      finishLinuxRelease = finish;
    },
  );
} catch (error) {
  console.error(`[release-supervisor] ${error.message}`);
  process.exitCode = error.exitCode ?? 1;
}

if (finishLinuxRelease) {
  try {
    await finishLinuxRelease(process.exitCode);
  } catch (error) {
    console.error(`[release-supervisor] Linux cleanup receipt write failed: ${error.message}`);
    process.exitCode = 1;
  }
}
