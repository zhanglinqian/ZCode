import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createCodexApiKeyManager } from "../src/codex-engine/account.js";
import {
  clearDshApiKey,
  readDshCredentialInfo,
  setDshApiKey,
} from "../src/codex-engine/dsh-credentials.js";
import { readMinimaxCredentialInfo } from "../src/minimax-engine/discover.js";
import {
  removeMinimaxProvider,
  setMinimaxProvider,
} from "../src/minimax-engine/credentials.js";
import {
  clearWorkbuddyCredential,
  readWorkbuddyCredentialInfo,
  setWorkbuddyCredential,
} from "../src/workbuddy-engine/credentials.js";

const TEST_KEY = "local-fixture-key";

function dshEnv(home: string, key = ""): NodeJS.ProcessEnv {
  return { ...process.env, DSH_HOME: home, DEEPSEEK_API_KEY: key };
}

function cleanWorkbuddyEnv(): NodeJS.ProcessEnv {
  return { CODEBUDDY_API_KEY: "", CODEBUDDY_AUTH_TOKEN: "" };
}

describe("执行引擎凭据管理", () => {
  it("DSH 只更新 credential seam 的 API Key，保留其他 refs、records 与权限", async () => {
    const home = await mkdtemp(join(tmpdir(), "dsh-credentials-"));
    const path = join(home, ".credentials.yaml");
    await writeFile(
      path,
      [
        "version: 1",
        "# retained comment",
        "refs:",
        '  OTHER_KEY: "keep-this-ref"',
        '  DEEPSEEK_API_KEY: "old-fixture-key"',
        "records:",
        "  account: retained-record",
        "",
      ].join("\n"),
    );
    const env = dshEnv(home);

    await setDshApiKey(TEST_KEY, env);

    const content = await readFile(path, "utf8");
    expect(content).toContain('DEEPSEEK_API_KEY: "local-fixture-key"');
    expect(content).toContain('OTHER_KEY: "keep-this-ref"');
    expect(content).toContain("# retained comment");
    expect(content).toContain("account: retained-record");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readDshCredentialInfo(env)).toEqual({
      credential: "configured",
      credentialClearable: true,
    });
  });

  it("DSH 清除文件值后尊重环境变量回退，且拒绝覆盖未知格式", async () => {
    const home = await mkdtemp(join(tmpdir(), "dsh-credentials-"));
    const path = join(home, ".credentials.yaml");
    const env = dshEnv(home, "environment-fixture-key");
    await writeFile(path, `version: 1\nrefs:\n  DEEPSEEK_API_KEY: "${TEST_KEY}"\nrecords:\n  account: retained\n`);

    await clearDshApiKey(env);

    expect(await readFile(path, "utf8")).toContain("records:");
    expect(await readDshCredentialInfo(env)).toEqual({
      credential: "configured",
      credentialClearable: false,
    });
    await writeFile(path, "version: 2\nrefs: {}\n");
    await expect(setDshApiKey("replacement-fixture-key", env)).rejects.toThrow(
      "Unsupported DSH credentials format",
    );
    expect(await readFile(path, "utf8")).toBe("version: 2\nrefs: {}\n");
  });

  it("WorkBuddy 只改自己的 env 项，清除时保留 apiKeyHelper 与其他设置", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "workbuddy-credentials-"));
    const path = join(configDir, "settings.json");
    await writeFile(
      path,
      JSON.stringify({ apiKeyHelper: "credential-helper", env: { KEEP: "value" }, theme: "dark" }),
    );
    const environment = cleanWorkbuddyEnv();

    expect(await setWorkbuddyCredential("apiKey", TEST_KEY, configDir, environment)).toBe(
      "configured",
    );
    let settings = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    expect(settings).toMatchObject({ theme: "dark", apiKeyHelper: "credential-helper" });
    expect(settings.env).toEqual({ KEEP: "value", CODEBUDDY_API_KEY: TEST_KEY });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readWorkbuddyCredentialInfo(configDir, environment)).toEqual({
      credential: "configured",
      credentialClearable: true,
    });

    expect(await clearWorkbuddyCredential(configDir, environment)).toBe("configured");
    settings = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    expect(settings).toMatchObject({ theme: "dark", apiKeyHelper: "credential-helper" });
    expect(settings.env).toEqual({ KEEP: "value" });
    expect(await readWorkbuddyCredentialInfo(configDir, environment)).toEqual({
      credential: "configured",
      credentialClearable: false,
    });
  });

  it("WorkBuddy 把进程环境凭据识别为 configured，但不显示可清除", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "workbuddy-credentials-"));
    const info = await readWorkbuddyCredentialInfo(configDir, {
      CODEBUDDY_API_KEY: "environment-fixture-key",
    });
    expect(info).toEqual({ credential: "configured", credentialClearable: false });
  });

  it("MiniMax 状态只返回 custom provider 裸 ID，不回传 API Key", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "minimax-credentials-"));
    await writeFile(
      join(dataDir, "config.yaml"),
      `custom_provider:\n  local-key:\n    apiKey: ${TEST_KEY}\n    models:\n      fixture-model:\n        name: Fixture\n`,
    );
    const info = readMinimaxCredentialInfo(dataDir);
    expect(info).toEqual({ credential: "configured", providers: ["local-key"] });
    expect(JSON.stringify(info)).not.toContain(TEST_KEY);
  });

  it("MiniMax 官方 CLI 收到 API Key 环境变量，provider ID 用配置 map 裸键删除", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "minimax-credentials-"));
    const binDir = await mkdtemp(join(tmpdir(), "minimax-cli-"));
    const capturePath = join(dataDir, "cli-capture.json");
    const cliPath = join(binDir, "mcode");
    await writeFile(
      cliPath,
      [
        "#!/usr/bin/env node",
        'const { writeFileSync } = require("node:fs");',
        'const { join } = require("node:path");',
        "writeFileSync(join(process.env.MINIMAX_DATA_DIR, 'cli-capture.json'), JSON.stringify({ args: process.argv.slice(2), keyPresent: process.env.FENJUE_MINIMAX_PROVIDER_KEY === 'local-fixture-key' }));",
        "",
      ].join("\n"),
    );
    await chmod(cliPath, 0o700);
    const env = {
      ...process.env,
      FENJUE_MCODE_BIN: cliPath,
      FENJUE_MCODE_NODE: process.execPath,
      MINIMAX_DATA_DIR: dataDir,
    };

    await setMinimaxProvider(
      {
        name: "Local fixture",
        baseUrl: "https://api.example.test/v1",
        apiFormat: "openai-completions",
        model: "fixture-model",
        apiKey: TEST_KEY,
      },
      env,
    );
    const add = JSON.parse(await readFile(capturePath, "utf8")) as {
      args: string[];
      keyPresent: boolean;
    };
    expect(add.args).toContain("add");
    expect(add.args).toContain("FENJUE_MINIMAX_PROVIDER_KEY");
    expect(add.args).not.toContain(TEST_KEY);
    expect(add.args).not.toContain("--use");
    expect(add.keyPresent).toBe(true);

    await removeMinimaxProvider("local-key", env);
    const remove = JSON.parse(await readFile(capturePath, "utf8")) as {
      args: string[];
    };
    expect(remove.args).toEqual(["provider", "remove", "local-key", "--yes"]);
  });

  it("Codex API Key 登录拒绝覆盖其他账号，只在官方账号回读确认后报告成功", async () => {
    const readChatGpt = vi.fn(async () => ({ kind: "account" as const, auth: "chatgpt" as const, plan: "plus" }));
    const blockedLogin = vi.fn(async () => true);
    const blocked = createCodexApiKeyManager({ readAccount: readChatGpt, login: blockedLogin });
    expect(await blocked(TEST_KEY)).toMatchObject({ kind: "error", reason: "accountFailed" });
    expect(blockedLogin).not.toHaveBeenCalled();

    const snapshots = [
      { kind: "account" as const, auth: "none" as const },
      { kind: "account" as const, auth: "apiKey" as const },
    ];
    const readAccount = vi.fn(async () => snapshots.shift());
    const login = vi.fn(async () => true);
    const manager = createCodexApiKeyManager({ readAccount, login });
    expect(await manager(TEST_KEY)).toEqual({
      kind: "credential",
      engine: "codex",
      state: "configured",
    });
    expect(login).toHaveBeenCalledWith(TEST_KEY);

    const unsuccessful = createCodexApiKeyManager({
      readAccount: async () => ({ kind: "account" as const, auth: "none" as const }),
      login: async () => false,
    });
    expect(await unsuccessful("replacement-fixture-key")).toMatchObject({
      kind: "error",
      reason: "accountFailed",
    });
  });
});
