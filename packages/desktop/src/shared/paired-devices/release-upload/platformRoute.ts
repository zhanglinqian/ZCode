import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { win32 } from "node:path";
import { promisify } from "node:util";
import type { ReleaseUploadRoute } from "./directRoute.js";
import {
  resolveLinuxBridgePort,
  verifyLinuxBridgePhysicalSource,
  verifyLinuxBridgePlatformRoute,
  type LinuxBridgeRouteDeps,
} from "./linuxBridgeRoute.js";

const run = promisify(execFile);
const outputOptions = { encoding: "utf8", maxBuffer: 32 * 1024, windowsHide: true } as const;
const WINDOWS_ROUTE_HELPER_ENV = "FENJUE_RELEASE_UPLOAD_ROUTE_HELPER";
const LINUX_INTERFACE_NAME = /^[a-zA-Z0-9_.-]{1,15}$/;
const DARWIN_INTERFACE_NAME = /^en\d+$/;
const DARWIN_VIRTUAL_PORT = /bridge|vlan|virtual|vpn|tunnel|loopback|pseudo|bond/i;

const linuxBridgeDeps: LinuxBridgeRouteDeps = {
  hasAddress: interfaceHasAddress,
  async pathExists(path) {
    try {
      await stat(path);
      return true;
    } catch {
      return false;
    }
  },
  readText: (path) => readFile(path, "utf8"),
  readBinary: (path) => readFile(path),
  async run(command, args, signal) {
    const { stdout } = await run(command, args, { ...outputOptions, signal });
    return stdout;
  },
};

/** 判断地址是否属于本机任一接口（含 loopback）；用于拒绝会被系统路由到自身的远端候选。 */
function isLocalAddress(address: string): boolean {
  for (const entries of Object.values(networkInterfaces())) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.address === address) return true;
    }
  }
  return false;
}

function interfaceHasAddress(interfaceName: string, sourceAddress: string): boolean {
  const addresses = networkInterfaces()[interfaceName];
  return Boolean(
    addresses?.some(
      (entry) =>
        entry.family === "IPv4" &&
        !entry.internal &&
        entry.address === sourceAddress &&
        entry.address !== "0.0.0.0",
    ),
  );
}

function windowsRouteHelperPath(): string | undefined {
  const helper = process.env[WINDOWS_ROUTE_HELPER_ENV]?.trim();
  // 只接受绝对路径：避免相对路径按 cwd 解析或裸文件名经 PATH 搜索到非预期程序。
  return helper && win32.isAbsolute(helper) ? helper : undefined;
}

type WindowsHelperResult = "ok" | "reject" | undefined;

/** 只读原生 helper：stdout 只允许 ok/reject，退出码非 0、超时或异常一律视为无样本。 */
async function runWindowsRouteHelper(
  helper: string,
  args: readonly string[],
  signal: AbortSignal,
): Promise<WindowsHelperResult> {
  try {
    const { stdout } = await run(helper, args, { ...outputOptions, signal });
    const result = stdout.trim();
    if (result === "ok") return "ok";
    if (result === "reject") return "reject";
    return undefined;
  } catch {
    return undefined;
  }
}

function isDarwinHardwarePort(output: string, interfaceName: string): boolean {
  for (const block of output.split(/\r?\n\r?\n/)) {
    const lines = block
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const deviceLine = lines.find((line) => line.startsWith("Device:"));
    if (!deviceLine || deviceLine.slice("Device:".length).trim() !== interfaceName) continue;
    const portLine = lines.find((line) => line.startsWith("Hardware Port:"));
    if (!portLine) return false;
    const portName = portLine.slice("Hardware Port:".length).trim();
    return portName.length > 0 && !DARWIN_VIRTUAL_PORT.test(portName);
  }
  return false;
}

/**
 * 建链前核实配置网卡上的唯一 IPv4 源地址确实属于物理接口。
 *
 * Windows 通过只读原生 helper（IP Helper API）核对别名、物理属性、源地址归属与路由；
 * helper 路径由 FENJUE_RELEASE_UPLOAD_ROUTE_HELPER 显式提供，缺失或失败即拒绝。
 */
