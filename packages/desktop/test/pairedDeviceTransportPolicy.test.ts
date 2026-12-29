import { describe, expect, it } from "vitest";
import {
  chooseDesiredTransport,
  includeUnmeasuredCurrentP2p,
  PAIRED_DEVICE_TRANSPORT_PRIORITY,
  TRANSPORT_STUCK_PROBE_FAILURES,
  TRANSPORT_SWITCH_LATENCY_MARGIN_MS,
  type PairedDeviceTransportProbeOutcome,
} from "../src/shared/paired-devices/index.js";

/**
 * 配对设备承载的周期探测与切换策略（docs/paired-devices §4「周期探测与切换」）。
 *
 * 不变量：
 * - 优先级为主、延迟做门槛：在「延迟 ≤ 最低延迟 + 门槛」的可用承载里取优先级最高的。
 * - 没测到延迟的可用承载永远不会因为「没测到」被换掉（当前 P2P 不重新协商）。
 * - 当前承载连续探测失败达到阈值即僵死，与是否有别的可用承载无关。
 * - 探测结果不改变永久错误判定；没有任何可用承载时期望为 undefined。
 */

const probe = (
  transport: PairedDeviceTransportProbeOutcome["transport"],
  rttMs: number | undefined,
  ok = true,
): PairedDeviceTransportProbeOutcome => ({ transport, ok, rttMs });

describe("期望承载：优先级为主，延迟做门槛", () => {
  it("优先级顺序是 局域网 → P2P → 中继", () => {
    expect(PAIRED_DEVICE_TRANSPORT_PRIORITY).toEqual(["lan", "p2p", "relay"]);
  });

  it("局域网只慢一点点仍选局域网；慢过门槛才让位给更低延迟的承载", () => {
    const base = { current: "relay" as const, currentConsecutiveFailures: 0 };
    expect(
      chooseDesiredTransport({
        ...base,
        probes: [probe("lan", 60), probe("p2p", 10), probe("relay", 40)],
      }).desired,
    ).toBe("lan");
    expect(
      chooseDesiredTransport({
        ...base,
        probes: [probe("lan", 10 + TRANSPORT_SWITCH_LATENCY_MARGIN_MS + 1), probe("p2p", 10)],
      }).desired,
    ).toBe("p2p");
  });

  it("中继比 P2P 快但在门槛内：仍选 P2P，不来回切换", () => {
    expect(
      chooseDesiredTransport({
        current: "relay",
        currentConsecutiveFailures: 0,
        probes: [probe("p2p", 120), probe("relay", 100)],
      }).desired,
    ).toBe("p2p");
  });

  it("不可用的承载不参与：局域网失败时从 P2P/中继里选", () => {
    expect(
      chooseDesiredTransport({
        current: "relay",
        currentConsecutiveFailures: 0,
        probes: [probe("lan", undefined, false), probe("p2p", 80), probe("relay", 30)],
      }).desired,
    ).toBe("p2p");
  });

  it("没测到延迟的当前 P2P 不会被换掉，也不会被当作最低延迟", () => {
    // 当前在 P2P 上、本轮跳过协商：中继测得 30ms 也不该把 P2P 换成中继。
    expect(
      chooseDesiredTransport({
        current: "p2p",
        currentConsecutiveFailures: 0,
        probes: [probe("lan", undefined, false), probe("p2p", undefined), probe("relay", 30)],
      }).desired,
    ).toBe("p2p");
    // 局域网可用时仍按优先级升到局域网。
    expect(
      chooseDesiredTransport({
        current: "p2p",
        currentConsecutiveFailures: 0,
        probes: [probe("lan", 5), probe("p2p", undefined), probe("relay", 30)],
      }).desired,
    ).toBe("lan");
  });

  it("当前承载不可用而其它可用：向下降级", () => {
    expect(
      chooseDesiredTransport({
        current: "lan",
        currentConsecutiveFailures: 1,
        probes: [
          probe("lan", undefined, false),
          probe("p2p", undefined, false),
          probe("relay", 90),
        ],
      }).desired,
    ).toBe("relay");
  });

  it("没有任何可用承载：期望为 undefined，未连接时不算僵死", () => {
    const probes = [
      probe("lan", undefined, false),
      probe("p2p", undefined, false),
      probe("relay", undefined, false),
    ];
    expect(
      chooseDesiredTransport({ current: undefined, probes, currentConsecutiveFailures: 9 }),
    ).toEqual({ desired: undefined, stuck: false });
    expect(
      chooseDesiredTransport({
        current: "relay",
        probes,
        currentConsecutiveFailures: TRANSPORT_STUCK_PROBE_FAILURES,
      }),
    ).toEqual({ desired: undefined, stuck: true });
  });

  it("僵死只看当前承载的连续失败次数，与其它承载是否可用无关", () => {
    const probes = [
      probe("lan", 3),
      probe("p2p", undefined, false),
      probe("relay", undefined, false),
    ];
    expect(
      chooseDesiredTransport({
        current: "relay",
        probes,
        currentConsecutiveFailures: TRANSPORT_STUCK_PROBE_FAILURES - 1,
      }).stuck,
    ).toBe(false);
    expect(
      chooseDesiredTransport({
        current: "relay",
        probes,
        currentConsecutiveFailures: TRANSPORT_STUCK_PROBE_FAILURES,
      }),
    ).toEqual({ desired: "lan", stuck: true });
  });

  it("当前 P2P 没有历史测量：按可用且延迟未知参与选路，不算失败也不触发切换", () => {
    // 缺陷原因（2026-12-29 真机）：当前 P2P 无历史 RTT 时曾另开协商探测，协商被拒即记为当前
    // 承载探测失败，连续两轮就销毁仍健康的业务连接，每 5 分钟重连一次。
    const measured = [probe("lan", undefined, false), probe("relay", 48)];
    const probes = includeUnmeasuredCurrentP2p("p2p", measured);
    expect(probes).toEqual([...measured, { transport: "p2p", ok: true }]);
    expect(
      chooseDesiredTransport({
        current: "p2p",
        probes,
        currentConsecutiveFailures: TRANSPORT_STUCK_PROBE_FAILURES * 4,
      }),
    ).toEqual({ desired: "p2p", stuck: false });
  });

  it("已有 P2P 测量或当前不在 P2P 时不补候选", () => {
    const measured = [probe("p2p", 50), probe("relay", 48)];
    expect(includeUnmeasuredCurrentP2p("p2p", measured)).toBe(measured);
    expect(includeUnmeasuredCurrentP2p("relay", [probe("relay", 48)])).toEqual([
      probe("relay", 48),
    ]);
  });
});
