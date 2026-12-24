import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { ZCODE_PRODUCT_FLAVOR } from "@zcode/shared";
import type { CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { desktopDsh } from "./dsh-manager.js";

/**
 * 焚诀电脑控制的系统权限状态（辅助功能 / 屏幕录制）查询。
 * 权限归属于 DSH 的 `DSH Computer Use.app`（spec：documents/方案设计/电脑控制DSH后端替换方案.md）。
 * 真值由官方 native helper 实测：无参数启动即 stdio JSONL 代理，`getCapabilities` 返回
 * `permissions.{accessibility,screenRecording}` 布尔值（AXIsProcessTrusted / CGPreflightScreenCaptureAccess，
 * 只读预检、不弹系统授权框）。
 */

const QUERY_TIMEOUT_MS = 5000;
// 官方 helper 帧协议要求 id 为字符串（Protocol.swift NativeRequest.id: String）。
const QUERY_ID = "fenjue-dsh-cua-permission";

export interface DshCuaPermissions {
  accessibility: "granted" | "denied";
  screenRecording: "granted" | "denied";
}

/** 从受管 dsh 入口（`<dir>/node_modules/@deepseek-ai/dsh/lib/bin.js`）定位 dsh-cua-macos 的 native helper。 */
export async function resolveDshCuaHelper(entry: string): Promise<string | undefined> {
  let nodeModules: string | undefined;
  for (let dir = dirname(entry), i = 0; i < 6; i += 1, dir = dirname(dir)) {
    if (basename(dir) === "node_modules") {
      nodeModules = dir;
      break;
    }
  }
  if (!nodeModules) return undefined;
  const base = join(nodeModules, "@deepseek-ai/dsh-cua-macos/native/bin", `darwin-${process.arch}`);
  const current = JSON.parse(await readFile(join(base, "current.json"), "utf8")) as {
    bundle?: unknown;
  };
  if (typeof current.bundle !== "string" || !/^[a-f0-9]{64}$/u.test(current.bundle)) return undefined;
  return join(base, current.bundle, "DSH Computer Use.app/Contents/MacOS/dsh-cua-native");
}

/** 启动 helper 代理发一条 `getCapabilities`；任何失败/超时/畸形回复都返回 undefined（不伪造状态）。 */
export function queryDshCuaHelper(
  helper: string,
  timeoutMs = QUERY_TIMEOUT_MS,
): Promise<DshCuaPermissions | undefined> {
  return new Promise((resolveResult) => {
    const child = spawn(helper, [], {
      windowsHide: true,
      env: { HOME: process.env.HOME ?? "", PATH: "/usr/bin:/bin" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const lines = createInterface({ input: child.stdout });
    let settled = false;
    const finish = (value?: DshCuaPermissions) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.kill();
      resolveResult(value);
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    child.once("error", () => finish());
    child.once("exit", () => finish());
    child.stdin.once("error", () => finish());
    lines.on("line", (line) => {
      let frame: { id?: unknown; result?: unknown; error?: unknown; type?: unknown };
      try {
        frame = JSON.parse(line);
      } catch {
        return;
      }
      // 代理可能转发 diagnostic / prepare 等带 type 的帧，只取本次请求的回复。
      if (typeof frame !== "object" || frame === null || frame.id !== QUERY_ID) return;
      if (frame.error !== undefined || frame.result === undefined) return finish();
      const permissions = (
        frame.result as { permissions?: { accessibility?: unknown; screenRecording?: unknown } }
      ).permissions;
      if (
        typeof permissions?.accessibility !== "boolean" ||
        typeof permissions?.screenRecording !== "boolean"
      )
        return finish();
      finish({
        accessibility: permissions.accessibility ? "granted" : "denied",
        screenRecording: permissions.screenRecording ? "granted" : "denied",
      });
    });
    child.stdin.write(JSON.stringify({ id: QUERY_ID, method: "getCapabilities", params: {} }) + "\n");
  });
}

type DshCuaPermissionResult = Extract<CodexManagementResult, { kind: "dshCuaPermission" }>;

export async function readDshCuaPermission(): Promise<DshCuaPermissionResult> {
  const checkedAt = Date.now();
  // 与 dsh-cua-server.ts 同一门：仅焚诀构建 + macOS（DSH 的 cua-mcp 只有这两个平台 provider）。
  if (process.platform !== "darwin" || ZCODE_PRODUCT_FLAVOR !== "fenjue")
    return { kind: "dshCuaPermission", available: false, checkedAt };
  try {
    const { entry } = await desktopDsh().runtime();
    const helper = await resolveDshCuaHelper(entry);
    if (!helper) return { kind: "dshCuaPermission", available: false, checkedAt };
    const permissions = await queryDshCuaHelper(helper);
    if (!permissions) return { kind: "dshCuaPermission", available: false, checkedAt };
    return { kind: "dshCuaPermission", available: true, ...permissions, checkedAt };
  } catch {
    // 未装受管 DSH、Node 不兼容或 selection 损坏都按不可用返回，不阻断其他设置项。
    return { kind: "dshCuaPermission", available: false, checkedAt };
  }
}
