import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { canResumeLinuxRelease } from "./fenjue-release-linux-execution.mjs";

const quoteBash = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const quotePowerShell = (value) => "'" + value.replaceAll("'", "''") + "'";

function getCommand(argv) {
  const [host, shell, cwd, ...command] = argv;
  if (host === "--local" && shell)
    return { file: process.execPath, args: argv.slice(1), local: true };
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(host ?? "") ||
    !cwd ||
    !command[0] ||
    !["bash", "pwsh"].includes(shell)
  ) {
    console.error(
      "usage: fenjue-release-launcher.mjs --local SUPERVISOR [ARG ...] | HOST bash|pwsh CWD COMMAND [ARG ...]",
    );
    process.exit(1);
  }
  let exitMarker;
  let remote;
  if (shell === "pwsh") {
    // ROG-9 的 SSH 默认 shell 将非零码归一为 1，执行端 supervisor 退出后回传原码。
    exitMarker = `__fenjue_release_exit_${randomUUID()}__=`;
    const script = `$ErrorActionPreference = 'Stop'; $PSNativeCommandUseErrorActionPreference = $false; Set-Location -LiteralPath ${quotePowerShell(cwd)}; & ${command.map(quotePowerShell).join(" ")}; [Console]::WriteLine(); [Console]::WriteLine('${exitMarker}' + $LASTEXITCODE)`;
    remote = `pwsh -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
  } else {
    remote = `cd ${quoteBash(cwd)} && exec ${command.map(quoteBash).join(" ")}`;
  }
  return {
    file: "ssh",
    args: ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, remote],
    exitMarker,
    local: false,
  };
}

const deadlineEnv = "FENJUE_RELEASE_DEADLINE_AT";
const linuxScript = "scripts/fenjue-release-linux.mjs";
const linuxSealNeedsVerification = 76;

async function runLinuxSsh(host, cwd, command, options = {}) {
  const { file, args } = getCommand([host, "bash", cwd, ...command]);
  args.unshift("-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2");
  options.signal?.throwIfAborted();
  const child = spawn(file, args, {
    stdio: [options.query ? "ignore" : "pipe", options.query ? "pipe" : "inherit", "inherit"],
    windowsHide: true,
  });
  let output = "";
  child.stdout?.setEncoding("utf8").on("data", (text) => {
    output = (output + text).slice(-16_384);
  });
  child.stdin?.on("error", () => child.stdin.destroy());
  const nudge =
    process.platform === "win32" &&
    child.stdin &&
    setInterval(() => {
      if (child.stdin.writable && !child.stdin.writableNeedDrain) child.stdin.write("\n");
    }, 250);
  const cancel = () => (options.query ? child.kill() : child.stdin.end());
  options.signal?.addEventListener("abort", cancel, { once: true });
  const timer = options.query && setTimeout(() => child.kill("SIGKILL"), 15_000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    options.signal?.throwIfAborted();
    if (options.query) return code === 0 ? JSON.parse(output) : null;
    return code ?? 255;
  } finally {
    clearTimeout(timer);
    clearInterval(nudge);
    options.signal?.removeEventListener("abort", cancel);
  }
}

async function runLinuxRelease([host, cwd, node, head, ...releaseArgs]) {
  const [version, channel] = releaseArgs;
  if (!node || !/^[a-f0-9]{40}$/.test(head ?? "") || releaseArgs.length !== 7) {
    throw new Error(
      "expected --wsl-linux HOST CWD NODE SHA VERSION CHANNEL EXPECTED UPDATE_KEY CERT_DIR ENDPOINT PUBLIC_ROOT",
    );
  }
  const runId = randomUUID();
  const startDeadline = Date.now() + 60 * 60_000;
  const control = new AbortController();
  const { signal } = control;
  const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((name) => {
    const cancel = () =>
      control.abort(
        Object.assign(new Error(`received ${name}`), { exitCode: 128 + constants.signals[name] }),
      );
    process.on(name, cancel);
    return [name, cancel];
  });
  const start = (deadline, resume) =>
    runLinuxSsh(
      host,
      cwd,
      [
        "env",
        `${deadlineEnv}=${new Date(deadline).toISOString()}`,
        node,
        "scripts/fenjue-release-supervisor.mjs",
        "--watch-stdin",
        "--require-p2p",
        "--publisher-head",
        head,
        "--publisher-go",
        "go",
        "--linux-release-id",
        runId,
        ...(resume ? ["--linux-release-resume"] : []),
        "--",
        ...releaseArgs,
      ],
      { signal },
    );
  async function settled(attempt, deadline, ambiguous) {
    do {
      const status = await runLinuxSsh(
        host,
        cwd,
        [node, linuxScript, "status", version, runId, String(attempt)],
        { signal, query: true },
      );
      if (status && status.state !== "running") return status;
      if (!ambiguous || Date.now() >= deadline) return null;
      await delay(2_000, undefined, { signal });
    } while (Date.now() < deadline);
    return null;
  }
  const sameTarget = (status, attempt, deadline) =>
    status?.record?.runId === runId &&
    status.record.attempt === attempt &&
    status.record.head === head &&
    status.record.version === version &&
    status.record.channel === channel &&
    status.record.deadline <= deadline;
  const sealMayHaveRun = (status, attempt, deadline) =>
    sameTarget(status, attempt, deadline) &&
    ["cleaned", "expired"].includes(status.state) &&
    ["sealing", "sealed"].includes(status.record.phase);
  try {
    let code = await start(startDeadline, false);
    if (code === 0) return code;
    const ambiguous = code === 255 || code === 129;
    if (ambiguous)
      console.error(`[release-launcher] SSH result unknown; checking Linux execution ${runId}`);
    const original = await settled(1, startDeadline, ambiguous);
    if (sealMayHaveRun(original, 1, startDeadline)) return linuxSealNeedsVerification;
    if (
      !ambiguous ||
      !sameTarget(original, 1, startDeadline) ||
      !canResumeLinuxRelease(original, { head, channel, deadline: original.record.deadline })
    ) {
      if (ambiguous)
        console.error("[release-launcher] original Linux execution did not authorize recovery");
      return code === linuxSealNeedsVerification ? 1 : code;
    }
    const { deadline } = original.record;
    console.error(
      `[release-launcher] resuming Linux execution ${runId} once under its original deadline`,
    );
    code = await start(deadline, true);
    if (code === 0) return code;
    const recovery = await settled(2, deadline, code === 255 || code === 129);
    if (sealMayHaveRun(recovery, 2, deadline)) return linuxSealNeedsVerification;
    return code === linuxSealNeedsVerification ? 1 : code;
  } finally {
    for (const [name, cancel] of handlers) process.off(name, cancel);
  }
}

function runLauncher(argv) {
  const { file, args, local, exitMarker } = getCommand(argv);
  const windows = process.platform === "win32";
  // world.run 的 750ms 强杀升级只作用于 launcher 的进程组。本机 POSIX supervisor 通过
  // EOF 获知 launcher 退出，并有自己的时间确认发布进程已清理。远端 supervisor 留在 SSH 会话内。
  const child = spawn(file, args, {
    detached: local && !windows,
    stdio: ["pipe", exitMarker ? "pipe" : "inherit", "inherit"],
    windowsHide: true,
  });
  let remoteExitCode;
  if (exitMarker) {
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      if (line.startsWith(exitMarker)) {
        const value = line.slice(exitMarker.length);
        remoteExitCode =
          /^(0|[1-9][0-9]{0,2})$/.test(value) && Number(value) <= 255 ? Number(value) : undefined;
      } else {
        process.stdout.write(`${line}\n`);
      }
    });
  }
  // Windows OpenSSH 可能阻塞在同步 stdin 读取，定期唤醒使它继续收取远端输出和退出状态。
  const nudgeStdin =
    windows && !local
      ? setInterval(() => {
          if (child.stdin.writable && !child.stdin.writableNeedDrain) child.stdin.write("\n");
        }, 250)
      : undefined;
  nudgeStdin?.unref();
  child.stdin.on("error", (error) => {
    if (error.code !== "EPIPE")
      console.error(`[release-launcher] control pipe failed: ${error.code ?? error.message}`);
    child.stdin.destroy();
  });
  const handlers = new Map(
    ["SIGINT", "SIGTERM", "SIGHUP"].map((name) => {
      const handler = () => {
        if (local && !windows) child.kill(name);
        else child.stdin.end();
      };
      process.on(name, handler);
      return [name, handler];
    }),
  );
  child.once("error", (error) => {
    console.error(`[release-launcher] failed to start ${file}: ${error.code ?? error.message}`);
  });
  child.once("close", (code, signal) => {
    clearInterval(nudgeStdin);
    for (const [name, handler] of handlers) process.off(name, handler);
    if (exitMarker && code === 0 && remoteExitCode === undefined) {
      console.error("[release-launcher] Windows supervisor did not return a confirmed exit code");
    }
    process.exitCode =
      code === 0 && exitMarker
        ? (remoteExitCode ?? 1)
        : (code ?? (signal ? 128 + constants.signals[signal] : 1));
  });
}

const argv = process.argv.slice(2);
if (argv[0] === "--wsl-linux") {
  try {
    process.exitCode = await runLinuxRelease(argv.slice(1));
  } catch (error) {
    console.error(`[release-launcher] ${error.message}`);
    process.exitCode = (error.name === "AbortError" ? error.cause?.exitCode : error.exitCode) ?? 1;
  }
} else {
  runLauncher(argv);
}
