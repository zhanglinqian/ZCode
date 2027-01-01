import type { ReleaseUploadRoute } from "./directRoute.js";

const LINUX_BRIDGE_NAME = "br-owlan";
const LINUX_BRIDGE_PORT_ENV = "FENJUE_RELEASE_UPLOAD_BRIDGE_PORT";
const LINUX_INTERFACE_NAME = /^[a-zA-Z0-9_.-]{1,15}$/;
const FDB_ENTRY_SIZE = 16;
const MAC_ADDRESS = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const NEIGHBOR_STATES = new Set(["REACHABLE", "STALE", "DELAY", "PROBE", "PERMANENT"]);

export type LinuxBridgePortConfig =
  | { mode: "physical" }
  | { mode: "invalid" }
  | { mode: "bridge"; port: string };

export interface LinuxBridgeRouteDeps {
  hasAddress(interfaceName: string, address: string): boolean;
  pathExists(path: string): Promise<boolean>;
  readText(path: string): Promise<string>;
  readBinary(path: string): Promise<Buffer>;
  run(command: string, args: readonly string[], signal: AbortSignal): Promise<string>;
}

type BridgeEvidence<T> = { kind: "ok"; value: T } | { kind: "reject" } | { kind: "unknown" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function resolveLinuxBridgePort(
  env: NodeJS.ProcessEnv = process.env,
): LinuxBridgePortConfig {
  const raw = env[LINUX_BRIDGE_PORT_ENV];
  if (raw === undefined) return { mode: "physical" };
  const port = raw.trim();
  if (!LINUX_INTERFACE_NAME.test(port) || port === LINUX_BRIDGE_NAME) {
    return { mode: "invalid" };
  }
  return { mode: "bridge", port };
}

function parsePortNumber(raw: string): number | undefined {
  const text = raw.trim();
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(text)) return undefined;
  const value = Number.parseInt(
    text.toLowerCase().startsWith("0x") ? text.slice(2) : text,
    text.toLowerCase().startsWith("0x") ? 16 : 10,
  );
  if (!Number.isInteger(value) || value <= 0 || value > 0xffff) return undefined;
  return value;
}

async function resolvePhysicalBridgePort(
  interfaceName: string,
  bridgePort: string,
  deps: LinuxBridgeRouteDeps,
): Promise<BridgeEvidence<number>> {
  if (
    interfaceName !== LINUX_BRIDGE_NAME ||
    !LINUX_INTERFACE_NAME.test(bridgePort) ||
    bridgePort === LINUX_BRIDGE_NAME
  ) {
    return { kind: "reject" };
  }
  const bridgeRoot = `/sys/class/net/${LINUX_BRIDGE_NAME}`;
  if (!(await deps.pathExists(`${bridgeRoot}/bridge`))) return { kind: "reject" };
  if (!(await deps.pathExists(`${bridgeRoot}/brif/${bridgePort}`))) return { kind: "reject" };
  // /sys/class/net/<if>/device 是物理设备节点；tap/veth/bridge 等虚拟口不存在该节点。
  if (!(await deps.pathExists(`/sys/class/net/${bridgePort}/device`))) {
    return { kind: "reject" };
  }
  if (await deps.pathExists(`/sys/class/net/${bridgePort}/bridge`)) {
    return { kind: "reject" };
  }
  let rawPortNumber: string;
  try {
    rawPortNumber = await deps.readText(`${bridgeRoot}/brif/${bridgePort}/port_no`);
  } catch {
    return { kind: "unknown" };
  }
  const portNumber = parsePortNumber(rawPortNumber);
  if (portNumber === undefined) return { kind: "unknown" };
  return { kind: "ok", value: portNumber };
}

export async function verifyLinuxBridgePhysicalSource(
  interfaceName: string,
  sourceAddress: string,
  bridgePort: string,
  deps: LinuxBridgeRouteDeps,
): Promise<boolean> {
  try {
    if (!deps.hasAddress(interfaceName, sourceAddress)) return false;
    return (await resolvePhysicalBridgePort(interfaceName, bridgePort, deps)).kind === "ok";
  } catch {
    return false;
  }
}

function parseRouteOutput(stdout: string, route: ReleaseUploadRoute): BridgeEvidence<true> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { kind: "unknown" };
  }
  if (!Array.isArray(parsed)) return { kind: "unknown" };
  if (parsed.length === 0) return { kind: "unknown" };
  if (parsed.length !== 1) return { kind: "reject" };
  const entry = parsed[0];
  if (!isRecord(entry)) return { kind: "unknown" };
  if (typeof entry.dev !== "string" || typeof entry.from !== "string") {
    return { kind: "unknown" };
  }
  if (entry.dev !== route.interfaceName || entry.from !== route.sourceAddress) {
    return { kind: "reject" };
  }
  if (typeof entry.src === "string" && entry.src !== route.sourceAddress) {
    return { kind: "reject" };
  }
  // 任何网关下一跳都表示不是同网段直连路径。
  if ("gateway" in entry || "via" in entry) return { kind: "reject" };
  return { kind: "ok", value: true };
}

