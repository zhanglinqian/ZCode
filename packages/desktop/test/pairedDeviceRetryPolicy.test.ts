import { describe, expect, it } from "vitest";
import { isPermanentPairedDeviceConnectError } from "../src/host/pairedDeviceConnection.js";

/**
 * 配对设备连接的重试策略（docs/paired-devices §7.3「永久错误不重试」，方案 §8.4 D1）。
 *
 * 不变量：重试结果恒定的失败必须被判为永久错误——对它们退避重试只会以 30 秒间隔
 * 无限打转。瞬时失败（对端离线、网络抖动、握手超时）不得被误判，否则对端短暂掉线后
 * 不会再自动恢复。
 *
 * 覆盖边界（2026-12-20 隔离实例实测）：本判定只覆盖**本端可自行判定**的永久错误。
 * 目标端拒绝握手（notPaired / productMismatch / badSignature）时不回传原因就关流，
 * 发起端拿到的是 `paired-device.stream.closed`（中继可用）或 `paired-device.relay.notConfigured`
 * （回落中继但未配置）——下面「瞬时失败」一例断言它们**不是**永久错误，这是对的：对端真掉线
 * 时也是这两个错码，把它们归为永久错误会让断线不再自动恢复。所以「目标端拒绝」这一类靠
 * 本清单拦不住，要等协议补上拒绝原因回传（方案 §8.4 D1，未修）。
 */
describe("配对设备连接的永久错误判定", () => {
  it("产品不符是永久错误（本端校验对端 hello 失败，重试结果恒定）", () => {
    expect(
      isPermanentPairedDeviceConnectError(new Error("paired-device.handshake.productMismatch")),
    ).toBe(true);
  });

  it("握手签名无效是永久错误（对端身份不可信，重试结果恒定）", () => {
    expect(
      isPermanentPairedDeviceConnectError(new Error("paired-device.handshake.badSignature")),
    ).toBe(true);
  });

  it("既有的永久错误保持不变", () => {
    for (const code of [
      "paired-device.target.invalid",
      "paired-device.notPaired",
      "paired-device.selfTarget",
      "paired-device.controllerTarget",
      "paired-device.relay.NOT_PAIRED",
      "paired-device.relay.REVOKED",
    ]) {
      expect(isPermanentPairedDeviceConnectError(new Error(code)), code).toBe(true);
    }
  });

  it("瞬时失败不得被误判为永久错误", () => {
    for (const code of [
      "paired-device.handshake.timeout",
      "paired-device.lan.timeout",
      "paired-device.lan.handshake.timeout",
      "paired-device.stream.closed",
      "paired-device.relay.offline",
      "paired-device.relay.disconnected",
      "paired-device.relay.notConfigured",
      "paired-device.relay.timeout",
      "paired-device.relay.TARGET_OFFLINE",
    ]) {
      expect(isPermanentPairedDeviceConnectError(new Error(code)), code).toBe(false);
    }
  });

  it("目标端拒绝握手时发起端实际拿到的错码不得被判为永久错误", () => {
    // 实测（docs/paired-devices §7.3）：目标端 fail() → socket.destroy() 发生在回 hello 之前，
    // 发起端等不到 hello，LAN 握手超时后回落中继。这两个错码与「对端真掉线」无法区分，
    // 在协议补上拒绝原因回传之前必须保持瞬时语义。
    for (const code of ["paired-device.stream.closed", "paired-device.relay.notConfigured"]) {
      expect(isPermanentPairedDeviceConnectError(new Error(code)), code).toBe(false);
    }
  });

  it("非 Error 值按字符串判断", () => {
    expect(isPermanentPairedDeviceConnectError("paired-device.handshake.productMismatch")).toBe(
      true,
    );
    expect(isPermanentPairedDeviceConnectError(undefined)).toBe(false);
  });
});
