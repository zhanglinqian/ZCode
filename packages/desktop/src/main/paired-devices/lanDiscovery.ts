import { Bonjour, type Service } from "bonjour-service";
import type { PairedDeviceId } from "@zcode/shared/paired-devices";

/** 局域网里发现的一台运行着 ZCode 且开启了配对设备功能的电脑。 */
export interface DiscoveredPairedDevice {
  deviceId: PairedDeviceId;
  displayName: string;
  host: string;
  port: number;
}

const SERVICE_TYPE = "zcode-paired";
/** 记录超过这个时间没有刷新就视为离开（mDNS 重announce 间隔通常远小于它）。 */
const STALE_MS = 5 * 60_000;

/**
 * 局域网发现（mDNS/DNS-SD）：把本机广播出去，并收集同网段其他设备当前的直连地址。
 *
 * 发现只用于「把地址填好」：配对仍要经过对方的设备签名与本机用户批准，
 * 局域网上任何人伪造广播最多只能让自己的配对申请出现在对方屏幕上等着被拒绝。
 * 组播被网络屏蔽时这里只是什么都发现不到，不影响配对码与中继。
 */
export function createLanDiscovery(deps: {
  identity: { deviceId: PairedDeviceId; displayName: string };
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
}): LanDiscovery {
  let bonjour: Bonjour | undefined;
  let published = false;
  const found = new Map<string, DiscoveredPairedDevice & { seenAt: number }>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const track = (service: Service) => {
    const id = String(service.txt?.id ?? "");
    const host = service.addresses?.find((address) => /\./.test(address)) ?? service.host;
    if (!/^[0-9a-f]{32}$/.test(id) || !host || !service.port) return;
    if (id === deps.identity.deviceId) return;
    const previous = found.get(id);
    found.set(id, {
      deviceId: id as PairedDeviceId,
      displayName: String(service.txt?.name ?? service.name),
      host,
      port: service.port,
      seenAt: Date.now(),
    });
    if (!previous || previous.host !== host || previous.port !== service.port) {
      deps.logger.info(
        `[paired-devices][lan] discovered device=${id} host=${host} port=${service.port}`,
      );
      emit();
    }
  };

  return {
    advertise(port: number) {
      this.stop();
      bonjour = new Bonjour(undefined, (error: unknown) =>
        deps.logger.warn("[paired-devices][lan] error", error),
      );
      // 实例名带设备短 id，避免两台同名电脑在局域网里互相顶掉广播。
      const name = `${deps.identity.displayName} (${deps.identity.deviceId.slice(0, 8)})`;
      bonjour.publish({
        name,
        type: SERVICE_TYPE,
        port,
        txt: { id: deps.identity.deviceId, name: deps.identity.displayName, v: "1" },
      });
      published = true;
      const browser = bonjour.find({ type: SERVICE_TYPE });
      browser.on("service", track);
      browser.on("serviceChanged", track);
      browser.on("down", (service) => {
        const id = String(service.txt?.id ?? "");
        if (found.delete(id)) emit();
      });
      deps.logger.info(`[paired-devices][lan] advertising port=${port}`);
    },
    stop() {
      if (!bonjour) return;
      published = false;
      try {
        bonjour.unpublishAll();
        bonjour.destroy();
      } catch {
        // 关闭时的网络错误无需处理。
      }
      bonjour = undefined;
    },
    get advertising() {
      return published;
    },
    list() {
      const now = Date.now();
      for (const [id, entry] of found) {
        if (now - entry.seenAt > STALE_MS) found.delete(id);
      }
      return [...found.values()].map(({ seenAt: _seenAt, ...rest }) => rest);
    },
    onUpdated(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export interface LanDiscovery {
  /** 开始广播本机并浏览同网段设备；重复调用会先停止上一次。 */
  advertise(port: number): void;
  stop(): void;
  readonly advertising: boolean;
  list(): DiscoveredPairedDevice[];
  onUpdated(listener: () => void): () => void;
}
