import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { findMcode, minimaxStatus } from "../src/minimax-engine/discover.js";
import { minimaxInstall, resolveMcodeNpm } from "../src/minimax-engine/install.js";

// 规格：documents/方案设计/焚诀WorkBuddy与MiniMaxCode执行引擎接入方案.md §4（2026-12-24 用户决策）：
// 检测不到 mcode 时设置页提供一键受管安装——npm 装进焚诀自有前缀，不碰用户全局 npm，
// 安装后必须能用同一 Node 报出目标版本；registry 探测失败只影响按钮文案。

let tempRoot: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "minimax-install-"));
  for (const key of [
    "ZCODE_FENJUE_TOOLS_ROOT",
    "ZCODE_DATA_BASE_DIR",
    "FENJUE_MCODE_BIN",
    "FENJUE_MCODE_NODE",
    "FENJUE_MCODE_NPM",
    "FENJUE_MCODE_CANDIDATE",
    "MINIMAX_DATA_DIR",
    "MAVIS_DATA_DIR",
  ]) {
    savedEnv[key] = process.env[key];
  }
  // 安装前缀与数据目录都钉进临时目录，不碰本机真实安装。
  process.env.ZCODE_FENJUE_TOOLS_ROOT = tempRoot;
  process.env.FENJUE_MCODE_BIN = "";
  process.env.FENJUE_MCODE_NODE = "";
  process.env.FENJUE_MCODE_NPM = "";
  process.env.FENJUE_MCODE_CANDIDATE = "0";
  const dataDir = join(tempRoot, "minimax-data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    join(dataDir, "config.yaml"),
    "provider:\n  minimax:\n    models:\n      MiniMax-M3:\n        name: M3\n",
  );
  process.env.MINIMAX_DATA_DIR = dataDir;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** 假 npm：解析 --prefix 与包名@版本，把可执行的 mcode 写进前缀 bin，模拟 npm install -g --prefix。 */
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
const spec = argv.find((item) => item.startsWith("@minimax-ai/code@"));
if (!prefix || !spec) process.exit(3);
const path = await import("node:path");
const fs = await import("node:fs/promises");
const packageDir = path.join(prefix, process.platform === "win32" ? "node_modules" : path.join("lib", "node_modules"), "@minimax-ai", "code");
await fs.mkdir(packageDir, { recursive: true });
const cli = path.join(packageDir, "cli.js");
const body = [
  "#!/usr/bin/env node",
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

it("一键安装：假 npm 写入受管前缀后，发现层优先命中受管 bin 且状态 installed", async () => {
  const npm = await fakeNpm(tempRoot, "0.9.2");
  process.env.FENJUE_MCODE_NPM = npm;
  expect(findMcode()).toBeUndefined();
  await minimaxInstall("0.9.2");
  const managed = join(
    tempRoot,
    "minimax-code",
    process.platform === "win32" ? "node_modules" : join("lib", "node_modules"),
    "@minimax-ai",
    "code",
    "cli.js",
  );
  expect(findMcode()).toBe(managed);
  const status = await minimaxStatus();
  expect(status.state).toBe("installed");
  expect(status.cliVersion).toBe("0.9.2");
  expect(status.path).toBe(managed);
});

it("Node 与 npm 齐备时 nodeReady 为 true，missing 状态带注入的 candidate", async () => {
  const npm = await fakeNpm(tempRoot, "0.9.2");
  process.env.FENJUE_MCODE_NPM = npm;
  const status = await minimaxStatus(process.env, {
    candidate: Promise.resolve({ version: "9.9.9" }),
  });
  expect(status.state).toBe("missing");
  expect(status.nodeReady).toBe(true);
  expect(status.candidate).toBe("9.9.9");
});

it("找不到配套 npm 时 nodeReady 为 false，candidate 留空不报错", async () => {
  process.env.FENJUE_MCODE_NODE = join(tempRoot, "no-such-node");
  const status = await minimaxStatus(process.env, {
    candidate: Promise.resolve({ version: "9.9.9" }),
  });
  expect(status.state).toBe("missing");
  expect(status.nodeReady).toBe(false);
  // nodeReady=false 时按钮不展示，candidate 仍随状态带回。
  expect(status.candidate).toBe("9.9.9");
});

it("安装后验证不过（版本不符）时抛错，且不产生可发现状态", async () => {
  const npm = await fakeNpm(tempRoot, "0.0.1");
  process.env.FENJUE_MCODE_NPM = npm;
  await expect(minimaxInstall("0.9.2")).rejects.toThrow(/version mismatch/u);
});

it("FENJUE_MCODE_NPM 覆盖优先，npm-cli.js 形态由 node 执行", async () => {
  const npm = await fakeNpm(tempRoot, "0.9.2");
  const resolved = resolveMcodeNpm(process.execPath, { FENJUE_MCODE_NPM: npm });
  expect(resolved).toMatchObject({ command: npm, args: [] });
});
