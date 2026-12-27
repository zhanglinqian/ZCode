import { expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishSelection, readSelection, runtimeStore } from "../src/codex-engine/runtime-selection.js";

// dsh-cua-server 的门条件里有编译期 ZCODE_PRODUCT_FLAVOR（非测试环境经
// ZCODE_FENJUE_IDENTITY 环境变量回落），必须先 stub 再动态导入模块。
async function importResolver() {
  vi.resetModules();
  return await import("../src/codex-engine/dsh-cua-server.js");
}

// 伪造一个 --version 输出兼容版本的 node 可执行文件，避免测试依赖真实受管 Node。
async function fakeNode(parent: string) {
  const path = join(parent, "fake-node.sh");
  await writeFile(path, "#!/bin/sh\necho v26.15.1\n", { mode: 0o755 });
  return path;
}

// 在受管 dsh 根内布置一份通过 inspect 校验的 selection（activation + 官方包清单 + 入口）。
async function stageDshSelection(root: string) {
  const id = "dsh-Abc123";
  const dir = join(root, id);
  await mkdir(join(dir, "node_modules/@deepseek-ai/dsh/lib"), { recursive: true });
  await writeFile(
    join(dir, "activation.json"),
    JSON.stringify({ version: "0.3.0-rc.4", nodeVersion: "v26.15.1" }),
  );
  await writeFile(
    join(dir, "node_modules/@deepseek-ai/dsh/package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.3.0-rc.4" }),
  );
  await writeFile(join(dir, "node_modules/@deepseek-ai/dsh/lib/bin.js"), "");
  await publishSelection(root, await readSelection(root, "dsh"), id, undefined, "dsh");
  return id;
}

const darwinOnly = process.platform === "darwin" ? it : it.skip;

it("非焚诀身份不注入 DSH cua-mcp", async () => {
  const { resolveDshCuaMcpServers } = await importResolver();
  expect(await resolveDshCuaMcpServers()).toEqual({});
});

it("Windows 使用受限系统 PATH 并生成会话隔离的官方 MCP 配置", async () => {
  const { createDshCuaMcpServerConfig, isDshCuaMcpPlatform } = await importResolver();
  const home = await mkdtemp(join(tmpdir(), "dsh-cua-env-"));
  vi.stubEnv("DSH_HOME", join(home, ".dsh"));
  try {
    expect(isDshCuaMcpPlatform("win32")).toBe(true);
    expect(isDshCuaMcpPlatform("linux")).toBe(false);
    expect(
      createDshCuaMcpServerConfig("C:\\node.exe", "C:\\dsh\\bin.js", "win32"),
    ).toMatchObject({
      type: "stdio",
      command: "C:\\node.exe",
      args: ["C:\\dsh\\bin.js", "--profile", "cua-mcp"],
      isolation: "session",
      env: {
        DSH_CUA_CONSENT: "elicit",
        DSH_HOME: join(home, ".dsh"),
        PATH: "C:\\Windows\\System32",
        SystemRoot: "C:\\Windows",
      },
    });
    expect(
      createDshCuaMcpServerConfig("/node", "/dsh/bin.js", "darwin").env?.PATH,
    ).toBe("/usr/bin:/bin");
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

darwinOnly("焚诀身份下受管 DSH 就绪才注入 fenjue_dsh_cua，且不被退役过滤丢弃", async () => {
  const base = await mkdtemp(join(tmpdir(), "dsh-cua-server-"));
  vi.stubEnv("ZCODE_FENJUE_IDENTITY", "1");
  // 隔离数据根与工具根：runtimeStore 不得读到本机真实受管目录。
  vi.stubEnv("ZCODE_DATA_BASE_DIR", base);
  vi.stubEnv("ZCODE_FENJUE_TOOLS_ROOT", "");
  vi.stubEnv("ZCODE_CODEX_LICENSE_PATH", join(base, "license"));
  vi.stubEnv("DSH_HOME", join(base, ".dsh"));
  // 受管根必须经 runtimeStore 解析（数据根下还有 .zcode 一层），不能手拼路径。
  const root = runtimeStore(process.env, "darwin", process.arch, "dsh");
  const { resolveDshCuaMcpServers } = await importResolver();
  try {
    // 未安装受管 DSH → 不注入（提示由设置页负责）。
    expect(await resolveDshCuaMcpServers()).toEqual({});

    await stageDshSelection(root);
    vi.stubEnv("FENJUE_DSH_NODE", await fakeNode(base));
    vi.resetModules();
    const { resolveDshCuaMcpServers: withDsh } = await import("../src/codex-engine/dsh-cua-server.js");
    const servers = await withDsh();
    expect(Object.keys(servers)).toEqual(["fenjue_dsh_cua"]);
    const config = servers["fenjue_dsh_cua"]!;
    expect(config.type).toBe("stdio");
    // cua 程序状态按连接持久，必须会话隔离，防连接池跨会话共享 Agent。
    expect(config.isolation).toBe("session");
    expect(config.args?.slice(-2)).toEqual(["--profile", "cua-mcp"]);
    expect(config.env?.DSH_CUA_CONSENT).toBe("elicit");
    expect(config.env?.DSH_HOME).toBe(join(base, ".dsh"));
    // cua-mcp 无模型适配器，不携带任何凭据。
    expect(config.env && "DEEPSEEK_API_KEY" in config.env).toBe(false);

    // 命名与命令形态必须避开 isRetiredCuaMcpServer 的退役特征。
    const { omitMcpServers } = await import("../src/mcp-config.js");
    expect(omitMcpServers({ ...servers }, new Set())).toHaveProperty("fenjue_dsh_cua");
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
    await rm(base, { recursive: true, force: true });
  }
});
