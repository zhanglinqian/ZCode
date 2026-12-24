# cli-minimax-engine 合同

MiniMax Code（`mcode`，npm `@minimax-ai/code`）作为焚诀执行引擎的适配层。复用 `cli-codex-engine` 的标准 ACP 客户端（`acp-client.ts`）与审批桥（`approval.ts`），本模块只负责发现、模型目录与差异配置。

## 运行时来源

- 不下载、不安装。使用用户按官方方式安装的 `mcode`：`FENJUE_MCODE_BIN` → `PATH` → `~/.local/bin`、`/usr/local/bin`、`/opt/homebrew/bin`、当前 node 的 bin 目录。未安装时状态 `missing`，设置页提示官方安装方式。
- 数据目录：`MINIMAX_DATA_DIR` → `MAVIS_DATA_DIR` → `~/.minimax`。登录、Provider、`config.yaml` 全由用户与官方 CLI 管理；本模块不读 `auth/`、不改 `config.yaml`。
- Node：`FENJUE_MCODE_NODE` → 满足官方 engines（`>=22.19 <23 || >=24 <27`）的非 Electron 进程自身 → 用户 mise 安装；不自动下载。
- HOME 不隔离：共用 `~/.minimax` 是需求本身。子进程额外设 `MCODE_DISABLE_TELEMETRY=1`、`DO_NOT_TRACK=1`，不设 `MCODE_OFFLINE`。

## 模型目录

官方 CLI 没有列出模型的命令（`provider list --json` 的 `models` 为空），ACP `session/new` 会在用户会话列表留记录，所以只读 `config.yaml`：`provider.<id>.models.<modelId>` 的 `name`、`limit.context/output`、`modalities.input`；解析用本模块的 YAML 子集解析器（不新增依赖），失败回退为空目录。

**变体展开规则（2026-12-24 用真实 `~/.minimax/config.yaml` 与 mcode 0.9.2 的 ACP 实测逐条对照）**：是否展开 `#variant` 以 `thinking_config.mode` 为准——仅 `switchable` 的模型（`MiniMax-M3`，`default_value: 'true'`）展开为 `minimax/MiniMax-M3#none-thinking`、`minimax/MiniMax-M3#thinking`；`forced_on` 的模型（`MiniMax-M4`、`MiniMax-M3.1-Flash`、`DeepSeek-Flash`）即使配置里也写了 `variants`，ACP 也只返回裸 `provider/model`。早期实现按「有 variants 就展开」产出 8 个 ID，`configure()` 会在回合前因 `minimax/MiniMax-M4#thinking` 不在 ACP 的 `model` 选项里抛 `model unavailable`，已修正。`whitelist` **不用于过滤**：ACP 返回 5 个模型（含不在 `whitelist` 里的 `DeepSeek-Flash`），顺序与 `model_order` 一致。默认模型 = `defaultModel` + 默认变体（仅 switchable 时；优先 `defaultModelVariant`，否则名为 `thinking` 的变体，否则第一个）。

## 回合协议（2026-12-23 实测 mcode 0.9.2）

1. `mcode acp` → `initialize {protocolVersion:1}` → `protocolVersion:1`，`agentInfo.name=minimax-code`，`loadSession:true`。
2. `session/new {cwd, mcpServers:[]}` → `sessionId`、`modes`、`models{currentModelId, availableModels[]}`、`configOptions[]`（`permissionMode` / `model` / `contextWindow`）。
3. `session/set_config_option {sessionId, configId, value}`：`permissionMode` 固定 `default`（用户配置常为 `bypassPermissions`），`model` 切到所选 `provider/model[#variant]`；返回更新后的 `configOptions`。
4. `session/prompt` → `session/update`（`agent_message_chunk` / `tool_call` / `tool_call_update`），`session/request_permission` → `PermissionBroker` 单次允许/拒绝 → 结果 `stopReason:"end_turn"`。
5. 取消：杀子进程。plan 模式：直接拒绝。`authenticate` 请求：回复不支持并让回合以「需要登录」失败。`mcode/session/btw` 等扩展方法：不支持。

## 不做

会话续接、`contextWindow` 切换、思考强度、CUA（官方明确 ACP 不可用）、配对设备、自动安装。
