# 焚诀 WorkBuddy 与 MiniMax Code 执行引擎接入方案

> 2026-12-24 · 已实施、已真实 npm 验证安装、已合入 main `234726a6` 并随 mac 预览版 `4.2.7-a.22` 发布、真机未验 · 施工分支 `feat/20261223-workbuddy-minimax-engines`（基于 `3711750e`，worktree `ZCode-engines`）。§4 决策按默认值实施；§3.3 已回填 2026-12-23 的握手实测；实施记录见 §9。是[统一执行引擎管理施工方案](./焚诀统一执行引擎管理施工方案.md)的扩展立项（登记于其 §8.29），不改 P1–P9 的状态。调研依据：个人知识库《2026-12-23-技术调研-WorkBuddy与Trae外部调用能力.md》（不入仓）+ MiniMax Code 官方文档 `https://code.minimax.cn/docs/cli/`。§4 其余决策按推荐默认值记录。**2026-12-24 用户明确要求所有第三方执行引擎都支持一键安装：Codex / DSH 沿用既有受管入口；WorkBuddy / MiniMax 使用专属 npm 受管前缀，见 §4.1 / §4.2。**

## 1. 背景与结论

焚诀执行引擎目前是封闭三值 `zcode | codex | dsh`。目标是新增两个外部引擎，与 Codex CLI、DeepSeek Harness 并列，可在聊天工具条「执行引擎」下拉与设置页内切换：

| 引擎 | 形态 | ACP 入口 | 结论 |
| --- | --- | --- | --- |
| **WorkBuddy CLI**（腾讯，内置 CodeBuddy Code） | WorkBuddy.app 内置 `codebuddy` 2.147.0 | `codebuddy --acp`（stdio NDJSON） | 与 DSH 同一套手写 JSON-RPC 线协议，照 `dsh-acp.ts` 接入 |
| **MiniMax Code**（`mcode`） | 独立 CLI（npm `@minimax-ai/code` 0.9.2） | `mcode acp`（stdio） | 同为标准 ACP；官方另有 `mcode exec` 结构化流式无头模式可作备选 |

共同点：两者都声明支持标准 ACP（`initialize` → `session/new` → `session/prompt`，通知 `session/update`，请求 `session/request_permission`），都可复用焚诀现有 PermissionBroker 与 `ModelEvent` 投影；都**不下载引擎**、不触碰账号凭据、仅本机使用。

差异：MiniMax Code 的官方 ACP 文档明确列出「模型和 Plan 等控制项」「`contextWindow` 控制项与用量展示」「问题选择」「取消运行」，并给出逐个 Profile 的数据目录（`--profile`）；WorkBuddy 侧只剩标准四方法。两者的握手细节与权限 `optionId` 均未实测，列入 §6.0 第一步。

## 2. 现状与接入面（已勘察）

执行引擎不是插件式注册表，`codex | dsh` 的分支散落在各层。新增 `workbuddy` 与 `minimax` 需同步触碰：

| 层 | 位置 | 现状 |
| --- | --- | --- |
| 共享协议 | `packages/shared/src/model-selection.ts:15-26` | `executionEngineSelectionSchema` 判别联合，`.strict()`，新 kind 不写入即被拒 |
| 共享协议 | `packages/shared/src/zcode-protocol-v4/workspace-config.ts:115-162` | `v4/codex/management` 的 action 与 `settings.dsh` 是引擎专属硬编码 |
| core | `apps/zcode-cli/packages/core/src/runtime/types.ts:376-378` | `executionEngineModelFactory` 只接受 `codex \| dsh` |
| core | `apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts:203-230` | 切换守卫错误码 `engine.codexUnavailable`，恢复文案写死 Codex |
| bootstrap | `apps/zcode-cli/packages/bootstrap/src/app/create-app.ts:1050-1054` | `selection.kind === "dsh" ? DSH : Codex` 二分法，新 kind 会落入 Codex |
| bootstrap | `codex-engine/index.ts:21-97` | 审批桥 `approval()` 未导出，requestId 前缀、toolName、ruleId 写死 dsh/codex |
| bootstrap | `codex-engine/dsh-acp.ts` | ACP 样板：每回合一个子进程，历史拼接为文本随 prompt 发送，取消靠杀进程 |
| bootstrap | `codex-engine/runtime-management.ts:146-155` | `settings` 聚合返回 Codex 选择与 `dsh` 状态 |
| UI | `packages/ui/src/v4/SessionPane.tsx:515-578、5484-5547、6990-7069` | 下拉选项、selection 构造、模型控件均为三值硬编码 |
| UI | `packages/ui/src/settings/codex-cli/CodexCliSettingsSection.tsx:190-199` | 设置页引擎导航数组硬编码 |
| UI | `packages/ui/src/hooks/useCodexManagement.ts:15-23` | 管理 action 联合 |
| 门禁 | `architecture-policy.yaml`（受管模块 `cli-codex-engine`）、`packages/shared/src/test-ids.ts` | 新模块与新 testid 需登记 |

两个新引擎共用同一套接入骨架（§6.2–6.5）；只要骨架抽象得当，第二个引擎几乎只剩「发现 + 子进程 + 目录适配」差异。

## 3. 本机事实与未核实项

### 3.1 WorkBuddy（已核实）

