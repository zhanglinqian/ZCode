// Fen Jue Linux 更新安装的提权中转。纯函数为主、无 Electron 依赖，便于单测。
//
// 规格见 docs/desktop/fen-jue-product-identity.md「Linux 更新安装的提权中转（2026-12-20 修复）」。
//
// 修复原因：从桌面启动的焚诀主进程带 NoNewPrivs=1，子进程全部继承；带该标志的进程 exec
// setuid 程序不会提权。electron-updater（6.8.10）安装 deb 时在主进程内同步执行
// `pkexec --disable-internal-agent /bin/bash -c 'dpkg -i <deb>'`，于是必然报
// `pkexec must be setuid root`（退出码 127）。安装失败后应用被重启回旧版本，旧版本再次
// 发现更新，表现为「反复提示更新、重启完还是老版本」（2026-12-20 行渊与 550w 两台 Deepin 25
// 的日志与 /proc 证据一致）。
//
// 修复依据（550w 实测）：同一个二进制从终端启动时主进程标志为 0；带标志的进程经
// `systemd-run --user` 另起的进程标志为 0，pkexec 越过 setuid 检查进入认证阶段。
//
// 做法：只包装 electron-updater 的 spawnSyncLog——它最终那次提权调用的 argv 前面加上
// `systemd-run` 与固定选项。提权工具的选择（determineSudoCommand，pkexec 优先）、提示语、
// `/bin/bash -c` 的引号包装都是上游的输出，这里不复制，避免与上游漂移。--wait 保持同步，
// 非零退出码与 stderr 照旧回到 electron-updater；安装时序与失败恢复不变。

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SYSTEMD_RUN = "systemd-run";

/** --user 由用户级 systemd 另起进程；--quiet 不打印单元名；--wait 同步等待并把单元退出码带回；
 * --pipe 让子命令的 stdout/stderr 回到本进程（spawnSyncLog 靠 stderr 记录失败原因）；
 * --collect 在失败单元结束后回收，不留下 failed 单元。 */
export const SYSTEMD_RUN_RELAY_ARGS: readonly string[] = [
  "--user",
  "--quiet",
  "--wait",
  "--pipe",
  "--collect",
];

type SpawnSyncLog = (cmd: string, args?: string[], env?: Record<string, string>) => string;

/** 只需要 electron-updater 实例上的这一个方法；安装状态与错误处理仍由 autoUpdater 持有。 */
export interface LinuxDebInstallRelayTarget {
  spawnSyncLog: SpawnSyncLog;
}

/**
 * 是否是 electron-updater 的提权调用本身。
 *
 * 上游两种形态都以 `<提权工具…> [/bin/bash | "/bin/bash] -c <命令>` 结尾（LinuxUpdater 的
 * runCommandWithSudoIfNeeded）；`command -v` 探测、以 root 直接执行的 `dpkg` 都不是这个形状，
 * 不会被中转。
 */
export function isPrivilegedShellInvocation(cmd: string, args: readonly string[]): boolean {
  if (args.length < 3) return false;
  const shell = args.at(-3) ?? "";
  const flag = args.at(-2);
  return shell.replace(/^"/, "") === "/bin/bash" && flag === "-c";
}

export function buildSystemdRelayCommand(cmd: string, args: readonly string[]): string[] {
  return [SYSTEMD_RUN, ...SYSTEMD_RUN_RELAY_ARGS, cmd, ...args];
}

/**
 * 把目标实例的 spawnSyncLog 换成经 systemd 中转的版本，返回新函数。
 * 其余调用原样交给原函数。
 */
export function wrapSpawnSyncLogWithRelay(original: SpawnSyncLog): SpawnSyncLog {
  return (cmd, args = [], env) => {
    if (!isPrivilegedShellInvocation(cmd, args)) return original(cmd, args, env);
    const relayed = buildSystemdRelayCommand(cmd, args);
    return original(SYSTEMD_RUN, relayed.slice(1), env);
  };
}

const RELAY_PROBE_TIMEOUT_MS = 5_000;

/** 中转是否可用：systemd-run 存在、用户级 systemd 可达、--wait 能带回退出码。 */
export async function probeSystemdRunRelay(): Promise<void> {
  // execFile 不接受 stdio，输出已通过管道收集；不传 windowsHide 之类的无效选项以通过类型检查。
  await execFileAsync(SYSTEMD_RUN, [...SYSTEMD_RUN_RELAY_ARGS, "/bin/true"], {
    timeout: RELAY_PROBE_TIMEOUT_MS,
  });
}

export interface RelayLinuxDebInstallOptions {
  /** 当前进程的 uid；0 表示以 root 运行，electron-updater 本就直接执行，不需要提权。 */
  uid: number | undefined;
  probe?: () => Promise<void>;
  log?: { info(message: string): void; warn(message: string): void };
}

/**
 * 给 Linux 打包态的 DebUpdater 实例装上中转。返回是否已装上。
 *
 * 三种情况保持修复前的行为、不做包装：以 uid 0 运行；systemd-run 不存在或用户级 systemd
 * 不可达（探测非零 / 超时）。回退只记日志，不影响更新流程。
 */
export async function relayLinuxDebPrivilegedInstall(
  target: LinuxDebInstallRelayTarget,
  options: RelayLinuxDebInstallOptions,
): Promise<boolean> {
  const log = options.log;
  if (options.uid === 0) {
    log?.info("[auto-update] linux deb install relay skipped: running as root");
    return false;
  }
  try {
    await (options.probe ?? probeSystemdRunRelay)();
  } catch (error) {
    log?.warn(
      `[auto-update] linux deb install relay unavailable, falling back to direct privilege helper: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
  target.spawnSyncLog = wrapSpawnSyncLogWithRelay(target.spawnSyncLog.bind(target));
  log?.info(
    "[auto-update] linux deb install relay enabled: privileged install runs via systemd-run --user",
  );
  return true;
}
