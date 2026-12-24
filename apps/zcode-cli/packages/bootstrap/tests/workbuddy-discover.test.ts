import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  readWorkbuddyModelsSync,
  resolveWorkbuddyRuntimeSync,
  workbuddyStatus,
} from "../src/workbuddy-engine/index.js";

// 规格：documents/方案设计/焚诀WorkBuddy与MiniMaxCode执行引擎接入方案.md §3.1 / §5。
// 发现层只读：apiKey 解析后必须被删掉，不能出现在状态、路径或任何返回值里。
const SECRET = "sk-workbuddy-secret-DO-NOT-LEAK";

async function fakeApp(root: string, cliBody: string) {
  const app = join(root, "WorkBuddy.app");
  const bin = join(app, "Contents", "Resources", "app.asar.unpacked", "cli", "bin");
  const cli = join(bin, "codebuddy");
  await mkdir(join(app, "Contents"), { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(app, "Contents", "Info.plist"),
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>5.6.2</string></dict></plist>',
  );
  await writeFile(cli, cliBody);
  await chmod(cli, 0o755);
  return { app, cli };
}

// 只在真正传入 --version 时输出版本：漏参数时 status 会落到 broken，而不是悄悄通过。
const goodCli =
  '#!/usr/bin/env node\nif (!process.argv.includes("--version")) process.exit(2);\nprocess.stdout.write("2.147.0\\n");\n';
const badCli = "#!/usr/bin/env node\nprocess.exit(7);\n";

async function configDirWithModels() {
  const dir = await mkdtemp(join(tmpdir(), "workbuddy-config-"));
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify([
      {
        id: "group/v2",
        name: "智能开发分流 V2",
        apiKey: SECRET,
        maxInputTokens: 1_000_000,
        maxOutputTokens: 32_000,
        supportsImages: true,
        reasoning: { defaultEffort: "high", supportedEfforts: ["low", "high"] },
      },
      { id: "no-name", apiKey: SECRET, supportsImages: false },
      { name: "missing-id" },
    ]),
  );
  return dir;
}

function env(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    FENJUE_WORKBUDDY_CLI: "",
    FENJUE_WORKBUDDY_APP: "",
    FENJUE_WORKBUDDY_NODE: "",
    FENJUE_WORKBUDDY_CANDIDATE: "0",
    ZCODE_FENJUE_TOOLS_ROOT: "/no-managed-tools",
    ...overrides,
  };
}

describe("WorkBuddy CLI 发现", () => {
  it("models.json 只读展示字段：加前缀、名称回退、凭据不外泄", async () => {
    const dir = await configDirWithModels();
    const models = readWorkbuddyModelsSync(dir);
    expect(models.map((model) => model.id)).toEqual([
      "custom-local:group/v2",
      "custom-local:no-name",
    ]);
    expect(models[0]).toMatchObject({
      name: "智能开发分流 V2",
      maxInputTokens: 1_000_000,
      maxOutputTokens: 32_000,
      supportsImages: true,
      reasoningEfforts: ["low", "high"],
    });
    expect(models[1]).toMatchObject({
      name: "no-name",
      supportsImages: false,
      reasoningEfforts: [],
    });
    expect(JSON.stringify(models)).not.toContain(SECRET);
  });

  it("检测到 App 与可运行的 CLI 时状态为 installed 并带版本", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-app-"));
    const configDir = await configDirWithModels();
    const { app, cli } = await fakeApp(root, goodCli);
    const status = await workbuddyStatus(
      env({ FENJUE_WORKBUDDY_APP: app, CODEBUDDY_CONFIG_DIR: configDir }),
    );
    expect(status.state).toBe("installed");
    expect(status.version).toBe("2.147.0");
    expect(status.cliVersion).toBe("2.147.0");
    expect(status.source).toBe("app");
    expect(status.installDirectory).toBe(app);
    expect(status.path).toBe(cli);
    expect(status.dataDir).toBe(configDir);
    expect(status.defaultModelId).toBe("custom-local:group/v2");
    expect(status.models).toHaveLength(2);
    if (process.platform === "darwin") expect(status.appVersion).toBe("5.6.2");
    const runtime = resolveWorkbuddyRuntimeSync(
      env({ FENJUE_WORKBUDDY_APP: app, CODEBUDDY_CONFIG_DIR: configDir }),
    );
    expect(runtime?.runtime.args).toEqual([cli]);
    expect(runtime?.runtime.command).toBe(process.execPath);
    expect(JSON.stringify(status)).not.toContain(SECRET);
  });

  it("显式指定的 App 不存在时不回落 Spotlight，状态为 missing", async () => {
    const status = await workbuddyStatus(
      env({
        FENJUE_WORKBUDDY_APP: "/nonexistent/WorkBuddy.app",
        CODEBUDDY_CONFIG_DIR: await configDirWithModels(),
      }),
    );
    expect(status.state).toBe("missing");
    expect(status.source).toBe("managed");
    expect(status.installDirectory).toBe(join("/no-managed-tools", "workbuddy-cli"));
    expect(status.path).toBeUndefined();
  });

  it("CLI 存在但无法运行时状态为 broken", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-broken-"));
    const { app } = await fakeApp(root, badCli);
    const status = await workbuddyStatus(
      env({ FENJUE_WORKBUDDY_APP: app, CODEBUDDY_CONFIG_DIR: await configDirWithModels() }),
    );
    expect(status.state).toBe("broken");
  });

  it("FENJUE_WORKBUDDY_CLI 显式路径优先于 App 探测", async () => {
    const root = await mkdtemp(join(tmpdir(), "workbuddy-explicit-"));
    const { app, cli } = await fakeApp(root, goodCli);
    const status = await workbuddyStatus(
      env({
        FENJUE_WORKBUDDY_CLI: cli,
        FENJUE_WORKBUDDY_APP: join(root, "Other.app"),
        CODEBUDDY_CONFIG_DIR: await configDirWithModels(),
      }),
    );
    expect(status.state).toBe("installed");
    expect(status.source).toBe("override");
    expect(status.installDirectory).toBe(dirname(cli));
    expect(status.path).toBe(cli);
    expect(status.appVersion).toBeUndefined();
    void app;
  });
});
