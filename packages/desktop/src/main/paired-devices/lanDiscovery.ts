import { Bonjour, type Service, type ServiceConfig } from "bonjour-service";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { createHash } from "node:crypto";
import { ZCODE_PRODUCT_FLAVOR } from "@zcode/shared";
import type { PairedDeviceId } from "@zcode/shared/paired-devices";

/** 发现是候选地址，不代表对端已通过配对鉴权或连接仍在线。 */
export interface DiscoveredPairedDevice {
  deviceId: PairedDeviceId;
  displayName: string;
  host: string;
  port: number;
}

// 产品命名空间：焚诀用独立 mDNS 服务类型与 host 前缀，同局域网的两个产品互不可见（方案 §4.7）。
const IS_FENJUE = ZCODE_PRODUCT_FLAVOR === "fenjue";
const SERVICE_TYPE = IS_FENJUE ? "fenjue-paired" : "zcode-paired";
const HOST_PREFIX = IS_FENJUE ? "fenjue" : "zcode";
const PRODUCT_ID = IS_FENJUE ? "fenjue" : "zcode";
const INTERFACE_REFRESH_MS = 5_000;
type LanInterface = { address: string; netmask: string };
const BROWSE_REFRESH_MS = 60_000;
type Candidate = { device: DiscoveredPairedDevice; seenAt: number };
type LanInstance = {
  bonjour: Bonjour;
  local: LanInterface;
  browser?: ReturnType<Bonjour["find"]>;
  refresh: () => void;
};

function ipv4Number(address: string): number {
  return address.split(".").reduce((value, octet) => (value << 8) | Number(octet), 0);
}

function onSubnet(address: string, local: LanInterface): boolean {
  const mask = ipv4Number(local.netmask);
  return isIPv4(address) && (ipv4Number(address) & mask) === (ipv4Number(local.address) & mask);
}

function availableInterfaces(): LanInterface[] {
  return Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .filter(
      (entry) =>
        entry.family === "IPv4" &&
        !entry.internal &&
        !entry.address.startsWith("169.254.") &&
        // 根因：/32 点对点接口（如 WireGuard）与无链路层地址的虚拟网卡不承载组播，
        // 交给 Bonjour 后每次轮询都报 interface unavailable（向 224.0.0.251 发送返回 errno 126）。
        entry.netmask !== "255.255.255.255" &&
        entry.mac !== "00:00:00:00:00:00",
    )
    .map((entry) => ({ address: entry.address, netmask: entry.netmask }));
}

