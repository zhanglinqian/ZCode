import { describe, expect, it, vi } from "vitest";
import {
  SYSTEMD_RUN_RELAY_ARGS,
  buildSystemdRelayCommand,
  isPrivilegedShellInvocation,
  relayLinuxDebPrivilegedInstall,
  wrapSpawnSyncLogWithRelay,
} from "../src/main/linuxDebInstallRelay.js";

/**
 * Linux 更新安装的提权中转（docs/desktop/fen-jue-product-identity.md「Linux 更新安装的提权中转」）。
 *
 * Bug 原因：从桌面启动的主进程带 NoNewPrivs=1，electron-updater 在主进程内执行的
 * `pkexec … /bin/bash -c 'dpkg -i <deb>'` 无法提权（`pkexec must be setuid root`），
 * 安装失败后应用被重启回旧版本。
 *
 * 不变量：
 * - 只有 electron-updater 的那次提权调用被中转；`command -v` 探测与以 root 直接执行的不受影响。
 * - 中转只在原 argv 前加 `systemd-run` 与固定选项，不改写上游给出的任何参数。
 * - 以 uid 0 运行、systemd-run 探测失败时保持修复前的行为（不包装）。
 * - 子命令的非零退出码仍以异常回到调用方（electron-updater 靠它判定安装失败）。
 */

// electron-updater 6.8.10 LinuxUpdater.runCommandWithSudoIfNeeded 的两种真实形态：
// pkexec / sudo 不加外层引号；kdesudo / gksudo 把 `/bin/bash -c '…'` 整体包进双引号。
const PKEXEC_INSTALL = [
  "pkexec",
  ["--disable-internal-agent", "/bin/bash", "-c", "'dpkg -i /x/a.deb'"],
] as const;
const KDESUDO_INSTALL = [
  "kdesudo",
  ["--comment", '"Fen Jue would like to update"', "-c", '"/bin/bash', "-c", "'dpkg -i /x/a.deb'\""],
] as const;

type Call = { cmd: string; args: string[]; env: unknown };

function recordingSpawn(result: () => string = () => "") {
  const calls: Call[] = [];
  const spawnSyncLog = (cmd: string, args: string[] = [], env?: Record<string, string>) => {
    calls.push({ cmd, args, env });
    return result();
  };
  return { calls, spawnSyncLog };
}

describe("提权调用的识别", () => {
  it("pkexec 与 kdesudo 两种形态都是提权调用", () => {
    expect(isPrivilegedShellInvocation(PKEXEC_INSTALL[0], [...PKEXEC_INSTALL[1]])).toBe(true);
    expect(isPrivilegedShellInvocation(KDESUDO_INSTALL[0], [...KDESUDO_INSTALL[1]])).toBe(true);
  });

  it("`command -v` 探测不是提权调用", () => {
    expect(isPrivilegedShellInvocation("command", ["-v", "pkexec"])).toBe(false);
  });

  it("以 root 直接执行 dpkg 不是提权调用", () => {
    expect(isPrivilegedShellInvocation("dpkg", ["-i", "/x/a.deb"])).toBe(false);
    expect(isPrivilegedShellInvocation("apt-get", ["install", "-f", "-y"])).toBe(false);
  });

  it("参数不足或不是 bash -c 结尾的不算", () => {
    expect(isPrivilegedShellInvocation("pkexec", ["--disable-internal-agent"])).toBe(false);
    expect(isPrivilegedShellInvocation("pkexec", ["/bin/bash", "-x", "x"])).toBe(false);
    expect(isPrivilegedShellInvocation("pkexec", ["/bin/sh", "-c", "'dpkg -i /x/a.deb'"])).toBe(
      false,
    );
  });
});

describe("中转命令的形态", () => {
  it("只在原命令前加 systemd-run 与固定选项", () => {
    expect(buildSystemdRelayCommand(PKEXEC_INSTALL[0], [...PKEXEC_INSTALL[1]])).toEqual([
      "systemd-run",
      ...SYSTEMD_RUN_RELAY_ARGS,
      PKEXEC_INSTALL[0],
      ...PKEXEC_INSTALL[1],
    ]);
    // 原参数逐项不变（含引号包装的那一个整体参数）
    expect(
      buildSystemdRelayCommand(KDESUDO_INSTALL[0], [...KDESUDO_INSTALL[1]]).slice(
        1 + SYSTEMD_RUN_RELAY_ARGS.length,
      ),
    ).toEqual([KDESUDO_INSTALL[0], ...KDESUDO_INSTALL[1]]);
  });

  it("固定选项逐项确定：同步等待、回传输出、回收失败单元", () => {
    expect(SYSTEMD_RUN_RELAY_ARGS).toEqual(["--user", "--quiet", "--wait", "--pipe", "--collect"]);
  });
});

