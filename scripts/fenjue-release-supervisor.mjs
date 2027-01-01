import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_DURATION_MS = 60 * 60_000;
const RENEW_INTERVAL_MS = 5_000;
const DESCRIPTOR_PATH_ENV = "FENJUE_RELEASE_UPLOAD_DESCRIPTOR_PATH";
const DEADLINE_ENV = "FENJUE_RELEASE_DEADLINE_AT";
const PUBLISHER_BIN_ENV = "FENJUE_RELEASE_PUBLISHER_BIN";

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
  return {
    command: argv.slice(separator + 1),
    watchStdin: values["watch-stdin"],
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

async function runChild(label, command, { env, signal, capture = false }) {
  signal.throwIfAborted();
  const windows = process.platform === "win32";
  const [file, ...args] = command;
  // supervisor 留在 SSH 会话内，发布进程单独由 POSIX 进程组或 Windows Job 所有。
  const child = spawn(windows ? "pwsh" : file, windows ? windowsJobArgs(command) : args, {
    env,
    detached: !windows,
    stdio: [windows ? "pipe" : "ignore", capture ? "pipe" : "inherit", "inherit"],
    windowsHide: true,
  });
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
      await stopGroup(child.pid);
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

async function supervise({ command, watchStdin, bridge, publisher }, deadline) {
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
  try {
    // 先让已关闭的 SSH stdin 发出 EOF，然后才启动 helper 或发布进程。
    if (watchStdin) await new Promise((resolve) => setImmediate(resolve));
    signal.throwIfAborted();
    if (publisher) {
      if (
        publisher.wrapper &&
        !(await readFile(publisher.wrapper, "utf8")).includes(PUBLISHER_BIN_ENV)
      ) {
        throw new SupervisorError("release wrapper must support FENJUE_RELEASE_PUBLISHER_BIN");
      }
      publisherDir = await mkdtemp(join(tmpdir(), "fenjue-release-publisher-"));
      const filename = process.platform === "win32" ? "fenjue-release.exe" : "fenjue-release";
      const path = join(publisherDir, filename);
      await buildPublisher(publisher, path, env, signal);
      env[PUBLISHER_BIN_ENV] = path;
    }
    if (bridge) {
      prepareAttempted = true;
      env[DESCRIPTOR_PATH_ENV] = parseDescriptorPath(
        await runBridge(bridge, "prepare", env, signal),
      );
      renewal = renewLease(bridge, env, signal).catch((error) => controller.abort(error));
    }
    const result = await runChild("release command", command, { env, signal });
    signal.throwIfAborted();
    return result.code;
  } finally {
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
}

try {
  const startedAt = Date.now();
  if (!["darwin", "linux", "win32"].includes(process.platform)) {
    throw new SupervisorError("this supervisor requires macOS, Linux/WSL or Windows");
  }
  const invocation = parseInvocation(process.argv.slice(2));
  process.exitCode = await supervise(invocation, getDeadline(startedAt, process.env[DEADLINE_ENV]));
} catch (error) {
  console.error(`[release-supervisor] ${error.message}`);
  process.exitCode = error.exitCode ?? 1;
}