/** Main 唯一持有接口实例与候选投影，不依赖默认组播路由，不承载连接或会话业务状态。 */
export function createLanDiscovery(deps: {
  identity: { deviceId: PairedDeviceId; displayName: string };
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
}): LanDiscovery {
  const instances = new Map<string, LanInstance>();
  const candidates = new Map<string, Candidate>();
  const listeners = new Set<() => void>();
  let port = 0;
  let interfaceTimer: ReturnType<typeof setInterval> | undefined;
  let previousProjection = "[]";

  const list = (): DiscoveredPairedDevice[] => {
    const devices = new Map<string, DiscoveredPairedDevice>();
    const ordered = [...candidates.values()].sort((a, b) =>
      b.seenAt - a.seenAt || a.device.host.localeCompare(b.device.host),
    );
    for (const candidate of ordered) {
      if (!devices.has(candidate.device.deviceId))
        devices.set(candidate.device.deviceId, candidate.device);
    }
    return [...devices.values()].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  };
  const emitChanged = () => {
    const projection = JSON.stringify(list());
    if (projection === previousProjection) return;
    previousProjection = projection;
    for (const listener of listeners) listener();
  };
  const removeCandidates = (address: string) => {
    for (const key of candidates.keys()) {
      if (key.startsWith(`${address}|`)) candidates.delete(key);
    }
  };
  const closeInstance = (address: string) => {
    const instance = instances.get(address);
    if (!instance) return;
    instances.delete(address);
    instance.browser?.stop();
    removeCandidates(address);
    try {
      instance.bonjour.unpublishAll(() => instance.bonjour.destroy());
    } catch {
      instance.bonjour.destroy();
    }
  };
  const startInterface = (local: LanInterface) => {
    // 根因：默认组播路由在 Windows 会落到 VMware/VPN；逐接口绑定才能覆盖实际 LAN。
    // 库运行时把 options 原样交给 multicast-dns，但其声明误用了 ServiceConfig。
    // macOS 接收组播必须绑定通配地址；interface 仍约束成员关系与发送网卡。
    const options: Partial<ServiceConfig> & { interface: string; bind: string } = {
      interface: local.address,
      bind: "0.0.0.0",
    };
    const bonjour = new Bonjour(options, (error: unknown) =>
      deps.logger.warn("[paired-devices][lan] interface unavailable", error),
    );

    const keyFor = (service: Service) => `${local.address}|${service.fqdn}`;
    const track = (service: Service) => {
      if (instances.get(local.address)?.bonjour !== bonjour) return;
      const key = keyFor(service);
      candidates.delete(key);
      const id = String(service.txt?.id ?? "");
      const addresses = service.addresses?.filter(isIPv4) ?? [];
      const source = service.referer?.address;
      // A 记录的首项可能是虚拟网卡；只采用在接收接口同网段的已声明地址。
      const host =
        source && addresses.includes(source) && onSubnet(source, local)
          ? source
          : addresses.find((address) => onSubnet(address, local));
      if (/^[0-9a-f]{32}$/.test(id) && id !== deps.identity.deviceId && host && service.port) {
        candidates.set(key, {
          seenAt: Date.now(),
          device: {
            deviceId: id as PairedDeviceId,
            displayName: String(service.txt?.name ?? service.name),
            host,
            port: service.port,
          },
        });
      }
      emitChanged();
    };
    // Bonjour 只在启动时发起查询，同一服务仅 A 记录变化不会触发 srv-update。
    // 重新浏览以恢复首次漏收和换 IP 的设备，保留发布实例及已有连接。
    const refresh = () => {
      const next = bonjour.find({ type: SERVICE_TYPE });
      next.on("up", track);
      next.on("srv-update", track);
      next.on("txt-update", track);
      next.on("down", (service) => {
        if (instances.get(local.address)?.bonjour !== bonjour) return;
        candidates.delete(keyFor(service));
        emitChanged();
      });
      instance.browser?.stop();
      instance.browser = next;
    };
    const instance: LanInstance = { bonjour, local, refresh };
    instances.set(local.address, instance);
    refresh();
    const suffix = createHash("sha256").update(local.address).digest("hex").slice(0, 8);
    bonjour.publish({
      name: `${deps.identity.displayName} (${deps.identity.deviceId.slice(0, 8)}-${suffix})`,
      type: SERVICE_TYPE,
      // 系统 mDNS responder 也拥有 os.hostname；应用另用独立域名，避免地址记录冲突导致系统改名。
      host: `${HOST_PREFIX}-${deps.identity.deviceId}-${suffix}.local`,
      disableIPv6: true,
      port,
      txt: {
        id: deps.identity.deviceId,
        name: deps.identity.displayName,
        v: "1",
        product: PRODUCT_ID,
      },
    });
  };
  let lastBrowse = 0;
  const reconcileInterfaces = () => {
    const now = Date.now();
    const refreshDue = now - lastBrowse >= BROWSE_REFRESH_MS;
    if (refreshDue) {
      lastBrowse = now;
      for (const [key, candidate] of candidates) {
        if (now - candidate.seenAt > 2 * BROWSE_REFRESH_MS) candidates.delete(key);
      }
    }
    const desired = new Map(availableInterfaces().map((local) => [local.address, local]));
    for (const [address, instance] of instances) {
      if (desired.get(address)?.netmask !== instance.local.netmask) closeInstance(address);
    }
    for (const local of desired.values()) {
      const instance = instances.get(local.address);
      try {
        if (!instance) startInterface(local);
        else if (refreshDue) instance.refresh();
      } catch (error) {
        closeInstance(local.address);
        deps.logger.warn("[paired-devices][lan] interface start failed", error);
      }
    }
    emitChanged();
  };
  const stop = () => {
    clearInterval(interfaceTimer);
    interfaceTimer = undefined;
    port = 0;
    for (const address of instances.keys()) closeInstance(address);
    candidates.clear();
    emitChanged();
  };

  return {
    advertise(nextPort) {
      stop();
      port = nextPort;
      reconcileInterfaces();
      // 复用接口轮询，避免为每张网卡另起探测定时器。
      interfaceTimer = setInterval(reconcileInterfaces, INTERFACE_REFRESH_MS);
      interfaceTimer.unref();
      deps.logger.info(
        `[paired-devices][lan] advertising interfaces=${instances.size} port=${port}`,
      );
    },
    stop,
    get advertising() {
      return instances.size > 0;
    },
    list,
    onUpdated(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export interface LanDiscovery {
  advertise(port: number): void;
  stop(): void;
  readonly advertising: boolean;
  list(): DiscoveredPairedDevice[];
  onUpdated(listener: () => void): () => void;
}
