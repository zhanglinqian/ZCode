import { describe, expect, it } from "vitest";
import { RemoteServiceAccess } from "@zcode/client";
import {
  ChannelClient,
  ChannelServer,
  Emitter,
  MessagePortProtocol,
  ProxyChannel,
} from "@zcode/rpc";
import { ServiceChannels, SERVER_REMOTE_PROTOCOL_VERSION } from "@zcode/shared";
import {
  createPairedWslProjection,
  exposePairedWsl,
  registerPairedTransport,
} from "../src/host/paired-wsl/index.js";
import { selectDeviceView } from "@zcode/ui/project-sidebar-view";

/**
 * 侧栏设备视图（docs/paired-devices §3.6）。
 *
 * 不变量：
 * - 未选设备（本机视图）= 本机 + Source 主机（WSL / SSH / Docker）的项目与任务。
 *   Source 主机不进设备切换器（切换器只有本机 + 配对设备），原实现严格只留 local，
 *   WSL 项目被读取后在发布层整体丢弃，侧栏永远看不到（4.0.7–4.2.2）。
 * - 选中配对设备时只看那台，Source 主机与本机都隐藏。
 */

const PAIRED_DEVICE_ID = "f401da6288b3fcb94c4103f3dc3849be";
const PAIRED_HOST_ID = `remote:server:paired-device-${PAIRED_DEVICE_ID}`;
const WSL_HOST_ID = "remote:server:11111111-2222-3333-4444-555555555555";

type TreeRow = { id: string; hostId: string };
type TreeInput = { projects: TreeRow[]; tasks: TreeRow[] };

function tree(): TreeInput {
  return {
    projects: [
      {
        id: "p-local",
        hostId: "local",
        name: "本地项目",
        roots: [],
        pinned: false,
        deleted: false,
        position: 0,
        createdAt: 0,
        updatedAt: 0,
      },
      {
        id: "p-wsl",
        hostId: WSL_HOST_ID,
        name: "WSL 项目",
        roots: [],
        pinned: false,
        deleted: false,
        position: 1,
        createdAt: 0,
        updatedAt: 0,
      },
      {
        id: "p-paired",
        hostId: PAIRED_HOST_ID,
        name: "对端项目",
        roots: [],
        pinned: false,
        deleted: false,
        position: 2,
        createdAt: 0,
        updatedAt: 0,
      },
    ],
    tasks: [
      { id: "t-local", hostId: "local" } as never,
      { id: "t-wsl", hostId: WSL_HOST_ID } as never,
      { id: "t-paired", hostId: PAIRED_HOST_ID } as never,
    ],
  } as unknown as Parameters<typeof selectDeviceView>[0];
}

function directory(hosts: { id: string; target?: unknown }[]) {
  return { hosts } as never;
}

