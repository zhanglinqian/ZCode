import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { codexManagementParamsSchema } from "@zcode/shared/zcode-protocol-v4";
import {
  workbuddyInstall,
  workbuddyInstallInfo,
  workbuddyInstallPrefix,
} from "../src/workbuddy-engine/install.js";
import { resolveWorkbuddyRuntimeSync, workbuddyStatus } from "../src/workbuddy-engine/discover.js";

// 规格：documents/方案设计/焚诀WorkBuddy与MiniMaxCode执行引擎接入方案.md §4.1 / §4.2。
// WorkBuddy 受管 npm 安装写独立前缀，发现层优先命中，安装失败不得发布未验证目录。

let tempRoot: string;
const savedEnv: Record<string, string | undefined> = {};
const envKeys = [
  "ZCODE_FENJUE_TOOLS_ROOT",
  "ZCODE_DATA_BASE_DIR",
  "FENJUE_WORKBUDDY_CLI",
  "FENJUE_WORKBUDDY_APP",
  "FENJUE_WORKBUDDY_NODE",
  "FENJUE_WORKBUDDY_NPM",
  "FENJUE_WORKBUDDY_CANDIDATE",
  "CODEBUDDY_CONFIG_DIR",
  "WORKBUDDY_CONFIG_DIR",
];

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "workbuddy-install-"));
  for (const key of envKeys) savedEnv[key] = process.env[key];
  process.env.ZCODE_FENJUE_TOOLS_ROOT = tempRoot;
  process.env.FENJUE_WORKBUDDY_CLI = "";
  process.env.FENJUE_WORKBUDDY_APP = "";
  process.env.FENJUE_WORKBUDDY_NODE = "";
  process.env.FENJUE_WORKBUDDY_NPM = "";
  process.env.FENJUE_WORKBUDDY_CANDIDATE = "0";
  const configDir = join(tempRoot, "workbuddy-config");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, "models.json"),
    JSON.stringify([{ id: "group/v2", name: "分流" }]),
  );
  process.env.CODEBUDDY_CONFIG_DIR = configDir;
  process.env.WORKBUDDY_CONFIG_DIR = "";
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function fakeNpm(root: string, printedVersion: string) {
  const bin = join(root, "fake-bin");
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
const spec = argv.find((item) => item.startsWith("@tencent-ai/codebuddy-code@"));
if (!prefix || !spec) process.exit(3);
const path = await import("node:path");
const fs = await import("node:fs/promises");
const packageDir = path.join(prefix, process.platform === "win32" ? "node_modules" : path.join("lib", "node_modules"), "@tencent-ai", "codebuddy-code", "bin");
await fs.mkdir(packageDir, { recursive: true });
const cli = path.join(packageDir, "codebuddy");
const body = [
  "#!/usr/bin/env node",
  "if (!process.argv.includes('--version')) process.exit(2);",
  "process.stdout.write(" + JSON.stringify(${JSON.stringify(printedVersion)}) + " + String.fromCharCode(10));",
  "",
].join("\\n");
await fs.writeFile(cli, body);
await fs.chmod(cli, 0o755);
`,
  );
  await chmod(npm, 0o755);
  return npm;
}

it("missing 状态返回一键安装前置能力与 registry candidate", async () => {
  process.env.FENJUE_WORKBUDDY_APP = join(tempRoot, "missing-app");
  process.env.FENJUE_WORKBUDDY_NODE = join(tempRoot, "missing-node");
  const status = await workbuddyStatus(process.env);
  const installInfo = await workbuddyInstallInfo(process.env, {
    candidate: Promise.resolve({ version: "2.191.6" }),
  });
  expect(status.state).toBe("missing");
  expect(installInfo.nodeReady).toBe(false);
  expect(installInfo.candidate).toBe("2.191.6");
});

it("一键安装到受管前缀后发现层优先命中包内 JS bin", async () => {
  const npm = await fakeNpm(tempRoot, "2.191.6");
  process.env.FENJUE_WORKBUDDY_NPM = npm;
  const prefix = workbuddyInstallPrefix();
  await workbuddyInstall("2.191.6");

  const resolved = resolveWorkbuddyRuntimeSync(process.env);
  expect(resolved?.cliPath).toBe(
    join(
      prefix,
      process.platform === "win32" ? "node_modules" : join("lib", "node_modules"),
      "@tencent-ai",
      "codebuddy-code",
      "bin",
      "codebuddy",
    ),
  );
  const status = await workbuddyStatus();
  expect(status).toMatchObject({
    state: "installed",
    cliVersion: "2.191.6",
    path: resolved?.cliPath,
  });
});

it("版本验证失败时不发布 staging 目录", async () => {
  const npm = await fakeNpm(tempRoot, "2.191.5");
  process.env.FENJUE_WORKBUDDY_NPM = npm;
  process.env.FENJUE_WORKBUDDY_APP = join(tempRoot, "missing-app");
  await expect(workbuddyInstall("2.191.6")).rejects.toThrow(/version mismatch/u);
  const resolved = resolveWorkbuddyRuntimeSync(process.env);
  expect(resolved).toBeUndefined();
});

it("WorkBuddy 与 MiniMax install action 允许 click 时再取候选版本", () => {
  expect(codexManagementParamsSchema.parse({ action: "workbuddyInstall" })).toEqual({
    action: "workbuddyInstall",
  });
  expect(codexManagementParamsSchema.parse({ action: "minimaxInstall" })).toEqual({
    action: "minimaxInstall",
  });
});
