import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import type {
  ZCodeProtocolAgentServerContext,
  ZCodeProtocolSessionRecord,
} from "../src/zcode-protocol/server-types.js";
import { createConversationV4Gateway } from "../src/zcode-protocol/v4-bridge.js";

// 规格：documents/方案设计/焚诀WorkBuddy与MiniMaxCode执行引擎接入方案.md §6.4「配套改动」：
// `v4/codex/management` 的 settings 结果合并 WorkBuddy / MiniMax Code 的本机只读状态，
// 任一失败只降级自身，不影响 Codex / DSH 字段。
type TestSessionStore = Awaited<ReturnType<typeof createSqliteSessionStore>>;

let tempRoot: string;
let store: TestSessionStore;
const savedEnv: Record<string, string | undefined> = {};

async function fakeWorkbuddyApp(root: string, version: string) {
  const app = join(root, "WorkBuddy.app");
  const bin = join(app, "Contents", "Resources", "app.asar.unpacked", "cli", "bin");
  await mkdir(bin, { recursive: true });
  await mkdir(join(app, "Contents"), { recursive: true });
  await writeFile(
    join(app, "Contents", "Info.plist"),
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>5.6.2</string></dict></plist>',
  );
  const cli = join(bin, "codebuddy");
  await writeFile(
    cli,
    `#!/usr/bin/env node\nif (!process.argv.includes("--version")) process.exit(2);\nprocess.stdout.write(${JSON.stringify(version + "\n")});\n`,
  );
  await chmod(cli, 0o755);
  return { app, cli };
}

async function fakeMcode(root: string, version: string) {
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const cli = join(bin, "mcode");
  await writeFile(
    cli,
    `#!/usr/bin/env node\nif (!process.argv.includes("--version")) process.exit(2);\nprocess.stdout.write(${JSON.stringify(version + "\n")});\n`,
  );
  await chmod(cli, 0o755);
  return { bin, cli };
}

async function fakeManagedWorkbuddyNpm(root: string) {
  const bin = join(root, "fake-npm-bin");
  await mkdir(bin, { recursive: true });
  const npm = join(bin, "npm");
  await writeFile(
    npm,
    `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  process.stdout.write("10.0.0\\n");
  process.exit(0);
}
const prefix = argv[argv.indexOf("--prefix") + 1];
const fs = await import("node:fs/promises");
const path = await import("node:path");
const dir = path.join(prefix, process.platform === "win32" ? "node_modules" : path.join("lib", "node_modules"), "@tencent-ai", "codebuddy-code", "bin");
await fs.mkdir(dir, { recursive: true });
const cli = path.join(dir, "codebuddy");
const body = [
  "#!/usr/bin/env node",
  "if (!process.argv.includes('--version')) process.exit(2);",
  "process.stdout.write('2.191.6' + String.fromCharCode(10));",
  "",
].join("\\n");
await fs.writeFile(cli, body);
await fs.chmod(cli, 0o755);
`,
  );
  await chmod(npm, 0o755);
  return npm;
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "local-engine-settings-"));
  store = await createSqliteSessionStore({ dbPath: join(tempRoot, "sessions.db") });
  for (const key of [
    "ZCODE_FENJUE_TOOLS_ROOT",
    "ZCODE_DATA_BASE_DIR",
    "FENJUE_WORKBUDDY_APP",
    "FENJUE_WORKBUDDY_CLI",
    "FENJUE_WORKBUDDY_NODE",
    "FENJUE_WORKBUDDY_CANDIDATE",
    "FENJUE_WORKBUDDY_NPM",
    "FENJUE_MCODE_BIN",
    "FENJUE_MCODE_NODE",
    "FENJUE_MCODE_CANDIDATE",
    "MINIMAX_DATA_DIR",
    "MAVIS_DATA_DIR",
    "CODEBUDDY_CONFIG_DIR",
    "PATH",
  ]) {
    savedEnv[key] = process.env[key];
  }
  // 所有受管安装前缀与数据根都钉进临时目录，防止测试触碰用户安装。
  process.env.ZCODE_FENJUE_TOOLS_ROOT = tempRoot;
  process.env.FENJUE_WORKBUDDY_APP = join(tempRoot, "missing-app");
  process.env.FENJUE_WORKBUDDY_CLI = "";
  process.env.FENJUE_WORKBUDDY_NODE = "";
  // 一键安装的 registry 探测不进测试：settings 断言不能依赖外网。
  process.env.FENJUE_WORKBUDDY_CANDIDATE = "0";
  process.env.FENJUE_WORKBUDDY_NPM = "";
  process.env.FENJUE_MCODE_BIN = join(tempRoot, "missing-mcode");
  process.env.FENJUE_MCODE_NODE = "";
  // 一键安装的 registry 探测不进测试：settings 断言不能依赖外网。
  process.env.FENJUE_MCODE_CANDIDATE = "0";
  delete process.env.MINIMAX_DATA_DIR;
  delete process.env.MAVIS_DATA_DIR;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  store.close();
});

