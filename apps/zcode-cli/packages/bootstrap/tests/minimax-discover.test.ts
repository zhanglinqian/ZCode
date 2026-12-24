import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findMcode,
  minimaxModelsFromConfig,
  minimaxStatus,
  mcodeNodeSatisfies,
  parseYamlSubset,
  readMiniMaxModelsSync,
} from "../src/minimax-engine/index.js";

// 规格：documents/方案设计/焚诀WorkBuddy与MiniMaxCode执行引擎接入方案.md §3.2 / §5。
const SECRET = "sk-minimax-secret-DO-NOT-LEAK";
const configYaml = `
logLevel: info
provider:
  minimax:
    name: MiniMax
    npm: '@ai-sdk/anthropic'
    apiKey: ${SECRET}
    models:
      MiniMax-M3:
        name: M3
        attachment: true
        limit:
          context: 512000
          output: 128000
        modalities:
          input:
            - text
            - image
          output:
            - text
        thinking_config:
          mode: switchable
          default_value: 'true'
        variants:
          none-thinking:
            thinking:
              type: disabled
          thinking:
            thinking:
              type: adaptive
        contextWindowOptionHints:
          "1000000": higher_usage # 引号键与行尾注释
      MiniMax-M4:
        name: M4
        limit:
          context: 400000
        modalities:
          input: [text, image]
        # forced_on：即使配置了 variants，ACP 也只返回裸 ID。
        thinking_config:
          mode: forced_on
        variants:
          none-thinking:
            thinking:
              type: disabled
          thinking:
            thinking:
              type: adaptive
      DeepSeek-Flash:
        name: DeepSeek-Flash-1214
        limit:
          context: 400000
        thinking_config:
          mode: forced_on
      MiniMax-M3.1-Flash:
        name: M3.1-Flash
        limit:
          context: 512000
        thinking_config:
          mode: forced_on
        variants:
          none-thinking:
            thinking:
              type: disabled
          thinking:
            thinking:
              type: adaptive
    model_order:
      - MiniMax-M4
      - DeepSeek-Flash
      - MiniMax-M3.1-Flash
      - MiniMax-M3
defaultModel: minimax/MiniMax-M3
permissionMode: bypassPermissions
beta:
  ptc: true
`;

