import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// 产品源码内部使用 .js 后缀的相对导入指向 .ts 文件（Node strip-only 不做该映射）。
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (error?.code === "ERR_MODULE_NOT_FOUND" && specifier.endsWith(".js")) {
        return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
      }
      throw error;
    }
  },
});

const { resolveLinuxBridgePort, verifyLinuxBridgePhysicalSource, verifyLinuxBridgePlatformRoute } =
  await import("../../packages/desktop/src/shared/paired-devices/release-upload/linuxBridgeRoute.ts");

const BRIDGE = "br-owlan";
const PHYSICAL_PORT = "enp3s0";
const VIRTUAL_PORT = "owrt-tap";
const SOURCE = "192.168.60.3";
const REMOTE = "192.168.60.190";
const PEER_MAC = "a4:83:e7:01:02:03";
const PHYSICAL_PORT_NO = "0x1\n";
const VIRTUAL_PORT_NO = 2;

function fdbEntry(mac, portNo, isLocal = 0) {
  const entry = Buffer.alloc(16);
  mac.split(":").forEach((part, index) => {
    entry[index] = Number.parseInt(part, 16);
  });
  entry[6] = portNo & 0xff;
  entry[7] = isLocal;
  entry[12] = (portNo >> 8) & 0xff;
  return entry;
}

function fdbFile(...entries) {
  return Buffer.concat(entries);
}

function routeOutput(overrides = {}) {
  return JSON.stringify([
    {
      dst: REMOTE,
      from: SOURCE,
      dev: BRIDGE,
      src: SOURCE,
      ...overrides,
    },
  ]);
}

function neighborOutput(overrides = {}) {
  return JSON.stringify([
    {
      dst: REMOTE,
      dev: BRIDGE,
      lladdr: PEER_MAC,
      state: ["REACHABLE"],
      ...overrides,
    },
  ]);
}

function createFixtureDeps(options = {}) {
  const files = new Map();
  const add = (path, value = "exists") => files.set(path, value);
  if (options.bridge !== false) add(`/sys/class/net/${BRIDGE}/bridge`);
  if (options.bridgePort !== false) add(`/sys/class/net/${BRIDGE}/brif/${PHYSICAL_PORT}`);
  if (options.physicalPort !== false) add(`/sys/class/net/${PHYSICAL_PORT}/device`);
  if (options.nestedBridge === true) add(`/sys/class/net/${PHYSICAL_PORT}/bridge`);
  if (options.portNo !== undefined) {
    add(`/sys/class/net/${BRIDGE}/brif/${PHYSICAL_PORT}/port_no`, options.portNo);
  } else if (options.bridgePort !== false) {
    add(`/sys/class/net/${BRIDGE}/brif/${PHYSICAL_PORT}/port_no`, PHYSICAL_PORT_NO);
  }
  if (options.virtualPort === true) {
    add(`/sys/class/net/${BRIDGE}/brif/${VIRTUAL_PORT}`);
    add(`/sys/class/net/${BRIDGE}/brif/${VIRTUAL_PORT}/port_no`, `${VIRTUAL_PORT_NO}\n`);
  }
  const fdb = options.fdb === null ? null : (options.fdb ?? fdbFile(fdbEntry(PEER_MAC, 1, 0)));
  if (fdb !== null) add(`/sys/class/net/${BRIDGE}/brforward`, fdb);
  for (const [path, value] of Object.entries(options.files ?? {})) add(path, value);

  const calls = [];
  const pathExists = options.pathExists ?? (async (path) => files.has(path));
  const deps = {
    calls,
    hasAddress:
      options.hasAddress ??
      ((interfaceName, sourceAddress) => interfaceName === BRIDGE && sourceAddress === SOURCE),
    pathExists,
    async readText(path) {
      if (!files.has(path)) throw new Error(`ENOENT ${path}`);
      return String(files.get(path));
    },
    async readBinary(path) {
      if (!files.has(path)) throw new Error(`ENOENT ${path}`);
      const value = files.get(path);
      return Buffer.isBuffer(value) ? value : Buffer.from(value);
    },
    async run(command, args) {
      calls.push([command, ...args]);
      if (command !== "ip") throw new Error(`unexpected command ${command}`);
      if (args[0] === "-j" && args[1] === "route" && args[2] === "get") {
        if (options.routeError) throw options.routeError;
        return options.route ?? routeOutput();
      }
      if (args[0] === "-j" && args[1] === "neigh") {
        if (options.neighError) throw options.neighError;
        return options.neigh ?? neighborOutput();
      }
      throw new Error(`unexpected ip args ${args.join(" ")}`);
    },
  };
  return deps;
}

