import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  codexManagementParamsSchema,
  codexManagementResultSchema,
} from "@zcode/shared/zcode-protocol-v4";
import { readMinimaxAccountState } from "../src/minimax-engine/account.js";
import {
  minimaxCancelLogin,
  minimaxLogin,
  minimaxLoginStatus,
  minimaxLogout,
} from "../src/minimax-engine/login.js";
import { minimaxStatus } from "../src/minimax-engine/discover.js";

// 规格：documents/方案设计/焚诀第三方执行引擎管理扩展方案.md §3.2 / §4。
// 登录态只读 auth-state.json 的 status/region；mcode login 走 --no-browser 输出授权 URL。
const saved = new Map<string, string | undefined>();
const keys = [
  "FENJUE_MCODE_BIN",
  "FENJUE_MCODE_NODE",
  "MINIMAX_DATA_DIR",
  "MAVIS_DATA_DIR",
  "FENJUE_MCODE_CANDIDATE",
];

beforeEach(async () => {
  for (const key of keys) saved.set(key, process.env[key]);
  process.env.FENJUE_MCODE_NODE = process.execPath;
  process.env.FENJUE_MCODE_CANDIDATE = "0";
  delete process.env.MAVIS_DATA_DIR;
});

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function authStateFile(dataDir: string, region: string) {
  const dir = join(dataDir, "auth", "prod", region, "mcode-public");
  await mkdir(dir, { recursive: true });
  return { dir, file: join(dir, "auth-state.json") };
}

function fakeCli(root: string, mode: "success" | "pending") {
  const cli = join(root, "mcode");
  return writeFile(
    cli,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("0.9.2\\n"); process.exit(0); }
const dataDir = process.env.MINIMAX_DATA_DIR || path.join(require("node:os").homedir(), ".minimax");
function writeState(status) {
  const dir = path.join(dataDir, "auth", "prod", "cn", "mcode-public");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "auth-state.json"), JSON.stringify({ status, region: "cn" }));
}
if (args[0] === "login") {
  process.stderr.write("Open: https://account.minimax.cn/oauth-authorize?user_code=TEST-CODE\\n");
  process.stderr.write("Code: TEST-CODE\\n");
  process.stderr.write("Waiting for authorization\\n");
  if (${JSON.stringify(mode)} === "success") {
    setTimeout(() => { writeState("authenticated"); process.exit(0); }, 150);
  }
  setInterval(() => {}, 1000);
  return;
}
if (args[0] === "logout") {
  const dir = path.join(dataDir, "auth", "prod", "cn", "mcode-public");
  try { fs.rmSync(path.join(dir, "auth-state.json"), { force: true }); } catch {}
  process.exit(0);
}
process.exit(1);
`,
  ).then(() => chmod(cli, 0o755)).then(() => cli);
}

describe("MiniMax 账号状态读取", () => {
  it("无 auth-state 时为 signed-out", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "minimax-account-empty-"));
    expect(await readMinimaxAccountState(dataDir)).toEqual({ state: "signed-out" });
  });

  it("读取 status 与 region（不读 auth.json）", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "minimax-account-state-"));
    const { file } = await authStateFile(dataDir, "cn");
    await writeFile(file, JSON.stringify({ status: "authenticated", region: "cn" }));
    expect(await readMinimaxAccountState(dataDir)).toEqual({
      state: "authenticated",
      region: "cn",
    });
    await writeFile(file, JSON.stringify({ status: "authorizing", region: "global" }));
    expect(await readMinimaxAccountState(dataDir)).toEqual({
      state: "authorizing",
      region: "global",
    });
  });
});

describe("MiniMax 登录/登出流程", () => {
  it("minimaxLogin 返回授权 URL，状态轮询到 authenticated", async () => {
    const root = await mkdtemp(join(tmpdir(), "minimax-login-"));
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const cli = await fakeCli(root, "success");
    const env = { ...process.env, FENJUE_MCODE_BIN: cli, MINIMAX_DATA_DIR: dataDir };
    const started = await minimaxLogin(env);
    expect(started).toMatchObject({
      kind: "login",
      url: "https://account.minimax.cn/oauth-authorize?user_code=TEST-CODE",
    });
    if (started.kind !== "login") return;
    let result = await minimaxLoginStatus(started.loginId, env);
    for (let i = 0; i < 20 && result.kind === "waiting"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      result = await minimaxLoginStatus(started.loginId, env);
    }
    expect(result).toMatchObject({ kind: "minimaxAccount", state: "authenticated" });
  });

  it("minimaxCancelLogin 终止等待中的登录并返回 canceled", async () => {
    const root = await mkdtemp(join(tmpdir(), "minimax-login-cancel-"));
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const cli = await fakeCli(root, "pending");
    const env = { ...process.env, FENJUE_MCODE_BIN: cli, MINIMAX_DATA_DIR: dataDir };
    const started = await minimaxLogin(env);
    if (started.kind !== "login") throw new Error("expected login result");
    expect(await minimaxLoginStatus(started.loginId, env)).toEqual({ kind: "waiting" });
    expect(minimaxCancelLogin(started.loginId)).toEqual({ kind: "canceled" });
    expect(await minimaxLoginStatus(started.loginId, env)).toMatchObject({
      kind: "error",
      reason: "accountFailed",
    });
  });

  it("minimaxLogout 运行 CLI 后回到 signed-out", async () => {
    const root = await mkdtemp(join(tmpdir(), "minimax-logout-"));
    const dataDir = join(root, "data");
    const { file } = await authStateFile(dataDir, "cn");
    await writeFile(file, JSON.stringify({ status: "authenticated", region: "cn" }));
    const cli = await fakeCli(root, "success");
    const env = { ...process.env, FENJUE_MCODE_BIN: cli, MINIMAX_DATA_DIR: dataDir };
    expect(await minimaxLogout(env)).toEqual({ kind: "minimaxAccount", state: "signed-out" });
  });

  it("settings 的 minimax 状态带 account", async () => {
    const root = await mkdtemp(join(tmpdir(), "minimax-status-account-"));
    const dataDir = join(root, "data");
    const { file } = await authStateFile(dataDir, "cn");
    await writeFile(file, JSON.stringify({ status: "authenticated", region: "cn" }));
    const cli = await fakeCli(root, "success");
    const env = { ...process.env, FENJUE_MCODE_BIN: cli, MINIMAX_DATA_DIR: dataDir };
    const status = await minimaxStatus(env);
    expect(status.state).toBe("installed");
    expect(status.account).toEqual({ state: "authenticated", region: "cn" });
  });
});

describe("协议 schema", () => {
  it("解析 MiniMax 账号动作与相关结果", () => {
    for (const params of [
      { action: "minimaxLogin" },
      { action: "minimaxLoginStatus", loginId: "abc" },
      { action: "minimaxCancelLogin", loginId: "abc" },
      { action: "minimaxLogout" },
    ])
      expect(codexManagementParamsSchema.parse(params)).toEqual(params);
    expect(
      codexManagementResultSchema.parse({
        kind: "minimaxAccount",
        state: "authenticated",
        region: "cn",
      }),
    ).toMatchObject({ kind: "minimaxAccount", state: "authenticated" });
  });
});