function makeGateway() {
  const context = {
    appRuntimePreferences: {
      askUserQuestionAutoResolutionEnabled: false,
      modelIoFullRetentionEnabled: false,
    },
    deps: { sessionStore: store },
    notify: () => {},
    requestClient: async () => {
      throw new Error("settings test does not issue reverse requests");
    },
    sessions: new Map<string, ZCodeProtocolSessionRecord>(),
    v4Interactions: { resolve: () => false },
    workspaceModelCatalogs: new Map(),
  } as unknown as ZCodeProtocolAgentServerContext;
  const gateway = createConversationV4Gateway(context);
  context.v4Gateway = gateway;
  return gateway;
}

it("settings 合并两个本机引擎状态；检测不到时为 missing 且不影响 Codex/DSH 字段", async () => {
  const gateway = makeGateway();
  const result = await gateway.manageCodex({ action: "settings" });
  expect(result.kind).toBe("settings");
  if (result.kind !== "settings") return;
  expect(result.workbuddy?.state).toBe("missing");
  expect(result.minimax?.state).toBe("missing");
  // 一键安装能力随 missing 状态带回：nodeReady 是布尔，candidate 关闭探测时留空。
  expect(typeof result.workbuddy?.nodeReady).toBe("boolean");
  expect(typeof result.minimax?.nodeReady).toBe("boolean");
  expect(result.source).toBeDefined();
  expect(result.dsh).toBeDefined();
});

it("settings 带回两个引擎的版本、路径与模型目录", async () => {
  const workbuddy = await fakeWorkbuddyApp(tempRoot, "2.147.0");
  const configDir = join(tempRoot, "workbuddy-config");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "models.json"),
    JSON.stringify([{ id: "group/v2", name: "分流", apiKey: "SECRET", maxInputTokens: 1000000 }]),
  );
  const mcode = await fakeMcode(tempRoot, "0.9.2");
  const dataDir = join(tempRoot, "minimax-data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    join(dataDir, "config.yaml"),
    "provider:\n  minimax:\n    name: MiniMax\n    models:\n      MiniMax-M3:\n        name: M3\n        limit:\n          context: 512000\n    model_order:\n      - MiniMax-M3\ndefaultModel: minimax/MiniMax-M3\n",
  );
  process.env.FENJUE_WORKBUDDY_APP = workbuddy.app;
  process.env.CODEBUDDY_CONFIG_DIR = configDir;
  process.env.FENJUE_MCODE_BIN = "";
  process.env.MINIMAX_DATA_DIR = dataDir;
  // mcode 走 PATH 发现；保留原 PATH 以便子进程仍能找到系统工具。
  process.env.PATH = `${mcode.bin}:${savedEnv.PATH ?? ""}`;

  const gateway = makeGateway();
  const result = await gateway.manageCodex({ action: "settings" });
  if (result.kind !== "settings") throw new Error(`expected settings, got ${result.kind}`);
  expect(result.workbuddy).toMatchObject({
    state: "installed",
    cliVersion: "2.147.0",
    path: workbuddy.cli,
    dataDir: configDir,
    defaultModelId: "custom-local:group/v2",
  });
  expect(result.workbuddy?.models).toEqual([
    expect.objectContaining({
      id: "custom-local:group/v2",
      name: "分流",
      maxInputTokens: 1_000_000,
    }),
  ]);
  expect(result.minimax).toMatchObject({
    state: "installed",
    cliVersion: "0.9.2",
    path: mcode.cli,
    dataDir,
    defaultModelId: "minimax/MiniMax-M3",
  });
  expect(JSON.stringify(result)).not.toContain("SECRET");
});

it("workbuddyInstall action uses the managed prefix and returns refreshed settings", async () => {
  const npm = await fakeManagedWorkbuddyNpm(tempRoot);
  process.env.FENJUE_WORKBUDDY_NPM = npm;
  const gateway = makeGateway();
  const result = await gateway.manageCodex({ action: "workbuddyInstall", version: "2.191.6" });
  expect(result.kind).toBe("settings");
  if (result.kind !== "settings") return;
  expect(result.workbuddy).toMatchObject({ state: "installed", cliVersion: "2.191.6" });
  const modulesRoot = process.platform === "win32" ? "node_modules" : join("lib", "node_modules");
  expect(result.workbuddy?.path).toContain(
    join("workbuddy-cli", modulesRoot, "@tencent-ai", "codebuddy-code", "bin", "codebuddy"),
  );
});