export async function verifyReleaseUploadPhysicalSource(
  interfaceName: string,
  sourceAddress: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (!interfaceName || interfaceName.includes("\0") || !isIPv4(sourceAddress)) return false;
  try {
    if (process.platform === "linux") {
      if (!LINUX_INTERFACE_NAME.test(interfaceName)) return false;
      if (!interfaceHasAddress(interfaceName, sourceAddress)) return false;
      const bridge = resolveLinuxBridgePort();
      if (bridge.mode === "invalid") return false;
      if (bridge.mode === "bridge") {
        return verifyLinuxBridgePhysicalSource(
          interfaceName,
          sourceAddress,
          bridge.port,
          linuxBridgeDeps,
        );
      }
      await stat(`/sys/class/net/${interfaceName}/device`);
      return true;
    }
    if (process.platform === "darwin") {
      if (!DARWIN_INTERFACE_NAME.test(interfaceName)) return false;
      if (!interfaceHasAddress(interfaceName, sourceAddress)) return false;
      const { stdout } = await run("/usr/sbin/networksetup", ["-listallhardwareports"], {
        ...outputOptions,
        signal,
      });
      return isDarwinHardwarePort(stdout, interfaceName);
    }
    if (process.platform === "win32") {
      const helper = windowsRouteHelperPath();
      if (!helper) return false;
      const result = await runWindowsRouteHelper(
        helper,
        ["physical", "--interface", interfaceName, "--source", sourceAddress],
        signal,
      );
      return result === "ok";
    }
    return false;
  } catch {
    return false;
  }
}

export async function verifyReleaseUploadPlatformRoute(
  route: ReleaseUploadRoute,
  signal: AbortSignal,
): Promise<boolean | undefined> {
  try {
    if (!isIPv4(route.sourceAddress) || !isIPv4(route.remoteAddress)) return false;
    // 远端为本机任一接口地址时，系统会把它路由到 loopback/自身；真实 OS 校验入口拒绝，
    // candidateRoute 不做该判断，以保留同机双端回归仅注入 OS verification 的测试方式。
    if (isLocalAddress(route.remoteAddress)) return false;
    if (process.platform === "linux") {
      if (!LINUX_INTERFACE_NAME.test(route.interfaceName)) return false;
      if (!interfaceHasAddress(route.interfaceName, route.sourceAddress)) return false;
      const bridge = resolveLinuxBridgePort();
      if (bridge.mode === "invalid") return false;
      if (bridge.mode === "bridge") {
        return verifyLinuxBridgePlatformRoute(route, bridge.port, signal, linuxBridgeDeps);
      }
      await stat(`/sys/class/net/${route.interfaceName}/device`);
      const { stdout } = await run(
        "ip",
        ["-j", "route", "get", route.remoteAddress, "from", route.sourceAddress],
        {
          ...outputOptions,
          signal,
        },
      );
      const result: unknown = JSON.parse(stdout);
      return (
        Array.isArray(result) &&
        result.length === 1 &&
        result[0]?.dev === route.interfaceName &&
        result[0]?.from === route.sourceAddress
      );
    }
    if (process.platform === "darwin") {
      if (!DARWIN_INTERFACE_NAME.test(route.interfaceName)) return false;
      if (!interfaceHasAddress(route.interfaceName, route.sourceAddress)) return false;
      const { stdout } = await run("/sbin/route", ["-n", "get", route.remoteAddress], {
        ...outputOptions,
        signal,
      });
      return stdout.match(/^\s*interface:\s*(\S+)\s*$/m)?.[1] === route.interfaceName;
    }
    if (process.platform === "win32") {
      const helper = windowsRouteHelperPath();
      if (!helper) return undefined;
      const result = await runWindowsRouteHelper(
        helper,
        [
          "route",
          "--interface",
          route.interfaceName,
          "--source",
          route.sourceAddress,
          "--remote",
          route.remoteAddress,
        ],
        signal,
      );
      if (result === "ok") return true;
      if (result === "reject") return false;
      return undefined;
    }
    return false;
  } catch {
    return undefined;
  }
}
