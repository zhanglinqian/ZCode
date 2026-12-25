# cli-workbuddy-engine 合同

WorkBuddy CLI（腾讯 WorkBuddy.app 内置的 CodeBuddy Code）作为焚诀执行引擎的适配层。复用 `cli-codex-engine` 的标准 ACP 客户端（`acp-client.ts`）与审批桥（`approval.ts`），本模块只负责发现与差异配置。

## 运行时来源

- 查找优先级：显式 `FENJUE_WORKBUDDY_CLI` → 有效的显式 `FENJUE_WORKBUDDY_APP` → 焚诀受管 npm bin → 自动探测的 WorkBuddy.app / Spotlight（bundle id `com.tencent.workbuddy.mac`）。显式 App 无可用 CLI 时允许回落到受管 npm bin，保证一键安装后的 CLI 可被发现。
- **一键受管安装（2026-12-24 用户决策，协议动作 `workbuddyInstall`）**：未检测到 CLI 时，用运行时 Node 配套 npm 安装 `@tencent-ai/codebuddy-code@<candidate>` 到 `ZCODE_FENJUE_TOOLS_ROOT/workbuddy-cli`（macOS 为应用同级 `Fen Jue Tools/workbuddy-cli`，Windows 为安装目录 `resources\tools\workbuddy-cli`），或数据根 `workbuddy-runtimes/workbuddy-cli`；协议 version 可省略，省略时安装动作查询 registry latest；不改用户全局 npm。registry 跟随执行引擎下载源。当前 registry latest 为 `2.191.6`，tarball 约 300 MB；候选版本动态读取。安装后验证同一 Node 执行 `codebuddy --version`，版本必须与目标一致。npm 版 `--acp` 握手已实测（2026-12-24）：`initialize` 正常返回 4 种登录方式；隔离配置目录无登录态时 `session/new` 报 `Authentication required`，回合失败文案走「需要登录」，与 App 内置 CLI 一致。
- `nodeReady`：有可运行的 Node 与同一安装内 npm 才为 true；false 时 UI 显示前置要求而不发安装命令。registry candidate 读取失败时仍显示通用安装按钮，点击后再查一次。仍注入 `CODEBUDDY_FORCE_HEADLESS_BUNDLE=1`、`CODEBUDDY_CONFIG_DIR`、`WORKBUDDY_CONFIG_DIR`，复用 `~/.workbuddy`。
- 配置目录：`CODEBUDDY_CONFIG_DIR` / `WORKBUDDY_CONFIG_DIR` → `~/.workbuddy`。子进程必须注入 `CODEBUDDY_FORCE_HEADLESS_BUNDLE=1` 与上述两个目录变量，否则 CLI 自建 `~/.codebuddy`，看不到自定义模型。
- Node：`FENJUE_WORKBUDDY_NODE` → 非 Electron 进程自身 → 用户 mise 安装（`resolveAcpNode`，Windows 在 `%LOCALAPPDATA%\mise`，`MISE_DATA_DIR` 优先）。CLI 已找到但运行时不可执行时状态为 `broken`；CLI missing 且 Node/npm 不可用时仍返回 `missing`、`nodeReady:false`，不自动下载 Node。
- 管理状态同时报告 `state / version / source / installDirectory`：`version` 取 CLI `--version`，`source` 区分 `managed / app / override`；受管安装显示 npm prefix，App 内置 CLI 显示 App 根，显式 CLI 显示 CLI 所在目录。missing 时 `source=managed` 且目录为受管安装目标根。
- HOME 不隔离：共用 `~/.workbuddy` 是需求本身。

## 模型目录

只读 `~/.workbuddy/models.json`，取 `id`（加 `custom-local:` 前缀）、`name`、`maxInputTokens`、`maxOutputTokens`、`supportsImages`、`reasoning.supportedEfforts`；`apiKey` 解析后立即删除，不进状态、协议、日志。

**与 ACP 实测的对照（2026-12-24，真实 App 5.6.2 / codebuddy 2.147.0）**：`session/new` 返回 28 个模型 = 9 个内置（`auto`、`glm-5v-turbo`、`glm-5.1`、`glm-5.0-turbo`、`glm-5.0`、`glm-4.7`、`kimi-k2.5`、`minimax-m2.7`、`deepseek-v3-2-volc`）+ 19 个 `custom-local:*`；发现层只暴露 `models.json` 的 19 个自定义模型，ID 与顺序均与 ACP 的 19 个 `custom-local:*` 完全一致（默认 `custom-local:group/v2`）。9 个内置模型依赖 WorkBuddy App 启动时注入的网关凭据，外部 CLI 拿不到，不列入首期目录。

**版本探测必须带 `--version`**：精简版 `codebuddy` 不带参数会以非零退出；`cachedVersion` 早期漏传该参数，真实 `workbuddyStatus()` 把 `installed` 误报成 `broken`（测试用的假 CLI 不校验参数，所以没抓到），已修正并加固夹具。

## 回合协议（2026-12-23 实测 codebuddy 2.147.0）

1. `codebuddy --acp --permission-mode default` → `initialize {protocolVersion:1}` → `protocolVersion:1`，`loadSession:true`，返回 4 种登录方式。
2. `session/new {cwd, mcpServers:[]}` → `sessionId`、`models.availableModels[]`、`configOptions[]`（`mode` / `model` / `thought_level` / `sandbox` / `multitask`）。
3. `session/set_config_option {sessionId, configId:"model", value:<modelId>}` 切模型；`configId:"mode"` 固定 `default`（Always Ask）。
4. `session/prompt {sessionId, prompt:[{type:"text",text}]}` → 通知 `session/update`（`agent_message_chunk` / `tool_call` / `tool_call_update` / `config_option_update`），请求 `session/request_permission` → `PermissionBroker` 单次允许/拒绝 → 结果 `stopReason:"end_turn"`。
5. 取消：杀子进程。plan 模式：直接拒绝。`authenticate` 请求：回复不支持并让回合以「需要登录」失败。

## 不做

会话续接、CUA、配对设备、思考强度控件、自动记忆/定时任务/后台会话、HTTP 服务；不自动安装或更新 WorkBuddy GUI App。

## 本机 CLI 凭据管理

本机 `manageCodex` 只写 `settings.json` 的 `env.CODEBUDDY_API_KEY` 或 `env.CODEBUDDY_AUTH_TOKEN`，保留其余设置；凭据文件按私有权限原子替换。清除只删这两个 env 项，保留 `apiKeyHelper` 和其他 env。状态只回报 `configured / missing` 与 `credentialClearable`；`credentialClearable` 仅代表文件内有可清除的 env 项。启动环境变量或 `apiKeyHelper` 仍生效时，清除后状态仍可为 `configured`。状态、错误和协议结果不含 token/key 值；配对设备无凭据管理动作。
