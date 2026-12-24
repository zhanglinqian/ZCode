# cli-workbuddy-engine 合同

WorkBuddy CLI（腾讯 WorkBuddy.app 内置的 CodeBuddy Code）作为焚诀执行引擎的适配层。复用 `cli-codex-engine` 的标准 ACP 客户端（`acp-client.ts`）与审批桥（`approval.ts`），本模块只负责发现与差异配置。

## 运行时来源

- 不下载、不安装。复用用户已安装的 WorkBuddy.app：`FENJUE_WORKBUDDY_CLI`（CLI 绝对路径）→ `FENJUE_WORKBUDDY_APP` / `~/Applications` / `/Applications` / `/Volumes/*/Applications` → Spotlight（bundle id `com.tencent.workbuddy.mac`）。
- 配置目录：`CODEBUDDY_CONFIG_DIR` / `WORKBUDDY_CONFIG_DIR` → `~/.workbuddy`。子进程必须注入 `CODEBUDDY_FORCE_HEADLESS_BUNDLE=1` 与上述两个目录变量，否则 CLI 自建 `~/.codebuddy`，看不到自定义模型。
- Node：`FENJUE_WORKBUDDY_NODE` → 非 Electron 进程自身 → 用户 mise 安装（`resolveAcpNode`）。找不到时状态为 `broken`，不自动下载。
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

会话续接、CUA、配对设备、思考强度控件、自动记忆/定时任务/后台会话、HTTP 服务。
