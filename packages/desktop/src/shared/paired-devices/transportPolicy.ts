import type { PairedDeviceTransport } from "@zcode/shared/paired-devices";

/**
 * 配对设备承载的周期探测与切换策略（docs/paired-devices §4「周期探测与切换」）。
 * 纯决策，不持有连接与定时器；Host 负责探测、计时与执行切换。
 */

/** 承载优先级：局域网 → P2P → 中继；与 connectPairedDevice 的降级顺序一致。 */
export const PAIRED_DEVICE_TRANSPORT_PRIORITY = [
  "lan",
  "p2p",
  "relay",
] as const satisfies readonly PairedDeviceTransport[];

/** 周期探测间隔。 */
export const TRANSPORT_PROBE_INTERVAL_MS = 5 * 60_000;

/**
 * 期望承载的延迟门槛：在「延迟 ≤ 最低延迟 + 门槛」的可用承载里取优先级最高的。
 * 没有门槛时中继比 P2P 快几毫秒就会来回切换，每次切换都是一次会话中断。
 */
export const TRANSPORT_SWITCH_LATENCY_MARGIN_MS = 150;

/** 当前承载连续探测失败达到该次数视为僵死：不再等空闲窗口，立即走重连瀑布。 */
export const TRANSPORT_STUCK_PROBE_FAILURES = 2;

export interface PairedDeviceTransportProbeOutcome {
  transport: PairedDeviceTransport;
  ok: boolean;
  rttMs?: number;
}

export interface PairedDeviceTransportSwitchDecision {
  /** 期望承载；等于 current 表示无需切换，undefined 表示本轮没有任何可用承载。 */
  desired: PairedDeviceTransport | undefined;
  /** 当前承载连续探测失败达到阈值，应立即重连（不等空闲窗口）。 */
  stuck: boolean;
}

/**
 * 当前 P2P 会话占用该对端唯一的协商槽，不能用新协商探测自己。
 * 若本轮没有 P2P 测量，把仍在线的当前连接作为「可用、延迟未知」候选；
 * 真实失活由当前 DataChannel 的 close 事件报告，不能把 peerBusy 当作 P2P 故障。
 */
export function includeUnmeasuredCurrentP2p(
  current: PairedDeviceTransport | undefined,
  probes: readonly PairedDeviceTransportProbeOutcome[],
): readonly PairedDeviceTransportProbeOutcome[] {
  if (current !== "p2p" || probes.some((probe) => probe.transport === "p2p"))
    return probes;
  return [...probes, { transport: "p2p", ok: true }];
}

export function chooseDesiredTransport(input: {
  current: PairedDeviceTransport | undefined;
  probes: readonly PairedDeviceTransportProbeOutcome[];
  /** 当前承载累计的连续探测失败次数（含本轮）。 */
  currentConsecutiveFailures: number;
  marginMs?: number;
}): PairedDeviceTransportSwitchDecision {
  const margin = input.marginMs ?? TRANSPORT_SWITCH_LATENCY_MARGIN_MS;
  // 按优先级整理可用承载；带延迟的参与「最低延迟」比较，不带延迟的（如当前 P2P 沿用上轮结果、
  // 或本轮跳过协商）只作为候选，延迟按最低延迟看待——永远不会因为「没测到」被换掉。
  const available = PAIRED_DEVICE_TRANSPORT_PRIORITY.map((transport) =>
    input.probes.find((probe) => probe.transport === transport && probe.ok),
  ).filter((probe): probe is PairedDeviceTransportProbeOutcome => probe !== undefined);
  // 僵死只看当前承载本轮的探测结果：实测失败（ok=false）才累计失败证据；未被测量的当前
  // 承载（如占着协商槽的当前 P2P，由 includeUnmeasuredCurrentP2p 补成 ok=true、无 RTT）
  // 没有失败证据，调用方残留的失败计数也不能把它判成僵死。
  const currentProbe = input.probes.find((probe) => probe.transport === input.current);
  const stuck =
    input.current !== undefined &&
    currentProbe?.ok === false &&
    input.currentConsecutiveFailures >= TRANSPORT_STUCK_PROBE_FAILURES;
  if (available.length === 0) return { desired: undefined, stuck };
  const measured = available.flatMap((probe) => (probe.rttMs === undefined ? [] : [probe.rttMs]));
  const best = measured.length === 0 ? 0 : Math.min(...measured);
  const eligible = (probe: PairedDeviceTransportProbeOutcome): boolean =>
    probe.rttMs === undefined || probe.rttMs <= best + margin;
  // available 已按优先级排序，第一个落在门槛内的就是期望承载。
  const desired = available.find(eligible)!.transport;
  return { desired, stuck };
}