describe("MiniMax Code（mcode）发现", () => {
  it("YAML 子集解析：嵌套映射、块序列、流序列、引号键与注释", () => {
    const config = parseYamlSubset(configYaml) as {
      provider: {
        minimax: {
          models: Record<
            string,
            { variants?: Record<string, unknown>; modalities?: { input?: unknown } }
          >;
          model_order?: string[];
        };
      };
      beta: { ptc: boolean };
    };
    expect(config.provider.minimax.models["MiniMax-M3"]?.variants).toEqual({
      "none-thinking": { thinking: { type: "disabled" } },
      thinking: { thinking: { type: "adaptive" } },
    });
    expect(config.provider.minimax.models["MiniMax-M4"].modalities?.input).toEqual([
      "text",
      "image",
    ]);
    expect(config.provider.minimax.model_order).toEqual([
      "MiniMax-M4",
      "DeepSeek-Flash",
      "MiniMax-M3.1-Flash",
      "MiniMax-M3",
    ]);
    expect(config.beta.ptc).toBe(true);
  });

  it("模型目录：仅 switchable 展开 #variant（forced_on 保留裸 ID），默认模型带 thinking 变体", () => {
    const { models, defaultModelId } = minimaxModelsFromConfig(parseYamlSubset(configYaml));
    expect(models.map((model) => model.id)).toEqual([
      "minimax/MiniMax-M4",
      "minimax/DeepSeek-Flash",
      "minimax/MiniMax-M3.1-Flash",
      "minimax/MiniMax-M3#none-thinking",
      "minimax/MiniMax-M3#thinking",
    ]);
    expect(models[3]).toMatchObject({
      name: "M3 (none-thinking)",
      maxInputTokens: 512_000,
      maxOutputTokens: 128_000,
      supportsImages: true,
    });
    expect(defaultModelId).toBe("minimax/MiniMax-M3#thinking");
    expect(JSON.stringify(models)).not.toContain(SECRET);
  });

  it("读取数据目录的 config.yaml 并解析失败时回退为空目录", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "minimax-data-"));
    await writeFile(join(dataDir, "config.yaml"), configYaml);
    const parsed = readMiniMaxModelsSync(dataDir);
    expect(parsed.models).toHaveLength(5);
    expect(parsed.defaultModelId).toBe("minimax/MiniMax-M3#thinking");
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
    const empty = await mkdtemp(join(tmpdir(), "minimax-empty-"));
    expect(readMiniMaxModelsSync(empty).models).toEqual([]);
  });

  it("PATH 里的 mcode 可运行时状态为 installed；找不到时 missing；不可运行时 broken", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "minimax-data-"));
    await writeFile(join(dataDir, "config.yaml"), configYaml);
    const bin = await mkdtemp(join(tmpdir(), "minimax-bin-"));
    const cli = join(bin, "mcode");
    await writeFile(cli, '#!/usr/bin/env node\nprocess.stdout.write("0.9.2\\n");\n');
    await chmod(cli, 0o755);
    // 受管前缀（Fen Jue Tools）在真实安装过一键安装后可能存在，测试固定指向不存在的夹具目录。
    const base = {
      FENJUE_MCODE_BIN: "",
      FENJUE_MCODE_NODE: "",
      MINIMAX_DATA_DIR: dataDir,
      ZCODE_FENJUE_TOOLS_ROOT: join(dataDir, "no-managed-tools"),
    };
    const installed = await minimaxStatus({ ...process.env, ...base, PATH: bin });
    expect(installed).toMatchObject({
      state: "installed",
      version: "0.9.2",
      cliVersion: "0.9.2",
      source: "path",
      installDirectory: dirname(cli),
      path: cli,
      dataDir,
      defaultModelId: "minimax/MiniMax-M3#thinking",
    });
    expect(installed.models).toHaveLength(5);
    const missing = await minimaxStatus({
      ...process.env,
      ...base,
      PATH: await mkdtemp(join(tmpdir(), "minimax-empty-bin-")),
    });
    expect(missing).toMatchObject({
      state: "missing",
      source: "managed",
      installDirectory: join(base.ZCODE_FENJUE_TOOLS_ROOT, "minimax-code"),
    });
    const override = await minimaxStatus({ ...process.env, ...base, FENJUE_MCODE_BIN: cli, PATH: "" });
    expect(override).toMatchObject({
      state: "installed",
      source: "override",
      installDirectory: dirname(cli),
    });
    await writeFile(cli, "#!/usr/bin/env node\nprocess.exit(9);\n");
    await mkdir(join(bin, "sub"), { recursive: true });
    expect((await minimaxStatus({ ...process.env, ...base, PATH: bin })).state).toBe("broken");
    expect(findMcode({ ...process.env, ...base, FENJUE_MCODE_BIN: cli, PATH: "" })).toBe(cli);
    expect(findMcode({ ...process.env, ...base, FENJUE_MCODE_BIN: "", PATH: bin })).toBe(cli);
  });

  it("Node 版本约束与官方 engines 一致", () => {
    expect(mcodeNodeSatisfies("v22.19.0")).toBe(true);
    expect(mcodeNodeSatisfies("v22.18.9")).toBe(false);
    expect(mcodeNodeSatisfies("v24.18.0")).toBe(true);
    expect(mcodeNodeSatisfies("v26.15.1")).toBe(true);
    expect(mcodeNodeSatisfies("v27.0.0")).toBe(false);
    expect(mcodeNodeSatisfies("v23.0.0")).toBe(false);
  });
});
