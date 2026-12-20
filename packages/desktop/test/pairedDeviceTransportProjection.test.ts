import { describe, expect, it } from "vitest";
import { createRemoteProjectService } from "@zcode/services/node";
import {
  onlineTransportsByHost,
  usePairedDeviceSwitcherStore,
} from "../../ui/src/store/pairedDeviceSwitcherStore.js";
import type { PairedDeviceRecord } from "@zcode/shared";
import type { RemoteProjectHost } from "@zcode/services";

/**
 * 设备列表的承载标记（docs/paired-devices §7.1「连接方式的展示」）。
 *
 * 出站连接走的是局域网还是中继，此前只在日志里。现在 Host 把它投影到远程项目目录
 * 主机条目的 `transport`，这里钉住通往界面的两层：
 * - 服务层 readDirectory 原样带出在线主机的 transport，没有连接的条目不带；
 * - 界面层只挑 online 的主机，store 在连接状态变化时同步更新与清空。
 *
 * 出站拨号 `connectPairedDevice` 两个成功分支的标记依赖整套 Host 服务，没有单测，
 * 由真机验证（Mac 列表里三台电脑应显示「经中继」）。
 */

const LAN_HOST = "remote:server:paired-device-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const RELAY_HOST = "remote:server:paired-device-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const IDLE_HOST = "remote:server:paired-device-cccccccccccccccccccccccccccccccc";

type Row = Record<string, unknown>;

/** 只为 readDirectory 服务的假库：一条读主机、一条读条目。 */
function fakeDatabase(hosts: Row[]) {
  return {
    exec: () => {},
    prepare: (sql: string) => ({
      all: () => (sql.includes("FROM hosts") ? hosts : []),
      run: () => {},
      get: () => undefined,
    }),
  };
}

function hostRow(id: string): Row {
  return {
    host_id: id,
    membership_id: "11111111-2222-3333-4444-555555555555",
    kind: "server",
    target_json: null,
    position: 0,
    last_connection_status: null,
    last_connection_error: null,
    last_opened_at: null,
  };
}

function project(id: string, state: Record<string, unknown>) {
  const service = createRemoteProjectService({
    database: async () =>
      fakeDatabase([hostRow(LAN_HOST), hostRow(RELAY_HOST), hostRow(IDLE_HOST)]) as never,
    readConnectionStates: async () => new Map([[id, state]] as never),
  });
  return service.readDirectory();
}

describe("服务层：目录带出在线连接的承载", () => {
  it("在线且带 transport 的主机原样带出，其余主机不带", async () => {
    const directory = await project(RELAY_HOST, { connectionStatus: "online", transport: "relay" });
    const byId = new Map(directory.hosts.map((host) => [host.id, host]));
    expect(byId.get(RELAY_HOST)).toMatchObject({ connectionStatus: "online", transport: "relay" });
    expect(byId.get(LAN_HOST)).toMatchObject({ connectionStatus: "offline" });
    expect(byId.get(LAN_HOST)?.transport).toBeUndefined();
  });

  it("局域网与中继两个值都原样带出", async () => {
    const lan = await project(LAN_HOST, { connectionStatus: "online", transport: "lan" });
    expect(lan.hosts.find((host) => host.id === LAN_HOST)?.transport).toBe("lan");
  });

  it("断开后不再带出：状态里没有 transport 的条目，目录里也没有", async () => {
    const directory = await project(RELAY_HOST, { connectionStatus: "offline" });
    expect(directory.hosts.every((host) => host.transport === undefined)).toBe(true);
  });
});

describe("界面层：只显示在线连接的承载", () => {
  const host = (id: string, fields: Partial<RemoteProjectHost>): RemoteProjectHost =>
    ({
      id,
      membershipId: "m",
      kind: "server",
      target: null,
      position: 0,
      ...fields,
    }) as RemoteProjectHost;

  it("只挑 online 且有 transport 的主机；连接中、离线的不挑", () => {
    expect(
      onlineTransportsByHost([
        host(LAN_HOST, { connectionStatus: "online", transport: "lan" }),
        host(RELAY_HOST, { connectionStatus: "connecting", transport: "relay" }),
        host(IDLE_HOST, { connectionStatus: "offline", transport: "lan" }),
      ]),
    ).toEqual({ [LAN_HOST]: "lan" });
  });

  it("在线但没有 transport 的旧版本对端不出现", () => {
    expect(onlineTransportsByHost([host(LAN_HOST, { connectionStatus: "online" })])).toEqual({});
  });

  it("store 随连接状态更新承载；下一次读取没有在线连接时清空", () => {
    const device = (deviceId: string): PairedDeviceRecord => ({
      deviceId: deviceId as PairedDeviceRecord["deviceId"],
      displayName: deviceId,
      platform: "darwin",
      appVersion: "test",
      publicKey: "",
      pairedAt: 1,
    });
    usePairedDeviceSwitcherStore
      .getState()
      .setDevices(
        [device("a".repeat(32))],
        { ["a".repeat(32)]: "online" },
        { ["a".repeat(32)]: "lan" },
      );
    expect(usePairedDeviceSwitcherStore.getState().transportByDevice).toEqual({
      ["a".repeat(32)]: "lan",
    });
    usePairedDeviceSwitcherStore
      .getState()
      .setDevices([device("a".repeat(32))], { ["a".repeat(32)]: "offline" });
    expect(usePairedDeviceSwitcherStore.getState().transportByDevice).toEqual({});
  });
});