| 项 | 事实 |
| --- | --- |
| 应用 | `/Volumes/data/Applications/WorkBuddy.app`，`CFBundleIdentifier = com.tencent.workbuddy.mac`，版本 5.6.2 |
| 内置 CLI | `Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`（node shebang 脚本，11 KB）；同目录另有 `cbc-prewarm`、`codebuddy-lowmem`；**没有** `codebuddy-acp-server` |
| 环境变量 | App 启动 CLI 时注入 `CODEBUDDY_CONFIG_DIR=~/.workbuddy`、`WORKBUDDY_CONFIG_DIR=~/.workbuddy`、`CODEBUDDY_FORCE_HEADLESS_BUNDLE=1`，以及网关密钥（外部拿不到）。不补时 CLI 自建 `~/.codebuddy`，看不到自定义模型；不带环境变量跑 `mcp list` 报缺 `../dist/codebuddy` |
| 精简包 | `dist/` 只有 `codebuddy-headless.js` 与 `codebuddy-lite-wb.mjs`，无完整 TUI |
| 模型配置 | `~/.workbuddy/models.json` 顶层数组 19 项，字段 `id`、`name`、`vendor`、`url`、`apiKey`（**存在，不读取**）、`supportsToolCall`、`supportsImages`、`maxInputTokens`、`maxOutputTokens`、`supportsReasoning`、`onlyReasoning`、`reasoning{defaultEffort, supportedEfforts[], canDisableThinking}`；CLI 读取时加 `custom-local:` 前缀 |
| 模型 ID | `custom-local:group/v2`、`auto/glm-5.3-flash`、`auto/glm-5.4`、`auto/minimax-m4`、`auto/minimax-m3.1-flash`、`opencode-go/deepseek-v4.1-flash`、`zcode/GLM-5.4`、`zcode/GLM-5.3-Flash`、`minimax-code/MiniMax-M4`、`minimax-code/MiniMax-M3.1-Flash`、`minimax-code/DeepSeek-Flash`、`minimax-code/MiniMax-M3`、`newapi/coding-model`、`newapi/decision-model`、`newapi/expert-model`、`newapi/light-model`、`newapi/manage-model`、`newapi/qwen35b`、`newapi/glm-5.4`（均带 `custom-local:` 前缀） |
| npm | `@tencent-ai/codebuddy-code` 最新 2.191.6，bin 含 `codebuddy-acp-server`（受管安装备选） |
| 官方 cli-reference | `--acp`、`--acp-transport stdio\|streamable-http`、`--permission-mode default\|acceptEdits\|auto\|dontAsk\|plan\|bypassPermissions`、`-p/--print`、`--output-format text\|json\|stream-json`、`--input-format`、`--max-turns`、`--model`、`--resume`、`--continue`、`--tools`、`--allowedTools/--disallowedTools`、`--sandbox`；`--effort` 未列为顶层参数 |

### 3.2 MiniMax Code（官方文档 + 本机已核实）

**官方文档事实**（`https://code.minimax.cn/docs/cli/`，quick-start / features / configuration / integrations / automation / reference / security）：

