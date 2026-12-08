// 存储启动门禁首帧超时重臂（docs/desktop/database-migration-startup-gate-plan.md
// 「工作区协议客户端存储门禁的首帧超时重臂」节）。事故根因：Host 事件循环长时间
// 同步阻塞后，过期定时器先于管道中排队的 CLI 帧执行，健康进程被误判 terminal。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZCodeStorageStartupGate } from "../src/zcode-agent/zcodeStorageStartupGate.js";

const readyFrame = {
  schemaVersion: 1,
  attemptId: "a1",
  databaseId: "db1",
  databaseKind: "session" as const,
  sequence: 1,
  phase: "ready" as const,
  elapsedMs: 2,
};

describe("ZCodeStorageStartupGate 首帧超时重臂", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("超时重臂后收到 ready 帧则正常 resolve，不进入 terminal", async () => {
    const onRetry = vi.fn();
    const gate = new ZCodeStorageStartupGate(true, 1_000, {
      shouldRetryFirstStatusTimeout: () => true,
      onFirstStatusTimeoutRetry: onRetry,
    });
    const wait = gate.wait();
    let settled = false;
    void wait.then(
      () => (settled = true),
      () => (settled = true),
    );
    vi.advanceTimersByTime(1_000);
    expect(onRetry).toHaveBeenCalledWith(1, 1_000);
    vi.advanceTimersByTime(500);
    expect(gate.accept(readyFrame)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(gate.isWaiting).toBe(false);
  });

  it("transport 关闭后超时不再重臂，直接 terminal", () => {
    const gate = new ZCodeStorageStartupGate(true, 1_000, {
      shouldRetryFirstStatusTimeout: () => false,
    });
    const wait = gate.wait();
    expect(wait).rejects.toThrow("SQLite startup failed: startup_status_timeout");
    vi.advanceTimersByTime(1_000);
    expect(gate.isWaiting).toBe(true);
  });

  it("连续超过上限仍无帧则进入 terminal", () => {
    const onRetry = vi.fn();
    const gate = new ZCodeStorageStartupGate(true, 1_000, {
      shouldRetryFirstStatusTimeout: () => true,
      onFirstStatusTimeoutRetry: onRetry,
    });
    const wait = gate.wait();
    expect(wait).rejects.toThrow("SQLite startup failed: startup_status_timeout");
    // 上限 3 次重臂后，第 4 次到期才 fail。
    vi.advanceTimersByTime(4_000);
    expect(onRetry).toHaveBeenCalledTimes(3);
    expect(gate.isWaiting).toBe(true);
  });

  it("CLI 发出 failed 帧立即 terminal，不走重臂", () => {
    const shouldRetry = vi.fn(() => true);
    const gate = new ZCodeStorageStartupGate(true, 1_000, {
      shouldRetryFirstStatusTimeout: shouldRetry,
    });
    gate.accept({
      ...readyFrame,
      phase: "failed" as const,
      errorCode: "sql_failed" as const,
    });
    expect(shouldRetry).not.toHaveBeenCalled();
    expect(gate.isWaiting).toBe(true);
    expect(gate.snapshot?.errorCode).toBe("sql_failed");
  });
});