describe("配对 WSL 的 RPC 边界", () => {
  it("通过同一配对传输读取 Source 树，拒绝凭据、过期代次和已移除的入口", async () => {
    const transport = () => {
      const { port1, port2 } = new MessageChannel();
      const client = new ChannelClient(new MessagePortProtocol(port1));
      const server = new ChannelServer(new MessagePortProtocol(port2), "test");
      return {
        client,
        server,
        dispose() {
          client.dispose();
          server.dispose();
          port1.close();
          port2.close();
        },
      };
    };
    const peer = transport();
    const source = transport();
    const desktop = new RemoteServiceAccess(peer.client);
    const ubuntu = new RemoteServiceAccess(source.client);
    const release = registerPairedTransport(desktop, peer.client);
    const id = WSL_HOST_ID.split(":").at(-1)!;
    const parent = {
      id: PAIRED_HOST_ID,
      membershipId: "peer",
      kind: "server" as const,
      position: 0,
      target: { kind: "server" as const, url: `paired-device://${PAIRED_DEVICE_ID}@relay:1` },
      connectionStatus: "online" as const,
    };
    const wsl = {
      id: WSL_HOST_ID,
      membershipId: "wsl",
      kind: "wsl" as const,
      target: { kind: "wsl" as const, distro: "Ubuntu" },
      position: 1,
    };
    const entry = {
      id: "entry",
      hostId: WSL_HOST_ID,
      projectId: "p-wsl",
      name: "ZCode",
      roots: [],
      legacyWorkspace: null,
      lastSyncedAt: null,
    };
    const entries = [entry];
    const changed = new Emitter<{ channel: string }>();
    source.server.registerChannel(
      ServiceChannels.Broadcast,
      ProxyChannel.fromService({ onMessage: changed.event }),
    );
    const info = {
      serverId: id,
      version: "4.2.3",
      protocolVersion: SERVER_REMOTE_PROTOCOL_VERSION,
      authRequired: true,
      workspaces: [],
      capabilities: { desktopContinuous: true, websocketRpc: true, virtualProjects: true },
    } as const;
    const snapshot = exposePairedWsl(
      peer.server,
      async () => ({ hosts: [parent, wsl], entries }),
      (key) =>
        key === id ? { services: ubuntu, serverInfo: { ...info, workspaces: [] } } : undefined,
      (owner) => (owner === ubuntu ? source.client : undefined),
    );
    peer.server.registerChannel(
      ServiceChannels.RemoteProjects,
      ProxyChannel.fromService({ readDirectory: snapshot }),
    );
    source.server.registerChannel(
      ServiceChannels.Project,
      ProxyChannel.fromService({
        readTree: async () => ({ projects: [{ hostId: WSL_HOST_ID }], tasks: [] }),
      }),
    );
    let current: RemoteServiceAccess | undefined;
    const projection = createPairedWslProjection(
      (key) => (key === id ? current : desktop),
      async (target) => {
        current = projection.open(target, () => {
          current = undefined;
        }).services as RemoteServiceAccess;
      },
    );
    try {
      const result = await projection.project({ hosts: [parent], entries: [] });
      expect(result.hosts.map((h) => h.id)).toEqual([PAIRED_HOST_ID, WSL_HOST_ID]);
      expect(result.hosts[1]?.pairedParentHostId).toBe(PAIRED_HOST_ID);
      const access = current!;
      const received = new Promise<string>((resolve) =>
        access.broadcastService.onMessage((event) => resolve(event.channel)),
      );
      expect((await access.projectService.readTree()).projects[0]?.hostId).toBe(WSL_HOST_ID);
      changed.fire({ channel: "state:projects" });
      expect(await received).toBe("state:projects");
      await expect(access.credentialService.load("blocked")).rejects.toThrow(
        "project.host-offline",
      );
      entries.length = 0;
      expect((await projection.project({ hosts: [parent], entries: [] })).hosts).toEqual([parent]);
      expect(current).toBeUndefined();
      await expect(access.projectService.readTree()).rejects.toThrow("project.host-offline");
      entries.push(entry);
      await projection.project({ hosts: [parent], entries: [] });
      expect(current).toBeDefined();
      release();
      expect(current).toBeUndefined();
      expect((await projection.project({ hosts: [parent], entries: [] })).hosts).toEqual([parent]);
    } finally {
      changed.dispose();
      release();
      peer.dispose();
      source.dispose();
    }
  });
});

describe("侧栏设备视图", () => {
  it("未选设备：本机视图包含本机与 Source 主机（WSL）的项目与任务", () => {
    const view = selectDeviceView(
      tree(),
      null,
      directory([
        { id: WSL_HOST_ID, target: { kind: "wsl", distro: "Ubuntu" } },
        {
          id: PAIRED_HOST_ID,
          target: {
            kind: "server",
            url: "paired-device://f401da6288b3fcb94c4103f3dc3849be@10.0.0.1:47310",
          },
        },
      ]),
    );
    expect(view.projects.map((p) => p.id)).toEqual(["p-local", "p-wsl"]);
    expect(view.tasks.map((t) => (t as { id: string }).id)).toEqual(["t-local", "t-wsl"]);
  });

  it("选中配对设备：只看那台，本机与 Source 主机都隐藏", () => {
    const view = selectDeviceView(
      tree(),
      PAIRED_HOST_ID,
      directory([
        { id: WSL_HOST_ID, target: { kind: "wsl", distro: "Ubuntu" } },
        {
          id: PAIRED_HOST_ID,
          target: {
            kind: "server",
            url: "paired-device://f401da6288b3fcb94c4103f3dc3849be@10.0.0.1:47310",
          },
        },
      ]),
    );
    expect(view.projects.map((p) => p.id)).toEqual(["p-paired"]);
    expect(view.tasks.map((t) => (t as { id: string }).id)).toEqual(["t-paired"]);
  });

  it("对端 WSL 只跟随其父设备，保留 Source 身份且不泄漏到本机或其他配对设备", () => {
    const hosts = [
      { id: WSL_HOST_ID, pairedParentHostId: PAIRED_HOST_ID },
      {
        id: PAIRED_HOST_ID,
        target: { kind: "server", url: `paired-device://${PAIRED_DEVICE_ID}@relay:1` },
      },
    ];
    const input = tree();
    const peer = selectDeviceView(input, PAIRED_HOST_ID, directory(hosts));
    expect(peer.projects.map((p) => p.hostId)).toEqual([WSL_HOST_ID, PAIRED_HOST_ID]);
    expect(peer.tasks.map((t) => t.hostId)).toEqual([WSL_HOST_ID, PAIRED_HOST_ID]);
    expect(selectDeviceView(input, null, directory(hosts)).projects.map((p) => p.id)).toEqual([
      "p-local",
    ]);
    expect(selectDeviceView(input, "other", directory(hosts)).tasks).toEqual([]);
  });

  it("未选设备且没有目录信息时退化为只显示本机（不抛错）", () => {
    const view = selectDeviceView(tree(), null);
    expect(view.projects.map((p) => p.id)).toEqual(["p-local"]);
  });
});
