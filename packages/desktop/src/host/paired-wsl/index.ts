import { randomUUID } from "node:crypto";
import { RemoteServiceAccess } from "@zcode/client";
import {
  Event,
  type IChannel,
  type IChannelClient,
  type IChannelServer,
  type IServerChannel,
} from "@zcode/rpc";
import type { IServiceAccessor, RemoteProjectDirectory, RemoteProjectHost } from "@zcode/services";
import {
  ServiceChannels as C,
  buildRemoteHostWorkspaceIdentity,
  parseRemoteWorkspaceIdentity,
  serverRemoteInfoSchema,
  type ServerRemoteInfo,
  type ServerConnectOptions,
} from "@zcode/shared";
import { isPairedDeviceServerTarget, PAIRED_WSL_URL_SCHEME } from "@zcode/shared/paired-devices";
import type { DesktopPairedWslContract, PairedWslConnection } from "./contract.js";

const channels = new Set<string>([
  C.Project,
  C.SourceServerWorkspace,
  C.Broadcast,
  C.ZCodeTask,
  C.ZCodeSession,
  C.ZCodeAgent,
  C.File,
  C.FileWatcher,
  C.MediaPreview,
  C.Terminal,
  C.Git,
  C.GitCheckpoint,
  C.System,
  C.Setting,
  C.ModelSelection,
  C.ProviderSettings,
  C.ClientConfig,
  C.Skills,
  C.Plugins,
  C.UsageStats,
  C.PromptAttachmentTransfer,
]);
const tunnel = "paired-wsl";
function serverId(host: RemoteProjectHost) {
  return parseRemoteWorkspaceIdentity(buildRemoteHostWorkspaceIdentity(host.id, "/"))
    ?.sourceServerId;
}
type Source = { host: RemoteProjectHost; info?: ServerRemoteInfo; generation?: string };
type Snapshot = { wslSources: Source[]; entries: RemoteProjectDirectory["entries"] };

// 目标端只接受自己目录里的 WSL，不能让配对端指定任意 server 或凭据频道。
// 复用 Source 原始 RPC，避免配对 mapper 把 Ubuntu 路径登记为 Windows 本机路径。
export function exposePairedWsl(
  server: IChannelServer,
  read: () => Promise<RemoteProjectDirectory>,
  online: (id: string) => Pick<PairedWslConnection, "services" | "serverInfo"> | undefined,
  getSourceChannelClient: (owner: IServiceAccessor) => IChannelClient | undefined,
) {
  const routes = new Map<
    string,
    { generation: string; owner: IServiceAccessor; membership: string }
  >();
  function resolve(raw: unknown) {
    const { id, generation, name, arg } = raw as {
      id: string;
      generation: string;
      name: string;
      arg: unknown;
    };
    const route = routes.get(id);
    if (
      !route ||
      route.generation !== generation ||
      !channels.has(name) ||
      online(id)?.services !== route.owner
    )
      throw new Error("project.host-offline");
    const client = getSourceChannelClient(route.owner);
    if (!client) throw new Error("project.host-offline");
    return {
      channel: client.getChannel(name),
      arg,
      current: () => routes.get(id) === route && online(id)?.services === route.owner,
    };
  }
  const relay: IServerChannel = {
    async call<T>(
      _context: string,
      command: string,
      raw?: unknown,
      token?: import("@zcode/rpc").CancellationToken,
    ) {
      const { channel, arg, current } = resolve(raw);
      const value = await channel.call<T>(command, arg, token);
      if (!current()) throw new Error("project.host-offline");
      return value;
    },
    listen<T>(_context: string, event: string, raw?: unknown) {
      const { channel, arg, current } = resolve(raw);
      return Event.filter(channel.listen<T>(event, arg), current);
    },
  };
  server.registerChannel(tunnel, relay);
  return async (): Promise<Snapshot> => {
    const directory = await read();
    const wslSources: Source[] = [];
    const retained = new Set<string>();
    for (const host of directory.hosts) {
      if (host.target?.kind !== "wsl" || host.pairedParentHostId) continue;
      const id = serverId(host);
      if (!id || !directory.entries.some((entry) => entry.hostId === host.id)) continue;
      const connection = online(id);
      if (!connection || !getSourceChannelClient(connection.services)) {
        wslSources.push({ host });
        continue;
      }
      retained.add(id);
      let route = routes.get(id);
      if (!route || route.owner !== connection.services || route.membership !== host.membershipId) {
        route = {
          owner: connection.services,
          generation: randomUUID(),
          membership: host.membershipId,
        };
        routes.set(id, route);
      }
      wslSources.push({
        host,
        generation: route.generation,
        info: { ...connection.serverInfo, workspaces: [] },
      });
    }
    for (const id of routes.keys()) if (!retained.has(id)) routes.delete(id);
    return {
      wslSources,
      entries: directory.entries.filter((e) => wslSources.some((s) => s.host.id === e.hostId)),
    };
  };
}