function normalizeNeighborStates(value: unknown): string[] | undefined {
  if (typeof value === "string") return value ? [value.toUpperCase()] : [];
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value.map((item) => item.toUpperCase());
  }
  return undefined;
}

function parseNeighborMac(stdout: string, route: ReleaseUploadRoute): BridgeEvidence<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { kind: "unknown" };
  }
  if (!Array.isArray(parsed)) return { kind: "unknown" };
  const entries: Record<string, unknown>[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) return { kind: "unknown" };
    entries.push(item);
  }
  const matching = entries.filter((entry) => entry.dst === route.remoteAddress);
  if (matching.length === 0) return { kind: "unknown" };
  if (matching.length > 1) return { kind: "reject" };
  const entry = matching[0];
  if (!entry) return { kind: "unknown" };
  if (typeof entry.dev !== "string") return { kind: "unknown" };
  if (entry.dev !== route.interfaceName) return { kind: "reject" };
  if (typeof entry.lladdr !== "string") return { kind: "unknown" };
  const mac = entry.lladdr.toLowerCase();
  if (!MAC_ADDRESS.test(mac) || mac === "00:00:00:00:00:00") return { kind: "unknown" };
  if ((Number.parseInt(mac.slice(0, 2), 16) & 1) !== 0) return { kind: "unknown" };
  const states = normalizeNeighborStates(entry.state);
  if (!states || states.length === 0 || states.some((state) => !NEIGHBOR_STATES.has(state))) {
    return { kind: "unknown" };
  }
  return { kind: "ok", value: mac };
}

interface BridgeFdbEntry {
  mac: string;
  portNumber: number;
  isLocal: boolean;
}

function parseBridgeFdb(buffer: Buffer): BridgeFdbEntry[] | undefined {
  if (buffer.length % FDB_ENTRY_SIZE !== 0) return undefined;
  const entries: BridgeFdbEntry[] = [];
  for (let offset = 0; offset < buffer.length; offset += FDB_ENTRY_SIZE) {
    const rawLocal = buffer.readUInt8(offset + 7);
    if (rawLocal !== 0 && rawLocal !== 1) return undefined;
    const mac = Array.from(buffer.subarray(offset, offset + 6), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(":");
    // struct __fdb_entry: mac_addr[6] @0, port_no @6, is_local @7, port_hi @12。
    const portNumber = buffer.readUInt8(offset + 6) | (buffer.readUInt8(offset + 12) << 8);
    entries.push({ mac, portNumber, isLocal: rawLocal === 1 });
  }
  return entries;
}

function matchBridgeFdb(
  buffer: Buffer,
  mac: string,
  expectedPortNumber: number,
): BridgeEvidence<number> {
  const entries = parseBridgeFdb(buffer);
  if (!entries) return { kind: "unknown" };
  const matching = entries.filter((entry) => entry.mac === mac);
  if (matching.length === 0) return { kind: "unknown" };
  if (matching.length > 1) return { kind: "reject" };
  const entry = matching[0];
  if (!entry) return { kind: "unknown" };
  if (entry.isLocal) return { kind: "reject" };
  if (entry.portNumber !== expectedPortNumber) return { kind: "reject" };
  return { kind: "ok", value: entry.portNumber };
}

export async function verifyLinuxBridgePlatformRoute(
  route: ReleaseUploadRoute,
  bridgePort: string,
  signal: AbortSignal,
  deps: LinuxBridgeRouteDeps,
): Promise<boolean | undefined> {
  try {
    if (!deps.hasAddress(route.interfaceName, route.sourceAddress)) return false;
    const physicalPort = await resolvePhysicalBridgePort(route.interfaceName, bridgePort, deps);
    if (physicalPort.kind === "reject") return false;
    if (physicalPort.kind === "unknown") return undefined;

    const routeOutput = await deps.run(
      "ip",
      ["-j", "route", "get", route.remoteAddress, "from", route.sourceAddress],
      signal,
    );
    const chosenRoute = parseRouteOutput(routeOutput, route);
    if (chosenRoute.kind === "reject") return false;
    if (chosenRoute.kind === "unknown") return undefined;

    const neighborOutput = await deps.run(
      "ip",
      ["-j", "neigh", "show", route.remoteAddress],
      signal,
    );
    const neighborMac = parseNeighborMac(neighborOutput, route);
    if (neighborMac.kind === "reject") return false;
    if (neighborMac.kind === "unknown") return undefined;

    let fdb: Buffer;
    try {
      fdb = await deps.readBinary(`/sys/class/net/${route.interfaceName}/brforward`);
    } catch {
      return undefined;
    }
    const fdbEntry = matchBridgeFdb(fdb, neighborMac.value, physicalPort.value);
    if (fdbEntry.kind === "reject") return false;
    if (fdbEntry.kind === "unknown") return undefined;
    return true;
  } catch {
    return undefined;
  }
}