test("Linux 桥接端口配置仅在显式环境变量有效时启用", () => {
  assert.deepEqual(resolveLinuxBridgePort({}), { mode: "physical" });
  assert.deepEqual(resolveLinuxBridgePort({ FENJUE_RELEASE_UPLOAD_BRIDGE_PORT: "enp3s0" }), {
    mode: "bridge",
    port: "enp3s0",
  });
  for (const invalid of ["", "  ", "../enp3s0", "owrt tap", "br-owlan", "a".repeat(16)]) {
    assert.deepEqual(resolveLinuxBridgePort({ FENJUE_RELEASE_UPLOAD_BRIDGE_PORT: invalid }), {
      mode: "invalid",
    });
  }
});

test("Linux 桥接预检只接受 br-owlan 下的物理从端口", async () => {
  const deps = createFixtureDeps({ virtualPort: true });
  assert.equal(await verifyLinuxBridgePhysicalSource(BRIDGE, SOURCE, PHYSICAL_PORT, deps), true);
  // 虚拟 tap（FDB 口 2）即使挂在桥下也缺少 /device，必须拒绝。
  assert.equal(await verifyLinuxBridgePhysicalSource(BRIDGE, SOURCE, VIRTUAL_PORT, deps), false);
  // 网桥名固定为 br-owlan，其它接口不能作为桥接模式网卡。
  assert.equal(await verifyLinuxBridgePhysicalSource("eth0", SOURCE, PHYSICAL_PORT, deps), false);
  // 源地址必须属于该网桥。
  assert.equal(
    await verifyLinuxBridgePhysicalSource(BRIDGE, "192.168.60.200", PHYSICAL_PORT, deps),
    false,
  );
  assert.equal(
    await verifyLinuxBridgePhysicalSource(
      BRIDGE,
      SOURCE,
      PHYSICAL_PORT,
      createFixtureDeps({ bridgePort: false }),
    ),
    false,
  );
  assert.equal(
    await verifyLinuxBridgePhysicalSource(
      BRIDGE,
      SOURCE,
      PHYSICAL_PORT,
      createFixtureDeps({ physicalPort: false }),
    ),
    false,
  );
  assert.equal(
    await verifyLinuxBridgePhysicalSource(
      BRIDGE,
      SOURCE,
      PHYSICAL_PORT,
      createFixtureDeps({ nestedBridge: true }),
    ),
    false,
  );
  assert.equal(
    await verifyLinuxBridgePhysicalSource(
      BRIDGE,
      SOURCE,
      PHYSICAL_PORT,
      createFixtureDeps({ bridge: false }),
    ),
    false,
  );
});

test("Linux 桥接持续核验接受直连路由、邻居 MAC 与物理口 1 的 FDB 一致", async () => {
  const deps = createFixtureDeps({
    fdb: fdbFile(fdbEntry(PEER_MAC, 1, 0), fdbEntry("aa:bb:cc:dd:ee:ff", VIRTUAL_PORT_NO, 0)),
  });
  const signal = new AbortController().signal;
  assert.equal(
    await verifyLinuxBridgePlatformRoute(
      {
        interfaceName: BRIDGE,
        sourceAddress: SOURCE,
        remoteAddress: REMOTE,
      },
      PHYSICAL_PORT,
      signal,
      deps,
    ),
    true,
  );
  assert.ok(
    deps.calls.some(
      (call) =>
        call[0] === "ip" &&
        call[1] === "-j" &&
        call[2] === "route" &&
        call[3] === "get" &&
        call[4] === REMOTE &&
        call[5] === "from" &&
        call[6] === SOURCE,
    ),
  );
  assert.ok(deps.calls.some((call) => call[0] === "ip" && call[1] === "-j" && call[2] === "neigh"));
});

test("Linux 桥接持续核验拒绝 FDB 学习到虚拟口 2 或 local 条目", async () => {
  const route = {
    interfaceName: BRIDGE,
    sourceAddress: SOURCE,
    remoteAddress: REMOTE,
  };
  const signal = new AbortController().signal;
  assert.equal(
    await verifyLinuxBridgePlatformRoute(
      route,
      PHYSICAL_PORT,
      signal,
      createFixtureDeps({ fdb: fdbFile(fdbEntry(PEER_MAC, VIRTUAL_PORT_NO, 0)) }),
    ),
    false,
  );
  assert.equal(
    await verifyLinuxBridgePlatformRoute(
      route,
      PHYSICAL_PORT,
      signal,
      createFixtureDeps({ fdb: fdbFile(fdbEntry(PEER_MAC, 1, 1)) }),
    ),
    false,
  );
  assert.equal(
    await verifyLinuxBridgePlatformRoute(
      route,
      PHYSICAL_PORT,
      signal,
      createFixtureDeps({
        fdb: fdbFile(fdbEntry(PEER_MAC, 1, 0), fdbEntry(PEER_MAC, VIRTUAL_PORT_NO, 0)),
      }),
    ),
    false,
  );
});