type Transport = { client: IChannelClient; closed: AbortSignal; pending?: Promise<Snapshot> };
const transports = new WeakMap<object, Transport>();
export function registerPairedTransport(owner: IServiceAccessor, client: IChannelClient) {
  const life = new AbortController();
  transports.set(owner, { client, closed: life.signal });
  return () => {
    transports.delete(owner);
    life.abort();
  };
}

type Route = {
  transport: Transport;
  info: ServerRemoteInfo;
  generation: string;
  life: AbortController;
};
export function createPairedWslProjection(
  owner: (id: string) => object | undefined,
  connect: (target: ServerConnectOptions) => Promise<unknown>,
): DesktopPairedWslContract {
  const routes = new Map<string, Route>();
  function open(target: ServerConnectOptions, close: () => void): PairedWslConnection {
    const id = target.serverId;
    const route = routes.get(target.url);
    if (!route || route.info.serverId !== id || route.life.signal.aborted)
      throw new Error("project.host-offline");
    const relay = route.transport.client.getChannel(tunnel);
    const services = new RemoteServiceAccess({
      getChannel<T extends IChannel>(name: string): T {
        const wrap = (arg: unknown) => ({ id, generation: route.generation, name, arg });
        const channel: IChannel = {
          call: (command, arg, token) => relay.call(command, wrap(arg), token),
          listen: (event, arg) => relay.listen(event, wrap(arg)),
        };
        return channel as T;
      },
    });
    route.life.signal.addEventListener("abort", close, { once: true });
    return {
      serverInfo: route.info,
      services,
      dispose: () => route.life.signal.removeEventListener("abort", close),
    };
  }
  async function project(directory: RemoteProjectDirectory) {
    const peers = directory.hosts.filter(
      (h) => isPairedDeviceServerTarget(h.target ?? undefined) && h.connectionStatus === "online",
    );
    const snapshots = await Promise.allSettled(
      peers.map(async (parent) => {
        const parentId = serverId(parent);
        if (!parentId) return;
        const physical = owner(parentId);
        const transport = physical && transports.get(physical);
        if (!transport) return;
        // 旧版 readDirectory 忽略参数，缺少 wslSources 时只能展示父设备，禁止递归枚举。
        transport.pending ??= transport.client
          .getChannel(C.RemoteProjects)
          .call<Snapshot>("readDirectory", [{ pairedWslOnly: true }])
          .finally(() => {
            transport.pending = undefined;
          });
        const data = await transport.pending;
        if (
          !Array.isArray(data.wslSources) ||
          !Array.isArray(data.entries) ||
          transport.closed.aborted ||
          owner(parentId) !== physical
        )
          return;
        return { parent, transport, data };
      }),
    );
    const result = { hosts: [...directory.hosts], entries: [...directory.entries] };
    for (const snapshot of snapshots) {
      if (snapshot.status !== "fulfilled" || !snapshot.value) continue;
      const { parent, transport, data } = snapshot.value;
      if (transport.closed.aborted) continue;
      // 对端移除成员时，即使物理配对仍在线，也要回收对应的逻辑连接。
      for (const route of routes.values()) {
        if (
          route.transport === transport &&
          !data.wslSources.some((source) => source.generation === route.generation)
        )
          route.life.abort();
      }
      for (const { host, generation, info } of data.wslSources) {
        if (host.target?.kind !== "wsl" || result.hosts.some((h) => h.id === host.id)) continue;
        const id = serverId(host);
        if (!id) continue;
        const url =
          PAIRED_WSL_URL_SCHEME +
          "//" +
          encodeURIComponent(parent.id) +
          "/" +
          encodeURIComponent(id);
        const target = { kind: "server" as const, serverId: id, url, name: host.target.distro };
        let route = routes.get(url);
        if (route && (route.transport !== transport || route.generation !== generation)) {
          route.life.abort();
          route = undefined;
        }
        if (owner(id) && !route) continue;
        const parsed = serverRemoteInfoSchema.safeParse(info);
        if (
          generation &&
          parsed.success &&
          parsed.data.serverId === id &&
          !transport.closed.aborted
        ) {
          if (!route) {
            const life = new AbortController();
            route = { transport, info: parsed.data, generation, life };
            routes.set(url, route);
            transport.closed.addEventListener("abort", () => life.abort(), {
              once: true,
              signal: life.signal,
            });
            life.signal.addEventListener("abort", () => routes.delete(url), { once: true });
          }
          if (!owner(id)) {
            try {
              await connect(target);
            } catch {
              route.life.abort();
              route = undefined;
            }
          }
          if (transport.closed.aborted || route?.life.signal.aborted) continue;
        }
        result.hosts.push({
          ...host,
          kind: "server",
          target,
          pairedParentHostId: parent.id,
          membershipId: JSON.stringify([parent.membershipId, host.membershipId, generation]),
          connectionStatus: route && owner(id) ? "online" : "offline",
        });
        for (const entry of data.entries)
          if (entry.hostId === host.id)
            result.entries.push({
              ...entry,
              id: JSON.stringify([parent.id, entry.id]),
              legacyWorkspace: null,
            });
      }
    }
    return result;
  }
  return { open, project };
}
