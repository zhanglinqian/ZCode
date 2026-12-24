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

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "local-engine-settings-"));
  store = await createSqliteSessionStore({ dbPath: join(tempRoot, "sessions.db") });
  for (const key of [
    "FENJUE_WORKBUDDY_APP",
    "FENJUE_WORKBUDDY_CLI",
    "FENJUE_WORKBUDDY_NODE",
    "FENJUE_MCODE_BIN",
    "FENJUE_MCODE_NODE",
    "MINIMAX_DATA_DIR",
    "MAVIS_DATA_DIR",
    "CODEBUDDY_CONFIG_DIR",
    "PATH",
  ]) {
    savedEnv[key] = process.env[key];
  }
  // 两个引擎都显式指向不存在的路径：既不回落 Spotlight / PATH，也不碰本机真实安装。
  process.env.FENJUE_WORKBUDDY_APP = join(tempRoot, "missing-app");
  process.env.FENJUE_WORKBUDDY_CLI = "";
  process.env.FENJUE_WORKBUDDY_NODE = "";
  process.env.FENJUE_MCODE_BIN = join(tempRoot, "missing-mcode");
  process.env.FENJUE_MCODE_NODE = "";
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
