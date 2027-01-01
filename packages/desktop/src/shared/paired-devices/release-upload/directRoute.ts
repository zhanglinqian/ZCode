import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import type { RTCPeerConnection } from "werift";

// 250 ms 发现预算同时覆盖等待下一次采样与系统查询。
const SAMPLE_INTERVAL_MS = 125;
const ROUTE_QUERY_TIMEOUT_MS = 125;
const MISSING_LIMIT = 2;

export interface ReleaseUploadRoute {
  interfaceName: string;
  sourceAddress: string;
  remoteAddress: string;
}

type SelectedRoute = ReleaseUploadRoute & { candidateKey: string };

export type VerifyReleaseUploadRoute = (
  route: ReleaseUploadRoute,
  signal: AbortSignal,
) => Promise<boolean | undefined>;

function candidateRoute(
  connection: RTCPeerConnection,
  interfaceName: string,
): SelectedRoute | undefined {
  const transport = connection.sctpTransport?.dtlsTransport.iceTransport;
  const pair = transport?.getSelectedCandidatePair();
  if (!pair) return undefined;
  if (
    pair.local.protocol !== "udp" ||
    pair.remote.protocol !== "udp" ||
    !pair.local.type ||
    !pair.remote.type ||
    pair.local.type === "relay" ||
    pair.remote.type === "relay"
  ) {
    throw new Error("release-upload.nonDirectCandidatePair");
  }
  const sourceAddress = pair.local.type === "host" ? pair.local.address : pair.local.relatedAddress;
  const remoteAddress = pair.remote.address;
  if (
    !sourceAddress ||
    !remoteAddress ||
    !isIPv4(sourceAddress) ||
    !isIPv4(remoteAddress) ||
    sourceAddress.startsWith("10.9.0.") ||
    remoteAddress.startsWith("10.9.0.")
  ) {
    throw new Error("release-upload.nonDirectCandidatePair");
  }
  const interfaces = networkInterfaces();
  if (
    !interfaces[interfaceName]?.some(
      (address) => !address.internal && address.address === sourceAddress,
    )
  ) {
    throw new Error("release-upload.sourceInterfaceChanged");
  }
  return {
    interfaceName, sourceAddress, remoteAddress,
    candidateKey: `${pair.local.candidate}\n${pair.remote.candidate}`,
  };
}

export async function monitorReleaseUploadRoute(input: {
  connection: RTCPeerConnection;
  interfaceName: string;
  verifyRoute: VerifyReleaseUploadRoute;
  signal: AbortSignal;
  onLost(error: Error): void;
}): Promise<() => void> {
  const abort = new AbortController();
  const signal = AbortSignal.any([input.signal, abort.signal]);
  signal.throwIfAborted();
  const firstRoute = candidateRoute(input.connection, input.interfaceName);
  if (
    !firstRoute ||
    !(await input.verifyRoute(
      firstRoute,
      AbortSignal.any([signal, AbortSignal.timeout(ROUTE_QUERY_TIMEOUT_MS)]),
    ))
  ) {
    throw new Error("release-upload.directRouteUnverified");
  }
  signal.throwIfAborted();
  let missing = 0;
  let waiting = false;

  const interval = setInterval(() => void check(), SAMPLE_INTERVAL_MS);
  interval.unref();
  const ice = input.connection.iceConnectionStateChange.subscribe(() => void check());
  signal.addEventListener("abort", stop, { once: true });

  function stop(): void {
    clearInterval(interval);
    ice.unSubscribe();
    signal.removeEventListener("abort", stop);
    abort.abort();
  }

  function fail(error: Error): void {
    stop();
    input.onLost(error);
  }

  async function check(): Promise<void> {
    if (signal.aborted) return;
    if (waiting) {
      if (++missing >= MISSING_LIMIT) fail(new Error("release-upload.directRouteUnverified"));
      return;
    }
    try {
      const route = candidateRoute(input.connection, input.interfaceName);
      if (route && route.candidateKey !== firstRoute!.candidateKey) {
        fail(new Error("release-upload.directRouteChanged"));
        return;
      }
      if (!route) {
        if (++missing >= MISSING_LIMIT) fail(new Error("release-upload.directRouteUnverified"));
        return;
      }
      waiting = true;
      const verified = await input.verifyRoute(
        route,
        AbortSignal.any([signal, AbortSignal.timeout(ROUTE_QUERY_TIMEOUT_MS)]),
      );
      if (signal.aborted) return;
      if (verified === false) fail(new Error("release-upload.directRouteChanged"));
      else if (verified) missing = 0;
      else if (++missing >= MISSING_LIMIT) fail(new Error("release-upload.directRouteUnverified"));
    } catch (error) {
      if (!signal.aborted)
        fail(error instanceof Error ? error : new Error("release-upload.directRouteUnverified"));
    } finally {
      waiting = false;
    }
  }

  return stop;
}
