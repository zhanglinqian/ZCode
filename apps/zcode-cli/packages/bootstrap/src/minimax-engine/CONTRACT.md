# cli-minimax-engine 合同

MiniMax Code（`mcode`，npm `@minimax-ai/code`）作为焚诀执行引擎的适配层。复用 `cli-codex-engine` 的标准 ACP 客户端（`acp-client.ts`）与审批桥（`approval.ts`），本模块只负责发现、模型目录与差异配置。

## 运行时来源

- 用户已按官方方式安装的 `mcode` 优先级：`FENJUE_MCODE_BIN` → **受管前缀 bin（一键安装产物）** → `PATH` → `~/.local/bin`、`/usr/local/bin`、`/opt/homebrew/bin`、当前 node 的 bin 目录。都没有时状态 `missing`，设置页显示一键安装按钮。
- **一键受管安装（2026-12-24 用户决策，协议动作 `minimaxInstall`，version 可选）**：用运行时 Node 自带 npm 执行 `npm install -g --prefix <受管前缀> @minimax-ai/code@<candidate>`，version 缺省时由安装动作查询 registry latest，装进焚诀自有目录（`ZCODE_FENJUE_TOOLS_ROOT/minimax-code`：macOS 为应用同级 `Fen Jue Tools/minimax-code`，Windows 为安装目录 `resources\tools\minimax-code`；否则数据根 `minimax-runtimes/minimax-code`），**不改用户全局 npm**；registry 跟随设置里的下载源（auto/mirror=npmmirror、official=npmjs、custom=自定 URL）；装完必须用同一 Node 对受管 bin 跑 `--version` 且包含目标版本才算成功；同刻并发安装共用同一 Promise。安装成功不等于已登录：仍需用户自行执行 `mcode login`（数据目录照旧复用 `~/.minimax`）。npm 安装版 `acp` 握手已实测（2026-12-24）：`initialize` 正常；无登录态时 `session/new` 报官方错误 `Authentication required: Run mcode login and try again.`。
- `nodeReady`：能找到满足官方 engines 的 Node **且**配套 npm 才为 true；false 时设置页不显示按钮，改显 Node 要求文案。`candidate` 来自 registry `latest`（`FENJUE_MCODE_CANDIDATE=0` 可关闭探测，测试/离线用），探测失败只留空、不报错；Node/npm 齐备时 UI 仍显示通用安装按钮，点击后再查询 latest。
- 数据目录：`MINIMAX_DATA_DIR` → `MAVIS_DATA_DIR` → `~/.minimax`。登录和 `config.yaml` 持久化由用户与官方 CLI 管理；本模块不读 `auth/`、不直接改 `config.yaml`。本机管理动作可调用 `mcode provider add/remove`，API Key 经临时子进程环境传入 `--api-key-env`，由 CLI 写入配置。
- Node：`FENJUE_MCODE_NODE` → 满足官方 engines（`>=22.19 <23 || >=24 <27`）的非 Electron 进程自身 → 用户 mise 安装；不自动下载。
- 管理状态统一报告 `state / version / source / installDirectory`：`version` 取 CLI `--version`，`source` 区分 `managed / path / override`；受管安装显示 npm prefix，外部 CLI 显示其所在目录。missing 时 `source=managed` 且目录为受管安装目标根。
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

会话续接、`contextWindow` 切换、思考强度、CUA（官方明确 ACP 不可用）、配对设备、代用户执行 `mcode login`。WorkBuddy 使用另一 npm 包及专属前缀，见 `workbuddy-engine/CONTRACT.md`；WorkBuddy GUI App 本身不由焚诀自动安装或更新。

## 本机 BYOK 管理

本机 `manageCodex` 可调用 `mcode provider add` 创建 custom provider，`--api-key-env` 只从该次子进程环境取 key；省略 `--use`，不做连接测试或更改默认模型。CLI 将 key 存入 `config.yaml`，因此设置页明确提示该文件包含明文凭据。只读发现状态可返回 `configured / missing` 与 `custom_provider` map 的裸 provider ID，不回传 key；模型 ID 使用 `custom_provider:<providerId>/<modelId>`，删除命令使用裸 `providerId`。

Windows 兼容：PATH 上的 npm 入口是 `mcode.cmd`，Node 24 不能直接 spawn/execFile，统一经 `windowsCliInvocation`（codex-engine/acp-client）用 `cmd.exe /d /s /c` 逐个引号启动并拒绝引号、换行、NUL、`%`（`cmd /s /c` 会剥掉整行首尾引号，因此整条命令再包一层外层引号）；`findMcode` 在 Windows 按文件存在判断可执行。受管安装仍直接走包内 JS 入口。运行 CLI 所需 Node 由 `resolveAcpNode` 解析：`FENJUE_MCODE_NODE` → 非 Electron 进程自身 → 用户 mise 安装（Windows 在 `%LOCALAPPDATA%\mise`，`MISE_DATA_DIR` 优先）。