| 项 | 事实 |
| --- | --- |
| 入口 | `mcode [prompt]`（TUI）、`mcode exec [prompt]`（无头）、`mcode acp`（ACP）、`mcode init .`；`--version`、`--help` |
| 安装 | 一键脚本 `curl -fsSL https://filecdn.minimax.chat/public/install.sh \| bash`（Windows `install.ps1`）；npm `npm install -g @minimax-ai/code`；要求 Node `22.19.0+`（22.x）或 24/25/26，Alpine/musl 不支持 |
| npm | `@minimax-ai/code` 最新 **0.9.2**，`bin`: `mcode → cli.js`、`mcode-tools → mcode-tools.js`，`engines`: `node >=22.19 <23 \|\| >=24 <27` |
| 登录/认证 | `mcode login`（大陆）/ `mcode login --region global`（Global），浏览器完成；`mcode logout`；`mcode acp login --region <region>`；自定义 Provider：`MCODE_PROVIDER_API_KEY` + `mcode provider set-minimax-key`，或 `mcode provider add --name --base-url --api-format --model --use`（api-format：`anthropic-messages`、`openai-completions`、`openai-responses`、`google-generative-ai`）；`mcode provider list --json`、`provider test <id> --model <id> [--json]` |
| 数据目录 | 默认 `~/.minimax`，`MINIMAX_DATA_DIR` 可切（兼容回退 `MAVIS_DATA_DIR`）；配置文件 `<data-dir>/config.yaml`（YAML）：`defaultModel: "provider-id/model-id"`、`defaultModelVariant`、`permissionMode`、`minimaxModelSource`（`token_plan`/`minimax_api_key`）、`offline`、`subagent.maxConcurrentPerSession`；区域环境变量 `MAVIS_REGION`；`MCODE_DISABLE_TELEMETRY=1`、`DO_NOT_TRACK=1`、`MCODE_OFFLINE=1`；代理 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`（含小写） |
| 权限模式 | TUI：Ask / Auto / Full access / Off（`/permission`、`Alt+M`）；无头 `mcode exec --permission smart\|full\|off`（`smart` 对应 Auto，不支持 `ask`）；`config.yaml` 的 `permissionMode` 取 `default/auto/bypassPermissions/off`；Plan Mode 与权限模式相互独立 |
| ACP 入口 | `mcode acp [--profile <name>] [--config <path>]`；`--profile` > `MINIMAX_PROFILE` > 数据目录环境变量；`--config` 只给当前 ACP 进程，不改 profile 数据目录；stdout **只允许协议消息**，日志/诊断走 stderr |
| ACP 能力声明 | Agent 回复、推理与工具状态；文件位置与 Diff；权限确认和问题选择；取消运行；模型和 Plan 等控制项；`contextWindow` 控制项与用量展示；`/btw` 旁路问答（方法 `mcode/session/btw`，隐藏侧会话，不写主对话历史）；**未给出** `initialize`/`session/new`/`session/prompt`/`loadSession` 字段、`protocolVersion`、`session/update` 事件枚举、`optionId` 取值 |
| 编辑器配置示例 | `{"agent_servers":{"minimax-code":{"type":"custom","command":"mcode","args":["acp"],"env":{}}}}` |
| 无头 `mcode exec` | 参数：`--input -`、`--input-format text\|json`、`--cwd`、`--file`（可重复，最多 10 个、合计 ≤100 MB）、`--model provider/model[#variant]`、`--effort <level>`（0.4.9+，需模型支持）、`--prompt-mode tui\|coding\|work`（0.4.7+，默认 `tui`）、`--session <id>`、`--continue`、`--config`、`--permission smart\|full\|off`、`--timeout`（`ms/s/m/h`）、`--max-steps`、`--output-format text\|json\|stream-json`、`--output-schema`、`-o/--output-last-message`；`--session` 与 `--continue` 互斥 |
| 无头输出 | `json`：一条 `ExecResult`（`schemaVersion`、`type: exec.result`、`runId`、`sessionId`、`turnId`、`status: succeeded\|failed\|timeout\|cancelled\|limit_exceeded`、`output`、可选 `model`/`usage`/`durationMs`/`error`）；`stream-json`：按行事件（`exec.started`/`session.started`/`turn.started`/`item.started\|updated\|completed` 等，每条带 `schemaVersion`/`sequence`/`timestampMs`/`runId`/`sessionId`/`turnId`）；诊断写 stderr |
| 电脑控制 | 仅交互式 TUI 且用户显式选官方插件；Headless、ACP、定时任务、子任务**都不可用** |

**本机状态**（只读核对）：

| 项 | 事实 |
| --- | --- |
| 应用 | `/Volumes/data/Applications/MiniMax Code.app`，`CFBundleIdentifier = com.minimax.agent.cn`，版本 3.1.24（`.electron-installed` 旧标记 3.0.47） |
| CLI | `mcode` **不在 PATH**，未全局安装（mise Node 24.18.0 的全局 bin 无、常见路径无）；App `Contents/Resources` 下只找到 `mcode-tools`、`model-access-host` 与 `app.asar.unpacked/node_modules/@minimax/mcode-sandbox-runtime`，**未找到 `mcode` 主可执行文件** |
| 数据目录 | `~/.minimax/` 已存在（`config.yaml`、`auth/`、`sessions/`、`skills/`、`plugins/`、`shims/` 等）；`bin/minimax` 是指向 `/Applications/MiniMax Code.app/.../daemon/cli.js` 的符号链接，该路径在本机不存在（App 在外接卷） |
| config.yaml | 顶层 `provider`（含 `minimax` 与 `models: MiniMax-M3`：context 512000、output 128000、reasoning、attachment、variants `none-thinking`/`thinking`）、`defaultModel: minimax/MiniMax-M3`、`permissionMode: bypassPermissions`、`beta`、`dataContribution`；`auth/` 存登录态（**不读取**） |
| Node | 本机 mise Node 24.18.0 满足 `>=24 <27`；无 mcode 需要用户先按官方方式安装 |

### 3.3 握手实测（2026-12-23，只发 initialize / session/new / set_config_option，未发 prompt）

两者都能在包内 / 临时安装的 CLI 上完成标准 ACP 握手，且都支持 `session/set_config_option {sessionId, configId, value}`（§6.0 的决策点通过，不需要 npm 完整版）：

| 项 | WorkBuddy `codebuddy 2.147.0 --acp` | MiniMax `mcode 0.9.2 acp` |
| --- | --- | --- |
| `initialize` | `protocolVersion: 1`，`loadSession: true`，`authMethods`: iOA / external（Google/Github）/ internal（WeChat）/ selfhosted | `protocolVersion: 1`，`agentInfo: minimax-code 0.9.2`，`loadSession: true`，`_meta` 带 `mcode/session/*` 扩展方法 |
| `session/new` | `sessionId`、`models.availableModels[28]`（含 `_meta.maxInputTokens/supportsImages`）、`modes`、`configOptions`、`multitaskOn` | `sessionId`、`modes{currentModeId, availableModes}`、`models{currentModelId, availableModels[5]}`（`_meta["minimax-code/model"]` 带 contextLimit、effortOptions）、`configOptions` |
| `configOptions` | `mode`（default/acceptEdits/plan/auto/dontAsk/bypassPermissions/fullAccess/delegate，默认 `default`）、`model`（不带 `--model` 时默认 `auto`）、`thought_level`（low/high/max/enabled）、`sandbox`、`multitask` | `permissionMode`（default/auto/bypassPermissions，**当前值继承用户 config.yaml 的 bypassPermissions**）、`model`（值形如 `minimax/MiniMax-M3#thinking`）、`contextWindow`（512000/1000000） |
| 切模型 | `set_config_option {configId:"model", value}` → 返回 `configOptions`；`--model` 启动参数也生效 | 同左，已验证切到 `minimax/MiniMax-M4` |
| 切权限 | `set_config_option {configId:"mode", value:"default"}` 生效 | `set_config_option {configId:"permissionMode", value:"default"}` 生效（`_meta scope: process`） |
| 其他 | 首次 `session/update` 为 `config_option_update` | `session/set_mode` 只认工作模式（default/plan），不能用它切权限 |

桌面态（Electron）会选用的 mise Node 26.15.1 也用同一探针完成了 codebuddy 的 `initialize` / `session/new`（CLI 态用 Node 24.18.0）。

仍未核实（需要发 prompt）：`session/request_permission` 的实际 `options[].kind`（实现按 ACP 标准 `allow_once / allow_always / reject_once / reject_always` 选，兜底按 id 前缀）、`session/update` 的真实事件字段、`authenticate` 的触发条件、`stopReason` 取值；两者的真实模型请求、登录态与额度均未发起。MiniMax 的 `--effort` 档位与 `contextWindow` 切换未接。

## 4. 待确认决策（默认值）

### 4.1 两个引擎共用

| 决策 | 默认（推荐） | 备选 | 影响 |
| --- | --- | --- | --- |
| 首期边界 | 文本 + 工具调用 + 审批（一次允许/拒绝） | 思考强度、Plan 模式、配对设备、CUA、额度 | 思考强度取决于 ACP 是否暴露 effort 选项；Pairing/CUA/额度各自独立立项 |
| 会话续接 | 不做：每回合一个 ACP 子进程，历史拼接文本随 prompt 发送（同 `dsh-acp.ts`），SessionStore 仍是唯一历史事实源 | 用 ACP `session/load` 或 `mcode --session` 续接 | 续接需验证官方会话目录归属与隔离，首期不做 |
| 安装入口 | **所有第三方引擎都可从缺失态一键安装**：Codex / DSH 沿用既有受管安装；Codex missing settings 自动读取 candidate；MiniMax / WorkBuddy 使用 registry 包装进引擎专属前缀。UI 只发安装命令，CLI management 是唯一安装状态所有者；同版本 package+prefix 并发合并，不同版本串行 | 手动按各官方文档安装 | 原生 ZCode CLI 不属于第三方引擎，不增加安装入口 |

### 4.2 各引擎差异

| 引擎 | 决策 | 默认（推荐） | 备选 |
| --- | --- | --- | --- |
| WorkBuddy | 运行时来源 | **2026-12-24 用户决策（替代原默认）**：检测不到 WorkBuddy.app / 显式 CLI 时设置页提供一键受管安装；npm 包 `@tencent-ai/codebuddy-code`（registry candidate，当前 latest 2.191.6）安装到焚诀专属前缀（macOS `Fen Jue Tools/workbuddy-cli`，Windows `resources\tools\workbuddy-cli`）或数据根 `workbuddy-runtimes/workbuddy-cli`，不碰用户全局 npm；安装后验证 `codebuddy --version`。官方 npm 包当前 tarball 约 300 MB，按钮旁提示下载量级 | 手动安装 WorkBuddy.app（仍优先使用 App 内置 CLI） |
| WorkBuddy | 模型范围 | 仅 `~/.workbuddy/models.json` 的 `custom-local:*` | 另接 WorkBuddy 账号官方模型（依赖 App 注入的网关凭据，外部拿不到） |
| WorkBuddy | 路径探测 | 自动探测 + `FENJUE_WORKBUDDY_CLI` 覆盖 | 设置页手动指定 .app（新增 UI） |
| MiniMax | 运行时来源 | 检测不到 `mcode` 时设置页提供一键受管安装：用运行时 Node 自带 npm 把 `@minimax-ai/code` 装进焚诀自有前缀（macOS `Fen Jue Tools/minimax-code`，Windows `resources\tools\minimax-code`，否则数据根 `minimax-runtimes/minimax-code`），不碰用户全局 npm；registry 跟随下载源设置；发现层优先命中受管 bin。仍不读 `auth/`、不改 `config.yaml`；安装后登录仍需用户执行 `mcode login` | 手动执行官方安装命令（安装按钮不可用时的兜底文案） |
| MiniMax | 配置与登录 | 复用 `~/.minimax`（或 `MINIMAX_DATA_DIR`）：登录、Provider、`config.yaml` 全由用户预先完成；焚诀不触发 `mcode login`、不读 `auth/`、不改 `config.yaml` | 专用 profile（`mcode acp --profile fenjue`） |
| MiniMax | 模型目录 | 读 `<data-dir>/config.yaml` 的 `provider.*.models`（只取 id/名/limit/能力，不取凭据）作为下拉；解析失败回退 `defaultModel` 单模型 | 只支持 `defaultModel` 单模型；或解析 `mcode provider list --json` |
| MiniMax | 协议入口 | `mcode acp`（标准 ACP，走统一骨架） | `mcode exec --output-format stream-json`（无头事件流，但无工具审批能力，需受限执行） |

## 5. 授权与边界

- **仅本机**。`managePairedCodex` 白名单（`packages/services/src/collection.ts:62-84`）不加任何 `workbuddy` / `minimax` 动作，对应施工方案 §6「新引擎逐项授权，默认拒绝」。
- **不支持 plan 模式**：首期与 DSH 一致直接拒绝（MiniMax ACP 声明有 Plan 控制项，列入后续评估）。
- **不触碰账号凭据**：不读取、不复制、不输出 WorkBuddy 的登录态与网关密钥、MiniMax 的 `~/.minimax/auth/` 与 Provider Key；`models.json` 只读 `id`、`name`、`reasoning`、`maxInputTokens`、`maxOutputTokens`、`supportsImages`；`config.yaml` 只读 provider/models/defaultModel，不读 `apiKey` 字段；凭据不进协议、日志、快照与测试输出。
- **数据目录**：WorkBuddy 共用 `~/.workbuddy`（App 启动 CLI 的三个环境变量）；MiniMax 共用 `~/.minimax`（尊重 `MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR`，`MAVIS_REGION`）。两者 HOME 均**不隔离**（共用用户配置是需求本身，与 DSH 的隔离 HOME 不同）。子进程环境额外只透传：`SystemRoot`、`PATH`、`HOME`/`USERPROFILE`、`MINIMAX_DATA_DIR`、`MAVIS_DATA_DIR`、`MAVIS_REGION`、`MCODE_PROVIDER_API_KEY`、`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`（含小写）、`CODEBUDDY_CONFIG_DIR`/`WORKBUDDY_CONFIG_DIR`（如已设）；显式设置 `CODEBUDDY_FORCE_HEADLESS_BUNDLE=1`、`CODEBUDDY_DISABLE_CRON=1`、`CODEBUDDY_DISABLE_AUTO_MEMORY=1`、`CODEBUDDY_DISABLE_SYSTEM_REMINDER_MD=1`（WorkBuddy），`MCODE_DISABLE_TELEMETRY=1`、`DO_NOT_TRACK=1`（MiniMax；不设 `MCODE_OFFLINE=1`，那会关闭联网）。变量是否被各自 CLI 采纳待 §6.0 实测。
- **不接入**：WorkBuddy 自动记忆/定时任务/后台会话（`--bg`）/HTTP 服务（`--serve`）/电脑操控；MiniMax 的 `--serve` 类入口、Plugin/MCP 管理、`/btw` 旁路问答、电脑控制（官方明确 Headless/ACP 不可用）。两者的 ACP 子进程 stderr 只写诊断日志（debug 级），不落敏感内容。

## 6. 实施步骤

### 6.0 实测握手（第一步，只跑不触发模型的命令）

1. WorkBuddy：三个环境变量下执行 `codebuddy --version`、`--help`；启动 `codebuddy --acp` 只发 `initialize` 与 `session/new`（**不发 prompt**），记录 `protocolVersion`、`configOptions`、是否返回 `authenticate`。**决策点**：若包内精简 CLI 的 `--acp` 像 `mcp list` 一样报缺 `../dist/codebuddy`，停止并报告，改走 §4 的 npm 完整版备选（需用户确认）。
2. MiniMax：确认用户已按官方方式安装 `mcode`（本机当前无；**安装前先问用户**）；`mcode --version`、`mcode --help`、`mcode acp --help`（若存在）；启动 `mcode acp` 只发 `initialize` 与 `session/new`（**不发 prompt**），记录同上，并特别记录 `configOptions` 的 model / Plan / `contextWindow` 形状、权限请求 `optionId`、是否返回 `authenticate`。
3. 运行 CLI 的 node：沿用 DSH 的解析（CLI 态 `process.execPath`、桌面态 mise Node、`FENJUE_WORKBUDDY_NODE` / `FENJUE_MCODE_NODE` 覆盖，见 `dsh-manager.ts:107-131`）；MiniMax 要求 Node `22.19+`（22.x）或 24/25/26，本机 mise 24.18.0 满足；版本不兼容时再试 `ELECTRON_RUN_AS_NODE=1 process.execPath`。
4. 实测结果回填 §3.3，再进入施工。

### 6.1 规格先行

- 本方案 §4 经用户确认后把状态改为「已评审」。
- 新建 `apps/zcode-cli/packages/bootstrap/src/workbuddy-engine/CONTRACT.md`（进程模型、事件顺序、审批映射、取消语义、失败边界）；MiniMax 若复用同一 ACP 骨架，只在其中加差异小表，不另写重复合同。

### 6.2 shared 协议与类型

- `packages/shared/src/model-selection.ts`：`executionEngineSelectionSchema` 增加
  - `{ kind: "workbuddy", modelId: z.string().trim().min(1) }`
  - `{ kind: "minimax", modelId: z.string().trim().min(1) }`（若后续接 `--effort`，再加 `reasoningEffort?: codexReasoningEffortSchema`）
- `packages/shared/src/zcode-protocol-v4/workspace-config.ts`：`settings` 结果增加可选
  - `workbuddy: { state: "missing" | "installed" | "broken"; appVersion?; cliVersion?; path?; models: [{ id; name; reasoningEfforts: string[] }] }`
  - `minimax: { state: "missing" | "installed" | "broken"; cliVersion?; path?; dataDir?; models: [{ id; name; maxInputTokens?; maxOutputTokens?; supportsImages?; reasoningEfforts: string[] }] }`
- `packages/shared/src/test-ids.ts`：登记 `execution-engine-option-workbuddy`、`execution-engine-option-minimax`、`workbuddy-engine`、`minimax-engine`。
- 改完 shared 必须重建 dist（`tsc -p packages/shared/tsconfig.json`），否则下游 ui 解析到旧 `*.d.ts` 报 stale 假错。

### 6.3 core runtime

- `apps/zcode-cli/packages/core/src/runtime/types.ts:378`：工厂联合加入 `workbuddy`、`minimax`。
- `agent-runtime.ts:203-230`：新增 `engine.workbuddyUnavailable` / `engine.minimaxUnavailable`（或统一为 `engine.externalUnavailable` + 引擎名），恢复与切换的文案去掉「Codex」硬编码；复核 `turn-model.ts`、`target-completion-verification.ts` 的非原生分支。

### 6.4 bootstrap：抽取共用 ACP 骨架 + 两个引擎模块

现有 `codex-engine` 里 `index.ts` 的 `approval()` 与 `dsh-acp.ts` 的 ACP 循环是 DSH 专用写法。建议先把 ACP 客户端抽为可复用层（`bootstrap/src/acp-engine/` 或 `codex-engine/acp-client.ts`，按架构治理登记），让 DSH、WorkBuddy、MiniMax 三家用同一套：

| 共用件 | 内容 |
| --- | --- |
| `approval()` 参数化 | 导出并参数化：引擎标签（`workbuddy`/`minimax`/`dsh`）、默认 toolName（`WorkbuddyTool`/`MiniMaxTool`）、`ruleId`（`workbuddy.external-approval` 等）、requestId 前缀；不改 Codex/DSH 现有行为 |
| ACP stdio 循环 | 进程启动/行读取/请求-ID 顺序/`session/update` 投影/`session/request_permission` 往返/取消杀子进程；差异（env、启动参数、模型校验格式、事件字段名）由适配器注入 |
| 取消 | 沿用 DSH：abort 杀子进程；若实测 `mcode acp` 与 `codebuddy --acp` 支持 `session/cancel`，可后续在协议层加优雅取消（首期先杀进程） |

**WorkBuddy 模块** `apps/zcode-cli/packages/bootstrap/src/workbuddy-engine/`（独立受管模块）：

| 文件 | 职责 |
| --- | --- |
| `discover.ts` | 定位显式 CLI → 焚诀受管 npm bin → WorkBuddy.app 内置 `codebuddy`（再走固定目录 / Spotlight）；读 App / CLI 版本（缓存）、解析 `models.json`（不读 `apiKey`）。同目录 `install.ts` 适配共用 npm installer，包为 `@tencent-ai/codebuddy-code` |
| `acp.ts` | 适配器：`spawn(node, [cli, "--acp"])`，env 带三个环境变量且 HOME 不隔离；`session/new` 的模型校验按 §6.0 实测格式 |
| `index.ts` | `createWorkBuddyEngineModel`：providerId `workbuddy-engine`，`contextWindow` 取 `maxInputTokens`，`reasoningLevel` 取 `supportedEfforts` 或模型默认 |
| `contract.ts`、`module.ts`、`CONTRACT.md` | 模块契约与清单；`architecture-policy.yaml` 登记受管模块 `cli-workbuddy-engine`（requires shared、zcode-cli、cli-codex-engine） |

**MiniMax 模块** `apps/zcode-cli/packages/bootstrap/src/minimax-engine/`（独立受管模块）：

| 文件 | 职责 |
| --- | --- |
| `discover.ts` | 定位 `mcode`：`FENJUE_MCODE_BIN` → `PATH` 查找 → 常见安装前缀（`~/.local/bin`、`/usr/local/bin`、`/opt/homebrew/bin`、npm/mise 全局 bin）；`--version`（缓存）；定位数据目录（`MINIMAX_DATA_DIR` → `MAVIS_DATA_DIR` → `~/.minimax`）；解析 `config.yaml` 的 provider/models 与 `defaultModel`（**不读 `auth/`、不输出 apiKey 字段**） |
| `acp.ts` | 适配器：`spawn(mcode, ["acp"])`（如需 profile 再带 `--profile`），env 透传白名单，HOME 不隔离；`session/new` 的模型校验按 §6.0 实测格式（`provider/model` 形式） |
| `index.ts` | `createMiniMaxEngineModel`：providerId `minimax-engine`，`contextWindow` 取模型 limit.context（`config.yaml`），思考档位按实测；未安装或未登录时回合失败并透传官方错误 |
| `contract.ts`、`module.ts`、`CONTRACT.md` | 模块契约与清单；`architecture-policy.yaml` 登记受管模块 `cli-minimax-engine`（requires shared、zcode-cli、acp-engine） |

**配套改动**：

- `create-app.ts:1050-1054`：二分法改显式 `switch (selection.kind)`：`dsh` / `workbuddy` / `minimax` / `codex`。
- `codex-engine/runtime-management.ts:146-155`：`settings` 返回加 `workbuddy: await desktopWorkBuddy().status()` 与 `minimax: await desktopMinimax().status()`（每次打开设置或下拉时刷新，只读文件）。
- 如 MiniMax 走 `mcode exec --output-format stream-json` 备选（非首期）：单独适配器解析事件流与 `ExecResult`，无工具审批能力，需受限权限并明确告知。

### 6.5 UI

- `packages/ui/src/v4/SessionPane.tsx`：`ExecutionEngineSelect` 增加 workbuddy 与 minimax 选项及各自可用性（来自 `settings`）；`switchExecutionEngine` 构造 `{ kind, modelId }`；模型控件用 `settings` 返回的目录做下拉（默认 `defaultModel` 或第一项，记住上次选择）；失败原因映射新增 `chat.engine.workbuddyUnavailable`、`chat.engine.minimaxUnavailable`。
- `packages/ui/src/settings/codex-cli/CodexCliSettingsSection.tsx`：`engines` 数组增加 `workbuddy`、`minimax`（均仅本机）；面板显示状态、版本、路径、模型数与「重新检测」；WorkBuddy / MiniMax missing 且 `nodeReady` 时显示一键安装按钮；候选版本已取到时显示版本，未取到时点击后重查 registry；缺 Node/npm 时显示前置要求。
- `packages/ui/src/hooks/useCodexManagement.ts`：按需增加 `workbuddyRefresh` / `minimaxRefresh` 动作。
- i18n `zh-CN.ts` / `en-US.ts`：引擎名「WorkBuddy CLI」「MiniMax Code」、不可用提示、设置页文案。
- 新增 UI 文件在 `architecture-policy.yaml` 登记 `unmanaged-new-file`。

### 6.6 测试

- bootstrap `tests/workbuddy-acp.test.ts`、`tests/minimax-acp.test.ts`：内联假 ACP server（仿 `dsh-protocol.test.ts:145-166`），覆盖文本、工具调用、审批允许/拒绝、取消、模型校验失败、断连；MiniMax 另测 `config.yaml` 解析回退与凭据不泄露。
- bootstrap `tests/workbuddy-discover.test.ts`、`tests/minimax-discover.test.ts`：临时假 app / 假数据目录，断言 `apiKey` 与 `auth/` 内容不出现在任何输出、缺 app → `missing`、坏 plist / 坏 YAML → `broken`。
- core：扩 `execution-engine-persistence.test.ts` 覆盖 workbuddy、minimax 冷恢复。
- bootstrap：扩 `v4-gateway.test.ts` / `v4-cold-resume.test.ts` 覆盖切到两个新引擎的 CAS 与回执。

## 7. 事件顺序

两个引擎共用同一 ACP 回合时序（以 WorkBuddy 为例，MiniMax 仅把可执行文件/参数/env 换成 `mcode acp`）：

```mermaid
sequenceDiagram
    participant U as 用户
    participant S as SessionPane
    participant R as Runtime
    participant W as workbuddy-engine / minimax-engine
    participant C as codebuddy --acp / mcode acp
    participant B as PermissionBroker
    U->>S: 选择引擎与模型
    S->>R: switchExecutionEngine(selection)
    R->>R: 校验空闲与模型 → 原子写 runtime/execution_engine → 发布 ExecutionEngineChanged
    U->>S: 发送消息
    R->>W: streamText(ModelRequest)
    W->>C: spawn(子进程) + env
    W->>C: initialize
    C-->>W: protocolVersion
    W->>C: session/new{cwd}
    C-->>W: sessionId, configOptions
    W->>W: 校验 model 选项（按实测格式）
    W->>C: session/prompt{拼接历史}
    C-->>W: session/update(文本 / 工具调用 / 工具结果)
    C->>W: session/request_permission
    W->>B: requestPermission(allow-once / reject-once)
    B-->>W: 决定
    W->>C: outcome selected
    C-->>W: prompt 结果 stopReason=end_turn
    W-->>R: ModelEvent(text / tool / provider_tool_result / finish)
    Note over W,C: 取消 → 杀子进程；plan 模式 → 直接拒绝
```

## 8. 验证

1. 门禁：`pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed`；按包跑 bootstrap/core 相关测试，数据根用 mktemp 隔离。
2. WorkBuddy 真机：设置页检测到 WorkBuddy 5.6.2 / CLI 2.147.0 / 19 个模型；切到 WorkBuddy CLI；发一轮真实对话（消耗用户的自定义模型额度，**发送前先征得同意**）；触发一次工具调用验证审批卡片；中途取消验证子进程被杀；切回 ZCode CLI 正常。
3. MiniMax 真机（需用户先安装 `mcode`）：设置页检测到 `mcode` 版本与 `config.yaml` 模型（如 `minimax/MiniMax-M3`）；切到 MiniMax Code；发一轮真实对话（消耗用户 Token Plan / Provider 额度，**发送前先征得同意**）；验证工具审批与取消耗进程；未安装/未登录时明确报错不伪造可用。
4. 通过后按需发 mac 预览版。

## 9. 实施记录（2026-12-24，分支 `feat/20261223-workbuddy-minimax-engines`，已合入 main `234726a6`，随 mac 预览版 `4.2.7-a.22` 发布）

- **shared**：`executionEngineSelectionSchema` 增加 `workbuddy` / `minimax`（`modelId` 自由字符串）；`codexManagementResultSchema.settings` 增加可选 `workbuddy` / `minimax`（`localEngineStatus`）；新增 `externalExecutionEngineKinds` / `isExternalEngineProviderId`；test-ids 登记两个下拉项、两个模型下拉与两个设置卡片。
- **core**：`AgentRuntimeDeps.executionEngineModelFactory` 联合改为 `ExternalExecutionEngineKind`；切换不可用按引擎给 `engine.workbuddyUnavailable` / `engine.minimaxUnavailable`（Codex/DSH 沿用 `engine.codexUnavailable` 与原文案）；`model.ts` / `turn-model-step.ts` 的外部 provider 判断改用 `isExternalEngineProviderId`。
- **bootstrap**：`codex-engine` 新增 `approval.ts`（从 index 抽出并参数化引擎标签 / toolName / ruleId，DSH/Codex 行为不变）与 `acp-client.ts`（标准 ACP 回合客户端：promise 化的 JSON-RPC、按 kind 选权限选项、取消即停吐事件、断连先于中止报错、`acpChildEnv` 白名单、`resolveAcpNode` 覆盖→非 Electron 自身→mise、`scriptCommand` 识别 node 脚本）。新增受管模块 `cli-workbuddy-engine`（discover：App 路径 / Spotlight / 显式覆盖、`models.json` 只读并删除 `apiKey`）与 `cli-minimax-engine`（discover：PATH / 常见前缀找 `mcode`、YAML 子集解析 `config.yaml` 的 provider/models/variants、默认模型带 `#thinking`）。`create-app.ts` 改显式分支；`v4-bridge.manageCodex` 的 `settings` 结果合并两引擎状态，任一失败只降级自身。`architecture-policy.yaml` 登记两个模块。
- **UI**：`ExecutionEngineSelect` 增加 WorkBuddy CLI / MiniMax Code 选项（仅本机且已安装）；`settings` 一次刷新三引擎状态；模型下拉复用 `ModelConfigSelect`（目录来自 settings，默认取引擎默认模型）；错误映射新增两条；设置页新增两张状态卡（版本 / 路径 / 模型数 / 重新检测；WorkBuddy / MiniMax 检测不到且 `nodeReady` 时显示一键安装按钮；有 `candidate` 时显示版本，否则点击后重查 registry；装完自动刷新状态；WorkBuddy 按钮提示主包约 300 MB）；i18n 中英；草稿/提交/Composer 的「外部引擎」判断改为 `kind !== "zcode"`。
- **MiniMax 一键受管安装（2026-12-24 第二轮）**：用户要求检测不到时提供安装按钮。shared 新增 `{action:"minimaxInstall", version?}` 与 `minimax.nodeReady/candidate`；bootstrap 安装进 MiniMax 专属 npm 前缀，安装后校验版本；UI missing 卡显示按钮。此轮最初仍保留 WorkBuddy App 引导，已被用户后续「所有第三方执行引擎都要支持一键安装」覆盖，WorkBuddy 方案见下一条实施记录。
- **回归**：`acp-client` 11/11、`workbuddy-discover` 5/5、`minimax-discover` 5/5、`local-engine-settings` 2/2（settings 合成两引擎状态、凭据不泄露）、core `execution-engine-persistence` 13/13（新增两引擎切换、持久化、冷恢复与错误码）；`pnpm typecheck` 0 错误；`pnpm lint` 通过；`pnpm architecture:check --changed` OK；CLI lint 仅剩基线既有的 `conversation-topic-publisher.ts` max-lines（本次未改该文件）。DSH/Codex 引擎与网关回归：25 个文件 801 条通过，仅 `v4-cold-resume` 的 2 条 CX06「撤下原生 Provider 后冷启动续聊」失败，与基线 `3711750e` 相同（主检出复现）。
- **真实数据核验（2026-12-24 续）**：在 worktree 用脚本直接调用发现层读真实 WorkBuddy.app 与 `~/.minimax/config.yaml`，逐条比对 ACP 实测的 modelId：WorkBuddy 19 个 `custom-local:*` 完全一致（`installed`、App 5.6.2、CLI 2.147.0）；MiniMax 5 个 ID 完全一致。核验抓出两处缺陷并修正：① minimax 变体展开原按「有 `variants` 就展开」产出 8 个 ID（真实配置四个模型都带 variants），`configure()` 会在回合前抛 `model unavailable`——改为仅 `thinking_config.mode === "switchable"` 展开，`forced_on` 保留裸 ID，`whitelist` 不过滤；② workbuddy `cachedVersion` 漏传 `--version`，真实状态被误报成 `broken`——补参数，并把两处假 CLI 夹具改成只在收到 `--version` 时输出版本。两处规则写入对应 `CONTRACT.md`。
- **v4-gateway CAS 回执**：新增 `switchExecutionEngine` 切到 workbuddy / minimax 两条用例——CAS 通过返回 `accepted` 且 `revisionAtDecision` 等于快照 revision、runtime 收到 `receipt` 回调并产出 `v4/command_fact`（`source: config`）；同 commandId 重试返回 `duplicate` 不二次执行；过期 `baseRevision` 返回 `proto.staleRevision` 不执行。
- **第三方引擎一键安装（2026-12-24 用户补充‘所有的第三方执行引擎都要支持一键安装’）**：WorkBuddy 官方 npm 包 `@tencent-ai/codebuddy-code@2.191.6` 已核对 `bin.codebuddy` / `codebuddy-acp-server`、无自身 scripts、tarball 299,937,123 bytes（约 300 MB）；与 MiniMax 共用 npm 安装底层，分别装到引擎专属前缀。**真实 npm 安装已验证（2026-12-24，临时前缀）**：MiniMax 0.9.2 4.4s、WorkBuddy 2.191.6 17.6s 均装成功，`minimaxStatus` / `workbuddyStatus` 均 `installed` 且版本匹配，staging 无残留。验证抓出一处只有真实 npm 才暴露的缺陷：npm `-g --prefix` 的模块目录在 POSIX 是 `<prefix>/lib/node_modules`、Windows 是 `<prefix>/node_modules`，原 `managedNpmBinPath` 与全部假 npm 夹具都按 `<prefix>/node_modules` 写，单测全绿但真实安装必失败——已修函数并同步 4 个测试夹具。WorkBuddy npm 版 ACP 握手已实测（2026-12-24，临时目录隔离数据）：两个真实安装的 CLI `initialize` 均返回 `protocolVersion:1`（workbuddy npm 版 4 种登录方式、mcode 返回 `agentInfo:minimax-code`）；隔离目录无登录态时 `session/new` 被官方 CLI 以 `Authentication required` 拒绝（mcode 报 `Run mcode login`），与「安装后需登录」的合同一致；不对真实数据目录跑 `session/new`，避免在用户会话列表留记录。
- **全部第三方引擎一键安装补齐（2026-12-24）**：shared 新增 `workbuddyInstall`，`settings.workbuddy` 扩展 `nodeReady/candidate`；`codex-engine/npm-package-install.ts` 新增通用 registry candidate、同 Node/npm 探测、并发串行和暂存目录验证后原子发布；WorkBuddy `install.ts` 用 `@tencent-ai/codebuddy-code` 的 `bin/codebuddy` 作为 JS 入口，专属前缀 `workbuddy-cli`，发现优先级为显式 CLI → 有效显式 App → 受管包 → 自动 App / Spotlight；Minimax wrapper 改复用通用 installer，两个模块各自持有 package/version/prefix/Node 约束。v4 action 装完复读 settings；共用 LocalEngineStatusCard 对两者显示安装/错误/Node 前置提示，WorkBuddy 另标主包约 300 MB。Codex missing settings 自动附带下载源候选版本，打开设置即显示安装按钮；DSH 沿用静态候选的一键安装入口。测试：WorkBuddy install 4 条（candidate/Node 前置、受管安装发现、版本验证失败不发布、install action 可省略 version），MiniMax install 5 条适配暂存目录，local-engine-settings 3 条覆盖 workbuddyInstall action；`codex-missing-candidate` 2 条覆盖 missing settings 自动返回 candidate 与 registry 离线降级；`npm-package-install` 5 条覆盖 registry 镜像→官方回退、official 只试一次且失败不发布 staging、同版本并发合并、非法版本/前缀拒绝、bin 路径越界拒绝。相关 10 个文件 171/171 过。**E2E 边界（2026-12-24 实跑）**：pending `settings/general/.../codex-cli.test.ts` 新增三段断言——WorkBuddy / MiniMax 卡 missing 时「有安装按钮或 Node 前置说明」、Codex 安装按钮出现时须可用且带版本、Codex 无运行时时跳过额度状态等待——在 worktree 隔离 replay（`desktop-e2e-20261224-055024`）中全部通过；用例随后卡在既有的 Codex 账号 `data-auth` 断言（依赖 Codex 运行时，非托管 dev 构建本就不可达），属该 pending 用例的既有环境限制，不是本次改动引入。Codex missing→安装按钮的分支只在 Fen Jue 打包运行时可达（Main 注入 `ZCODE_CODEX_LICENSE_PATH`），E2E 开发构建不可达，仅由 `codex-missing-candidate` 单测覆盖。真实 npm 安装已验证（见上条）。
- **未验**：真机设置页检测、切引擎、真实对话（消耗额度，需先征得同意）、工具审批卡片、取消；设置页真实点击（已用真实 npm 在临时前缀验证安装器本体与两个 npm CLI 的 ACP 握手，但未在打包应用里点按钮）。

## 10. 风险与不做

- WorkBuddy 包内精简 CLI 的 `--acp` 未实测，不通过则改 npm 完整版（§6.0 决策点）。
- MiniMax 本机未安装 `mcode`，且 App 包内未找到 CLI；需用户先按官方方式安装（安装动作先问）。未安装时引擎只在设置页提示，不阻断其他引擎。
- 两者 ACP 细节（model 选项格式、permission `optionId`、是否需登录、`session/update` 字段）以 §6.0 实测为准；权限回复先按标准 `allow-once` / `reject-once`，不符则按实测调整并在 CONTRACT 记录。
- WorkBuddy 账号官方模型依赖 App 注入的网关凭据，首期不承诺；MiniMax 未登录或未配 Provider Key 时由官方 CLI 报错，焚诀透传。
- 应用在外接卷时依赖 Spotlight 或 `/Volumes/*/Applications` 扫描；WorkBuddy 探测不到时用 `FENJUE_WORKBUDDY_CLI`；MiniMax 用 `FENJUE_MCODE_BIN`。
- 抽取共用 ACP 骨架会触碰 DSH 现有代码：必须重跑 `dsh-protocol.test.ts` 与 `dsh-settings.test.ts`，确认 DSH 行为不变。
- 不做：思考强度控件（待实测）、Plan 模式、配对设备、CUA、额度、手动选路径 UI、会话续接、自动下载或安装引擎。
