import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ MessageChannelMain: class {} }));

import {
  createPairedSessionHeartbeat,
  PAIRED_SESSION_HEARTBEAT_FAILURES,
} from "../src/host/pairedDeviceConnection.js";

/**
 * 已认证会话的心跳（docs/paired-devices §7.3.1「会话活性」）。
 *
 * 不变量：
 * - 只有超时无回包才累计失活；成功回包、错误回包、同步抛错都说明对端会话仍在处理请求。
 * - 连续超时达到阈值只触发一次 onUnresponsive，之后不再发起心跳。
 * - 任意回包把连续计数清零；stop 之后不再发起心跳。
 *
 * 回归：P2P DataChannel 在对端换网后静默失活，没有 close/error 事件，周期探测又不能实测
 * 占着协商槽的当前 P2P，连接永远被当作在线，经它发出的 RPC 永不回包。
 */

const INTERVAL = 1_000;
const TIMEOUT = 500;
const never = () => new Promise<never>(() => undefined);

function createHeartbeat(call: () => Promise<unknown>) {
  const onUnresponsive = vi.fn();
  const onTimeout = vi.fn();
  const heartbeat = createPairedSessionHeartbeat({
    call,
    onUnresponsive,
    onTimeout,
    intervalMs: INTERVAL,
    timeoutMs: TIMEOUT,
    failures: PAIRED_SESSION_HEARTBEAT_FAILURES,
  });
  return { heartbeat, onUnresponsive, onTimeout };
}

describe("已认证会话心跳", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("换网提前心跳，在途通知合并，释放后不再探测", async () => {
    const call = vi.fn(never);
    const { heartbeat, onUnresponsive } = createHeartbeat(call);
    heartbeat.start();
    heartbeat.checkNow();
    heartbeat.checkNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    heartbeat.checkNow();
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    expect(onUnresponsive).toHaveBeenCalledTimes(1);
    heartbeat.stop();
    heartbeat.checkNow();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("连续两次超时无回包才判定失活，只触发一次并停止心跳", async () => {
    const call = vi.fn(never);
    const { heartbeat, onUnresponsive, onTimeout } = createHeartbeat(call);
    heartbeat.start();

    await vi.advanceTimersByTimeAsync(INTERVAL + TIMEOUT - 1);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onTimeout).toHaveBeenCalledWith(1);
    expect(onUnresponsive).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(INTERVAL + TIMEOUT);
    expect(onTimeout).toHaveBeenCalledWith(2);
    expect(onUnresponsive).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(2);

    // 已判定失活：不再发起心跳，也不重复触发。
    await vi.advanceTimersByTimeAsync(10 * (INTERVAL + TIMEOUT));
    expect(call).toHaveBeenCalledTimes(2);
    expect(onUnresponsive).toHaveBeenCalledTimes(1);
  });

  it("任意回包把连续计数清零，单次超时不会累积到失活", async () => {
    const answers: Array<"hang" | "ok"> = ["hang", "ok", "hang", "hang"];
    const call = vi.fn(() => {
      const next = answers.shift();
      return next === "ok" ? Promise.resolve({ homedir: "/home" }) : never();
    });
    const { heartbeat, onUnresponsive, onTimeout } = createHeartbeat(call);
    heartbeat.start();

    // 第 1 次超时 → 第 2 次有回包 → 第 3 次重新从 1 计 → 第 4 次才达到阈值。
    await vi.advanceTimersByTimeAsync(INTERVAL + TIMEOUT);
    expect(onTimeout).toHaveBeenLastCalledWith(1);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(INTERVAL + TIMEOUT);
    expect(onTimeout).toHaveBeenLastCalledWith(1);
    expect(onUnresponsive).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(INTERVAL + TIMEOUT);
    expect(onTimeout).toHaveBeenLastCalledWith(2);
    expect(onUnresponsive).toHaveBeenCalledTimes(1);
  });

  it("快速错误回包说明对端会话仍在处理请求，不计失活", async () => {
    const call = vi.fn(() => Promise.reject(new Error("Unknown channel: system")));
    const { heartbeat, onUnresponsive, onTimeout } = createHeartbeat(call);
    heartbeat.start();

    // 回包很快时心跳按固定间隔发起：1 s、2 s、3 s、4 s，4.5 s 内共 4 次。
    await vi.advanceTimersByTimeAsync(4 * INTERVAL + TIMEOUT);
    expect(call).toHaveBeenCalledTimes(4);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(onUnresponsive).not.toHaveBeenCalled();
  });

  it("call 同步抛错也按有回包处理，不让心跳因未捕获异常中断", async () => {
    const call = vi.fn(() => {
      throw new Error("disposed");
    });
    const { heartbeat, onUnresponsive, onTimeout } = createHeartbeat(call);
    heartbeat.start();

    await vi.advanceTimersByTimeAsync(3 * INTERVAL + TIMEOUT);
    expect(call).toHaveBeenCalledTimes(3);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(onUnresponsive).not.toHaveBeenCalled();
  });

  it("stop 之后不再发起心跳，也不触发失活", async () => {
    const call = vi.fn(never);
    const { heartbeat, onUnresponsive } = createHeartbeat(call);
    heartbeat.start();
    await vi.advanceTimersByTimeAsync(INTERVAL + TIMEOUT);
    expect(call).toHaveBeenCalledTimes(1);

    heartbeat.stop();
    await vi.advanceTimersByTimeAsync(10 * (INTERVAL + TIMEOUT));
    expect(call).toHaveBeenCalledTimes(1);
    expect(onUnresponsive).not.toHaveBeenCalled();
  });
});