describe("spawnSyncLog 的包装", () => {
  it("提权调用经 systemd-run 执行，原参数原样跟在后面", () => {
    const inner = recordingSpawn();
    const wrapped = wrapSpawnSyncLogWithRelay(inner.spawnSyncLog);
    wrapped(PKEXEC_INSTALL[0], [...PKEXEC_INSTALL[1]]);
    expect(inner.calls).toEqual([
      {
        cmd: "systemd-run",
        args: [...SYSTEMD_RUN_RELAY_ARGS, PKEXEC_INSTALL[0], ...PKEXEC_INSTALL[1]],
        env: undefined,
      },
    ]);
  });

  it("非提权调用原样放行：命令、参数、env 都不变", () => {
    const inner = recordingSpawn(() => "/usr/bin/pkexec");
    const wrapped = wrapSpawnSyncLogWithRelay(inner.spawnSyncLog);
    const env = { FOO: "bar" };
    expect(wrapped("command", ["-v", "pkexec"], env)).toBe("/usr/bin/pkexec");
    expect(wrapped("dpkg", ["-i", "/x/a.deb"])).toBe("/usr/bin/pkexec");
    expect(inner.calls).toEqual([
      { cmd: "command", args: ["-v", "pkexec"], env },
      { cmd: "dpkg", args: ["-i", "/x/a.deb"], env: undefined },
    ]);
  });

  it("子命令失败仍以异常回到调用方（electron-updater 据此判定安装失败）", () => {
    const failure = new Error("Command systemd-run exited with code 127");
    const inner = recordingSpawn(() => {
      throw failure;
    });
    const wrapped = wrapSpawnSyncLogWithRelay(inner.spawnSyncLog);
    expect(() => wrapped(PKEXEC_INSTALL[0], [...PKEXEC_INSTALL[1]])).toThrow(failure);
  });
});

describe("给 DebUpdater 实例装中转", () => {
  it("探测通过：实例的方法被换成中转版本", async () => {
    const inner = recordingSpawn();
    const target = { spawnSyncLog: inner.spawnSyncLog };
    const log = { info: vi.fn(), warn: vi.fn() };
    const installed = await relayLinuxDebPrivilegedInstall(target, {
      uid: 1000,
      probe: async () => {},
      log,
    });
    expect(installed).toBe(true);
    target.spawnSyncLog(PKEXEC_INSTALL[0], [...PKEXEC_INSTALL[1]]);
    expect(inner.calls.map((call) => call.cmd)).toEqual(["systemd-run"]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("以 uid 0 运行：不包装，也不探测", async () => {
    const inner = recordingSpawn();
    const target = { spawnSyncLog: inner.spawnSyncLog };
    const probe = vi.fn(async () => {});
    const installed = await relayLinuxDebPrivilegedInstall(target, { uid: 0, probe });
    expect(installed).toBe(false);
    expect(probe).not.toHaveBeenCalled();
    target.spawnSyncLog(PKEXEC_INSTALL[0], [...PKEXEC_INSTALL[1]]);
    expect(inner.calls.map((call) => call.cmd)).toEqual(["pkexec"]);
  });

  it("探测失败：不包装并记一条告警，实例保持修复前的行为", async () => {
    const inner = recordingSpawn();
    const target = { spawnSyncLog: inner.spawnSyncLog };
    const log = { info: vi.fn(), warn: vi.fn() };
    const installed = await relayLinuxDebPrivilegedInstall(target, {
      uid: 1000,
      probe: async () => {
        throw new Error("spawn systemd-run ENOENT");
      },
      log,
    });
    expect(installed).toBe(false);
    expect(log.warn).toHaveBeenCalledTimes(1);
    target.spawnSyncLog(KDESUDO_INSTALL[0], [...KDESUDO_INSTALL[1]]);
    expect(inner.calls.map((call) => call.cmd)).toEqual(["kdesudo"]);
  });

  it("包装后的方法仍以实例为 this 调用原方法", async () => {
    const seen: unknown[] = [];
    const target = {
      marker: "instance",
      spawnSyncLog(this: unknown) {
        seen.push(this);
        return "";
      },
    };
    await relayLinuxDebPrivilegedInstall(target, { uid: 1000, probe: async () => {} });
    target.spawnSyncLog("command", ["-v", "pkexec"]);
    target.spawnSyncLog(PKEXEC_INSTALL[0], [...PKEXEC_INSTALL[1]]);
    expect(seen).toEqual([target, target]);
  });
});