test("Linux 桥接持续核验拒绝网关和换路", async () => {
  const route = {
    interfaceName: BRIDGE,
    sourceAddress: SOURCE,
    remoteAddress: REMOTE,
  };
  const signal = new AbortController().signal;
  assert.equal(
    await verifyLinuxBridgePlatformRoute(
      route,
      PHYSICAL_PORT,
      signal,
      createFixtureDeps({ route: routeOutput({ gateway: "192.168.60.1" }) }),
    ),
    false,
  );
  assert.equal(
    await verifyLinuxBridgePlatformRoute(
      route,
      PHYSICAL_PORT,
      signal,
      createFixtureDeps({ route: routeOutput({ via: "192.168.60.1" }) }),
    ),
    false,
  );
  assert.equal(
    await verifyLinuxBridgePlatformRoute(
      route,
      PHYSICAL_PORT,
      signal,
      createFixtureDeps({ route: routeOutput({ dev: "enp3s0" }) }),
    ),
    false,
  );
  assert.equal(
    await verifyLinuxBridgePlatformRoute(
      route,
      PHYSICAL_PORT,
      signal,
      createFixtureDeps({ route: routeOutput({ from: "10.9.0.6" }) }),
    ),
    false,
  );
  assert.equal(
    await verifyLinuxBridgePlatformRoute(
      route,
      PHYSICAL_PORT,
      signal,
      createFixtureDeps({ neigh: neighborOutput({ dev: "enp3s0" }) }),
    ),
    false,
  );
  // 持续期间物理口消失（变成虚拟口）立即拒绝。
  const physicalGone = createFixtureDeps({
    pathExists: async (path) => path !== `/sys/class/net/${PHYSICAL_PORT}/device`,
  });
  assert.equal(
    await verifyLinuxBridgePlatformRoute(route, PHYSICAL_PORT, signal, physicalGone),
    false,
  );
});

test("Linux 桥接持续核验将缺样、邻居失败或 FDB 缺失视为不确定并拒绝", async () => {
  const route = {
    interfaceName: BRIDGE,
    sourceAddress: SOURCE,
    remoteAddress: REMOTE,
  };
  const signal = new AbortController().signal;
  for (const deps of [
    createFixtureDeps({ neigh: "[]" }),
    createFixtureDeps({ neigh: neighborOutput({ lladdr: undefined }) }),
    createFixtureDeps({ neigh: neighborOutput({ state: ["FAILED"] }) }),
    createFixtureDeps({ neigh: neighborOutput({ state: [] }) }),
    createFixtureDeps({ neigh: "not-json" }),
    createFixtureDeps({ neighError: new Error("neigh failed") }),
    createFixtureDeps({ route: "not-json" }),
    createFixtureDeps({ route: "[]" }),
    createFixtureDeps({ routeError: new Error("route failed") }),
    createFixtureDeps({ fdb: null }),
    createFixtureDeps({ fdb: fdbFile(fdbEntry("aa:bb:cc:dd:ee:ff", 1, 0)) }),
    createFixtureDeps({ fdb: Buffer.alloc(15) }),
    createFixtureDeps({ portNo: "not-a-port\n" }),
  ]) {
    assert.equal(
      await verifyLinuxBridgePlatformRoute(route, PHYSICAL_PORT, signal, deps),
      undefined,
    );
  }
});

test("Linux 桥接持续核验接受 STALE 邻居但要求 MAC 为单播有效值", async () => {
  const route = {
    interfaceName: BRIDGE,
    sourceAddress: SOURCE,
    remoteAddress: REMOTE,
  };
  const signal = new AbortController().signal;
  assert.equal(
    await verifyLinuxBridgePlatformRoute(
      route,
      PHYSICAL_PORT,
      signal,
      createFixtureDeps({ neigh: neighborOutput({ state: ["STALE"] }) }),
    ),
    true,
  );
  assert.equal(
    await verifyLinuxBridgePlatformRoute(
      route,
      PHYSICAL_PORT,
      signal,
      createFixtureDeps({ neigh: neighborOutput({ lladdr: "ff:ff:ff:ff:ff:ff" }) }),
    ),
    undefined,
  );
});
