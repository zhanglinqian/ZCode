/** gap-ack 策略的实例级计数快照（werift 补丁 `sctpGapAckStats()`）。 */
export interface ReleaseUploadGapAckStats {
  enabled: boolean;
  delayMs: number;
  maxTsns: number;
  gapsDelayed: number;
  gapsFilled: number;
  gapsExpired: number;
  gapsLateFilled: number;
  gapsNative: number;
  gapsClosed: number;
  chunksDelayed: number;
}

export interface ReleaseUploadSenderStats {
  cwndMin: number;
  cwndMax: number;
  cwndLast: number;
  cwndDrops: number;
  retransmitCountLast: number;
  samples: number;
  fastRetransmittedChunks?: number;
  rtoExpirations?: number;
}

export type ReleaseUploadTelemetryStage = "handshake" | "transport";

/** 一条上传连接结束时的单条遥测摘要；接收端带 gapAck，发送端带 sender 采样。 */
export interface ReleaseUploadTelemetry {
  role: "main" | "host";
  negotiationId: string;
  stage: ReleaseUploadTelemetryStage;
  durationMs: number;
  dataBytes: number;
  gapAck?: ReleaseUploadGapAckStats;
  sender?: ReleaseUploadSenderStats;
}

export interface SctpSenderLike {
  cwnd?: number;
  retransmitCount?: number;
  sctpUploadSenderStats?: () => Partial<ReleaseUploadSenderStats>;
}

export function readGapAckStats(sctp: unknown): ReleaseUploadGapAckStats | undefined {
  const read = (sctp as { sctpGapAckStats?: () => Partial<ReleaseUploadGapAckStats> } | undefined)
    ?.sctpGapAckStats;
  if (typeof read !== "function") return undefined;
  try {
    const value = read.call(sctp);
    if (!value || typeof value !== "object") return undefined;
    return {
      enabled: Boolean(value.enabled),
      delayMs: typeof value.delayMs === "number" ? value.delayMs : 0,
      maxTsns: typeof value.maxTsns === "number" ? value.maxTsns : 0,
      gapsDelayed: typeof value.gapsDelayed === "number" ? value.gapsDelayed : 0,
      gapsFilled: typeof value.gapsFilled === "number" ? value.gapsFilled : 0,
      gapsExpired: typeof value.gapsExpired === "number" ? value.gapsExpired : 0,
      gapsLateFilled: typeof value.gapsLateFilled === "number" ? value.gapsLateFilled : 0,
      gapsNative: typeof value.gapsNative === "number" ? value.gapsNative : 0,
      gapsClosed: typeof value.gapsClosed === "number" ? value.gapsClosed : 0,
      chunksDelayed: typeof value.chunksDelayed === "number" ? value.chunksDelayed : 0,
    };
  } catch {
    return undefined;
  }
}

function readSenderCounters(
  sctp: SctpSenderLike | undefined,
): { fastRetransmittedChunks: number; rtoExpirations: number } | undefined {
  const read = sctp?.sctpUploadSenderStats;
  if (typeof read !== "function") return undefined;
  try {
    const value = read.call(sctp);
    if (!value || typeof value !== "object") return undefined;
    return {
      fastRetransmittedChunks:
        typeof value.fastRetransmittedChunks === "number" ? value.fastRetransmittedChunks : 0,
      rtoExpirations: typeof value.rtoExpirations === "number" ? value.rtoExpirations : 0,
    };
  } catch {
    return undefined;
  }
}

export function emitReleaseUploadTelemetry(
  callback: ((telemetry: ReleaseUploadTelemetry) => void) | undefined,
  telemetry: ReleaseUploadTelemetry,
): void {
  try {
    callback?.(telemetry);
  } catch {
    // 遥测回调异常不能影响上传或清理路径。
  }
}

export interface ReleaseUploadSenderTelemetrySampler {
  /** 进入 transport 时调用：立即首次采样并启用当前 association 的发送计数。 */
  start(): void;
  /** 终态读取 sender 兼容字段与新增计数快照。 */
  snapshot(): ReleaseUploadSenderStats | undefined;
  stop(): void;
}

export function createReleaseUploadSenderTelemetrySampler(
  sctp: SctpSenderLike | undefined,
): ReleaseUploadSenderTelemetrySampler {
  let started = false;
  let sampler: ReturnType<typeof setInterval> | undefined;
  let cwndDrops = 0;
  let cwndLast = 0;
  let cwndMin = Number.POSITIVE_INFINITY;
  let cwndMax = 0;
  let samples = 0;

  function sample(): void {
    const cwnd = sctp?.cwnd;
    if (typeof cwnd !== "number") return;
    if (cwndLast > 0 && cwnd < cwndLast) cwndDrops++;
    cwndMin = Math.min(cwndMin, cwnd);
    cwndMax = Math.max(cwndMax, cwnd);
    cwndLast = cwnd;
    samples++;
  }

  function start(): void {
    if (started) return;
    started = true;
    sample();
    // 首次调用同时为该 SCTP 实例启用发送端计数；只读，不影响传输行为。
    readSenderCounters(sctp);
    if (!sctp) return;
    sampler = setInterval(sample, 1000);
    sampler.unref?.();
  }

  function snapshot(): ReleaseUploadSenderStats | undefined {
    if (!started) return undefined;
    const counters = readSenderCounters(sctp);
    if (samples === 0 && !counters) return undefined;
    const summary: ReleaseUploadSenderStats = {
      cwndMin: samples > 0 ? cwndMin : 0,
      cwndMax: samples > 0 ? cwndMax : 0,
      cwndLast: samples > 0 ? cwndLast : 0,
      cwndDrops,
      retransmitCountLast: typeof sctp?.retransmitCount === "number" ? sctp.retransmitCount : 0,
      samples,
    };
    if (counters) {
      summary.fastRetransmittedChunks = counters.fastRetransmittedChunks;
      summary.rtoExpirations = counters.rtoExpirations;
    }
    return summary;
  }

  function stop(): void {
    if (!sampler) return;
    clearInterval(sampler);
    sampler = undefined;
  }

  return { start, snapshot, stop };
}
