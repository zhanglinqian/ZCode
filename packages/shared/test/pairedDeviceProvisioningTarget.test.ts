import { describe, expect, it } from "vitest";
import {
  isPairedDeviceProvisioningExcludedTarget,
  isPairedDeviceServerTarget,
} from "../src/paired-devices/index.js";

/**
 * 配对设备及其 WSL 投影的 Provider Provisioning 排除判定（docs/paired-devices §3.7 / §8）。
 *
 * 回归：配对 Windows 的 WSL 投影目标是 `paired-wsl://<parent>/<source>` 且保留 Ubuntu Source
 * 的 UUID serverId，`isPairedDeviceServerTarget` 只认 `paired-device://` 导致漏过跳过逻辑，
 * 首次同步被对端按设计拒绝后整个远端项目连接被销毁（暂无任务 + Provider Provisioning 失败）。
 */
describe("pair device provisioning target 判定", () => {
  const ubuntuSourceId = "37c27059-7fed-4a07-b33a-e3fa3b81e703";
  const pairedWslTarget = {
    kind: "server" as const,
    url: `paired-wsl://${encodeURIComponent("remote:server:paired-device-2dbab4423ef62d6cf1c4add61a697f09")}/${encodeURIComponent(ubuntuSourceId)}`,
    serverId: ubuntuSourceId,
    name: "Ubuntu",
  };
  const pairedDeviceTarget = {
    kind: "server" as const,
    url: "paired-device://2dbab4423ef62d6cf1c4add61a697f09@relay:0",
    serverId: "paired-device-2dbab4423ef62d6cf1c4add61a697f09",
    name: "ROG-9",
  };
  const plainServerTarget = {
    kind: "server" as const,
    url: "https://zcode.example.test",
    serverId: "09b65544-5ceb-494d-9282-7378d791926c",
  };

  it("配对设备与配对 WSL 投影都排除控制端 Provider Provisioning", () => {
    expect(isPairedDeviceProvisioningExcludedTarget(pairedDeviceTarget)).toBe(true);
    expect(isPairedDeviceProvisioningExcludedTarget(pairedWslTarget)).toBe(true);
  });

  it("普通 server 目标与空目标不排除", () => {
    expect(isPairedDeviceProvisioningExcludedTarget(plainServerTarget)).toBe(false);
    expect(isPairedDeviceProvisioningExcludedTarget(undefined)).toBe(false);
  });

  it("不改变 isPairedDeviceServerTarget 的既有语义（配对 WSL 仍为 false）", () => {
    expect(isPairedDeviceServerTarget(pairedDeviceTarget)).toBe(true);
    expect(isPairedDeviceServerTarget(pairedWslTarget)).toBe(false);
  });
});
