# Codex 会话内双向切换

日期：2026-12-03。状态：结构化追加、Codex 执行适配、V4 切换命令和桌面入口已实现；真实模型往返、进程恢复、macOS/Windows 审批和 Android 真机断网恢复已通过；完整验收与证据见下文，不等同于正式发布。

## 产品规则

同一焚诀 session 在焚诀 Agent 与 Codex CLI 间切换，不创建新任务、不清空统一时间线、不更换工作目录。切回焚诀使用此前的 API 模型选择。Codex 模型 ID 独立配置，不冒充普通 API provider。

首版支持文本与已结算工具历史。原始持久记录保留；超过模型窗口沿用现有压缩机制。图片、音视频、文件内容和不完整工具历史明确拒绝，不能静默丢失。隐藏推理、加密 reasoning、进程句柄和运行中 shell 状态不迁移，不承诺逐 token 无限上下文或两个引擎行为一致。

仅空闲且无后台任务的持久化会话允许切换。运行中应先停止并等待回合完成；切换失败保持权威配置。只读、远端不可用和切换期间禁用入口。Codex 活动时锁定普通 API 模型编辑，避免修改保留选择被误认为影响 Codex。

## 状态所有者和事件顺序

```mermaid
sequenceDiagram
 participant UI as Desktop / Web UI
 participant Host as 已有 Host owner / lease
 participant Inbox as CommandInbox + V4 CAS
 participant Runtime as 同一 AgentRuntime
 participant Store as 同一 SessionStore
 participant Codex as Codex App Server 副本
 UI->>Host: switchExecutionEngine(sessionId, revision, selection)
 Host->>Inbox: 既有身份路由和串行 admission
 Inbox->>Runtime: 校验 idle / 无后台任务并获取独占 lease
 Runtime->>Store: 保存 runtime/execution_engine
 Runtime-->>UI: ModelSelected 配置投影 + ACK
 UI->>Inbox: 下一条普通 sendText
 Inbox->>Runtime: 既有回合执行
 Runtime->>Codex: 恢复可续接 thread 或新建 thread + 角色化历史 + turn/start
 Codex-->>Runtime: 文本 / providerExecuted 工具 / 审批
 Runtime->>Store: 既有消息与工具持久化
 Codex-->>Runtime: 结束；等待子进程退出
 Runtime-->>UI: 同一时间线与完成状态
```

唯一业务事实源是 SessionStore；CommandInbox 保留输入所有权。Main、中枢殿和 Renderer 不新增执行队列。Codex thread 仍是可丢弃的执行缓存，不是第二份任务状态所有者。Runtime 在会话级 `runtime/engine_thread_binding` entry 保存 Codex threadId（仅运行时内部，不进入快照、UI 或日志），该 entry 包含 clean/dirty 状态、工作区/模型/mode/运行入口指纹与已覆盖历史水位。

连续主用户回合在配置指纹一致、历史前缀与水位一致且上一轮完整成功后，允许通过 `thread/resume` 续接同一 thread；恢复时仅补齐新增历史，不重复 `inject_items`。遇到 Runtime 生成的显式 `compactBoundary`，从该边界起将压缩摘要、保留段和后续已结算内容作为增量补入原 thread；仍校验边界后的输入顺序与工具调用配对。普通历史改写、无边界的导入/rewind、mode 变化、恢复失败时，回退新 thread 并按当前可见历史重新投影，不阻塞本轮。开始执行前先写 dirty，仅在 canonical 消息与回合终态持久化后写 clean；取消、失败、超时或进程退出留下的 dirty 不得恢复。`thread/resume` 在 `turn/start` 前失败可同一轮回退 fresh；`turn/start` 已接受后的失败不自动重试。fork/duplicate 不复制该 entry，删除会话时清理；goal completion verification 的 ephemeral thread 永不读写该绑定。

切换独占 foreground promotion lease，运行中/排队输入/后台任务拒绝。进程退出后才释放回合，复用现有 stale run、workspaceIdentity、remoteSessionId 和 owner/lease 路由，不新增第二套 epoch。desktop-continuous 与 web-remote-replayable 沿用已有 V4 投影，后者尚未取得本功能的恢复验收证据。

## 结构化上下文追加接口

bootstrap 的 `importEngineContext` 接收严格 DTO：version=1/2、source=codex/zcode、batchId、expectedLastMessageId，以及 user/assistant 文本和 assistant 已结算工具调用/结果。user 不能携带工具；v1 拒绝附件，v2 接收经 schema 校验的附件原件并保留 user/工具归属。保留来源，不伪造模型身份，不携带凭据。

SQLite `commitMessageBundle.contextImport` 在同一事务内校验历史尾部、消息所属 session、命名空间和批次哈希，再写消息/parts/批次标记。相同批次同哈希幂等成功；异哈希或尾部冲突拒绝。导入历史不执行工具。

App 公开方法持有 idle 独占 lease 调用追加，再从 Store 恢复 runtime。提交成功而恢复失败时阻止后续模型生成，不能继续使用旧内存历史。普通引擎切换无需把整份时间线重复追加：两个引擎已经共享同一 Store。

## 执行适配与安全边界

使用 Codex CLI `app-server` stdio JSON-RPC，不解析交互终端。CLI 从目标电脑 PATH 解析 `codex`，可用 ZCODE_CODEX_BIN 指定路径。凭据仍由目标端 Codex 管理，不通过配对链路复制。当前实测 CLI 0.171.0-alpha.13.2；正式发行前仍需固定受支持版本与安装发现流程。

历史 user/assistant/system 按 user/assistant/developer 导入，工具保留 function_call/function_call_output 配对，不提升为指令。历史调用 ID 稳定哈希到协议长度限制，名称超限保留原名元数据。新用户输入通过 turn/start 发送。续接已有 thread 时只在首次建线程或回退 fresh 时通过 `thread/inject_items` 注入历史；续接成功不重复注入。

Codex 自行执行工具，结果标记 providerExecuted，焚诀不能二次执行。命令/文件审批进入当前会话 permission broker；未知交互拒绝。plan 使用只读并拒绝升级；yolo 继承用户完整访问选择；其他模式只读沙箱，操作升级需请求审批。非流式入口拒绝执行，防止执行后丢失工具记录。取消结束执行副本，包括初始化阶段；不对失败的外部工具回合进行焚诀通用自动重试。

## 桌面交互

Composer 底栏提供执行引擎选择器，位置紧邻模型选择器左侧（见用户标注的底栏位置）；已建立的可写会话和新任务草稿均展示。右侧模型控件随执行引擎切换：焚诀引擎显示现有 provider/API 模型选择器，Codex 引擎显示 Codex CLI 模型下拉框。新任务沿用原生模型菜单的弹出菜单样式、键盘焦点和禁用态；选择在首条消息前属于 Root Composer Draft，不发送会话 CAS。首次提交时把 draft 中的 executionEngine 与原生模型选择一并冻结到创建配置和 Submission，prewarm snapshot 不能覆盖显式草稿意图。创建成功后 SessionStore 成为唯一权威所有者，后续切换使用 V4 `switchExecutionEngine` CAS 命令及既有 config barrier；失败显示提示，不乐观切换。`data-testid`：`execution-engine-select`、`execution-engine-model`。会话顶部不再另放引擎与 Codex 模型选择器。

### Composer 底栏引擎与模型选择器联动（2026-12-04）

- **位置与交互**：新会话和正式会话的 Composer 底栏均将引擎选择器放在模型选择器左侧。引擎和 Codex 模型共用应用内单选菜单样式，当前项显示勾选并暴露单选状态，键盘可操作。焚诀模型继续使用现有模型选择器。CX01 在草稿和正式会话中验证引擎菜单的选中状态。
- **联动**：引擎为 `zcode` 时，右侧呈现焚诀原生 provider/model 控件；引擎为 `codex` 时，右侧呈现 Codex CLI 应用内模型菜单。切换引擎后立刻以对应引擎的权威配置投影模型值，不能短暂显示旧引擎模型或把一方的 modelId 写进另一方配置。
- **唯一所有者**：引擎种类与 Codex `modelId` 仍由会话配置 `config.executionEngine` 所有；焚诀 provider/model 仍由现有 Composer model config 所有。UI 只读投影并发命令，不新建合并模型状态、不在 UI 缓存第二份目录。
- **事件顺序**：用户选引擎 → `switchExecutionEngine` 发 CAS 命令 → Host 回写权威会话配置 → Composer 按权威引擎切换右侧模型控件；Codex 模型目录沿现有 `workspace-config.codexModels` 下发，选模型继续由现有 `switchExecutionEngine("codex", modelId)` 提交。失败时保留原权威投影，不乐观更新。
- **运行/权限边界**：沿用当前会话可写、idle 等既有禁用条件；运行中或只读会话不开放切换，不改变 desktop-continuous / mobile web-remote-replayable 投递语义。
- **验收**：CX01 断言引擎选择器位于底栏并在模型选择器左侧；`zcode` 时显示原生模型控件及原生选中值，切到 `codex` 后显示 Codex 下拉框、选中值等于会话权威 `modelId`，目录到达后可选模型且权威值更新；切回 `zcode` 恢复原生模型选择；renderer 重开恢复权威引擎与相应模型显示，历史不变。失败切换不得让 UI 停留在目标引擎。
- **新任务草稿**：草稿态引擎选择由同一个 `V4ComposerDraft` 持久化（含 Codex modelId），不另建 React/store 状态；原生模型仍由 draft 的 `modelSelection` 所有。遵循现有草稿规则，只有含非空正文的草稿写入 localStorage；空白草稿在当前 pane 生命周期内保留选择。prewarm 只提供 runtime，不拥有用户选择。提交前冻结配置顺序为 Root Draft → `createSession.config.executionEngine` 与 modelSelection → 首条 Submission；若会话创建失败，草稿选择保留；成功后读取 SessionStore 投影。CX01 在发送首条消息前分别切到 Codex 并确认控件联动，再发送，断言首个会话配置/运行引擎为 Codex；切回焚诀后通过现有模型菜单选择原生模型并验证首发沿用该选择。带正文的草稿关闭/重开恢复选择；existing-session CAS 行为保持不变。

### 草稿态引擎切换与持久化时序（2026-12-05）

- **触发场景**：新任务草稿选择 Codex 后首发。UI 在绑定预热会话后、首条输入前先发 `switchExecutionEngine` CAS 把草稿引擎同步到 runtime（`ensureDraftPrewarmConfigBeforeSend`），此时预热会话尚未落过任何输入，`isSessionPersisted()` 为假。
- **根因**：`setExecutionEngine` 曾把「会话已持久化」当作硬前置，草稿首发必然得到 `Execution engine switch requires a persisted session`，Gateway 归一为 `fault.command.executionFailed`，整轮发送失败。
- **规则**：`runtime.executionEngine`（内存）是引擎选择的唯一所有者。会话未持久化时切换只改内存，不写 session entry——引擎切换不得把草稿提前提升为正式任务，draft 判定事实源不变。已持久化会话仍立即覆盖写 `runtime/execution_engine`。
- **落盘时机**：与初始原生模型选型同构。首次 `persistSession` 在会话创建后、首条输入前补写一次 `runtime/execution_engine`（当前引擎非默认 `zcode` 时），冷恢复沿用 `restoreExecutionEngine` 读取，不新增恢复路径。
- **不变量**：idle / 无排队输入 / 无后台任务守卫、Codex 可用性守卫、独占 foreground promotion lease 全部保留，草稿态不放宽。
- **可诊断性**：UI 的首发前配置收敛错误必须带上 ACK 的 `message`，不得只显示 `status + reasonCode`。

```mermaid
sequenceDiagram
 participant UI as Composer
 participant Runtime as 预热 AgentRuntime（未持久化）
 participant Store as SessionStore
 UI->>Runtime: switchExecutionEngine(codex)
 Runtime->>Runtime: idle / lease 校验通过，仅更新内存
 Runtime-->>UI: ModelSelected + accepted
 UI->>Runtime: sendText
 Runtime->>Store: createSession + 模型选型
 Runtime->>Store: 补写 runtime/execution_engine
 Runtime->>Store: 首条输入
 Note over Runtime,Store: 之后冷恢复由 restoreExecutionEngine 读回
```

- **验收**：CLI 回归覆盖「未持久化切换不拒绝且不写 entry → 首发持久化补写 → 冷恢复仍为 Codex」「已持久化会话切换立即写 entry」「默认引擎首发不产生 entry」「Codex 运行时不可用仍拒绝」「entry 写失败只告警不阻断首发」；运行中拒绝切换的守卫代码未改动，沿用既有行为；桌面 CX01 的草稿选 Codex 后首发保持通过。

### Codex 模型下拉框（2026-12-03）

- **只能选，不能手填**。`execution-engine-model` 是 Composer 底栏的模型菜单按钮，选项来自 Codex 模型目录。草稿和正式会话复用应用菜单的主题、悬停高亮和选中勾选，支持方向键、Enter 选择和 Escape 关闭，长列表在菜单内滚动。CX01 验证菜单按钮及当前项标记，并通过菜单点选验证权威值更新。提交的仍是模型 ID 字符串，切换规则与之前相同。
- **当前选择的所有者是会话配置** `config.executionEngine.modelId`。目录只是候选集合；两者不一致时以会话配置为准，并把当前 ID 强制并入选项，已有会话不因换控件而丢失配置。
- **目录来源**（只在 CLI 的 codex-engine 模块内取得，沿既有 workspace-config topic 的可选字段 `codexModels` 下发，不新开请求通道）：
  1. **实时**：启动一次 `codex app-server`，调用 `model/list`，取未隐藏的模型。反映账号实际可用情况；需要目标端联网，超时或失败按未取得处理。
  2. **本地目录兜底**：实时未取得时，用 `codex debug models` 输出的内置目录里未隐藏的模型。离线、未登录均可用。
  3. 两者都取不到：`codexModels` 缺省，界面下拉框只显示当前值并禁用。
- **时序与缓存**：
  ```text
  UI 订阅 workspace-config
    → CLI 用已有缓存应答（无缓存则本帧不带 codexModels）
    → CLI 异步取目录：实时(≤6s) 失败/为空 → 本地目录
    → CLI 以新目录重新发布 config.updated（conflated，整体替换）
    → Host 同步器随 workspace_config_options_update 下发 → UI store → 下拉框展开选项
  ```
  缓存归 CLI 进程所有，有效期 10 分钟；并发请求合并为一次；每次新建订阅时若缓存过期则后台刷新。目录到达前界面不阻塞、不轮询。
- **Host 同步器的空目录过滤**：`workspace_config_options_update` 原本在 `configOptions` 为空时整帧不下发（防止清空工具栏模型目录）。带 `codexModels` 的帧不受此过滤：目录可能先于 live session 到达。界面侧该事件当前只有模型下拉框一个消费方，且只读 `codexModels`。
- **过滤**：隐藏条目不进入目录。下拉框显示展示名，缺失时显示 ID。
- **投递边界不变**：桌面 `desktop-continuous` 直播，手机 `web-remote-replayable` 走 snapshot + gap repair，与同一 owner、同一 seq。
- **验收**：CX01 候选改为断言 `execution-engine-model` 是下拉框、选项含当前模型 ID、切换后权威投影更新；CLI 回归用假 Codex 入口覆盖「实时成功」「实时失败回落本地目录」「两者皆失败返回空」「并发合并与缓存」。真实运行时场景：本机已安装包的内置 Codex 在无代理环境实时超时，应回落到本地目录并可完成切换。
- **不做**：不在 UI 或 Host 另存第二份模型目录；不校验所选 ID 是否在账号可用集合内（Codex 会在回合内报错，界面照常显示失败）。

CX01 候选维护在 conversation-session/models/manual-review/pending；验收同一 session 双向选择、历史不变、renderer 重开恢复。模型真实语义由独立 CLI 探针补足。

## 已执行验收

| 检查                                         | 结果 | 证据                                                                                             |
| -------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------ |
| Codex 注入历史后真实模型续聊                 | 通过 | live-result.json：代号、颜色、工具构建号                                                         |
| Codex App Server 重启恢复                    | 通过 | verify-live.py 新进程 thread/resume 后真实回复                                                   |
| 正式结构化接口 → SQLite → 新焚诀进程真实续聊 | 通过 | native-reverse-live.log，三个事实准确                                                            |
| 同一 session 焚诀→Codex→焚诀→Codex           | 通过 | roundtrip-tools-output.log，四个事实和 Codex 临时生成的桥接事实准确                              |
| Codex 实际只读命令结果供焚诀续聊             | 通过 | 统一 Store 持久化工具；焚诀正确回答 BRIDGE-TOOL-4826                                             |
| 焚诀进程重启后恢复活动 Codex 引擎            | 通过 | integrated-restart.log，桥接事实与其他事实准确                                                   |
| 桌面 CX01 选择/renderer 恢复/切回/历史保持   | 通过 | packages/desktop/.e2e-artifacts/desktop-e2e-20261202174701491-p63442-ddb3d79b476df375，1 passing |
| CLI 导入和协议工程回归                       | 通过 | 6 项：幂等/冲突/严格内容、长 ID 配对、工具结果、初始化取消                                       |

真实模型仅使用 `/tmp/fenjue-codex-research` 合成会话，证据在该目录。持久可复跑入口在 `scripts/codex-context/README.md`。不将临时日志视为跨平台发布证明。

当前实现：桌面构建按锁定版本内置官方 Codex CLI 与完整平台资源，不依赖系统安装；登录仍需用户授权。图片按原角色原生传入；PDF、音视频和其他文件保留 durable 原件并提供目标主机路径供工具读取，不宣称模型原生理解所有媒体。长上下文覆盖范围显示尚未实现。

## 依据

本机 Codex CLI 生成的协议 schema 与真实探针；官方 App Server 文档：https://developers.openai.com/codex/app-server/ 。ThreadResumeParams.history 标注云专用，不依赖它。thread/read(includeTurns=true) 不返回 inject_items 全量历史，因此不将 Codex turn 列表作为焚诀历史事实源。

## 本轮补充验收合同

- Windows 使用隔离源码快照和独立 HOME；不覆盖 ROG-9 主目录改动。验证实际 Codex CLI 创建回合、历史续聊、取消和进程恢复；缺少 PATH 入口时使用已支持的 ZCODE_CODEX_BIN 指向本机安装。
- 真实审批必须由真实 Codex App Server 发起，桌面展示既有权限卡片。批准前文件不存在、批准后隔离文件内容准确；拒绝后无写入。不能以合成审批请求替代。
- 手机使用已连接真机与临时目标，主动中断该目标的网络连接后恢复：同一 session、引擎、历史和工具结果恢复，已接纳输入不重发；断线期间已有 Codex 回合可在 Host 完成。保留个人配对和草稿，不能卸载或清数据。

### CX02 发现的审批缺陷与修复依据

真实运行确认：直接调用 permission broker 只登记应答，不会生成 runtime 的 PermissionRequested/Resolved 生命周期事件，因而没有可展示的权限卡片。Codex 适配器必须先登记同一请求，再经当前 runtime 的公开 appendEvent 持久发布事件，最后等待应答并发布结算。trace 使用当前模型回合上下文，工具 ID 与 providerExecuted 事件一致。请求 ID 每次唯一，不能沿用每个 App Server 都从头计数的 RPC ID，以免跨轮误关联。取消与拒绝必须结算同一请求；未装配生命周期发布端口时拒绝执行升级。

Windows 进程约束：原生 .exe 必须直接 spawn，不经 cmd.exe 解释含空格的安装路径。只有 npm 的 cmd/bat 入口使用 shell，并对入口路径加引号。工程夹具在 Windows 生成 cmd 入口，在 POSIX 使用 shebang；不以 POSIX 可执行文件测试结果推断 Windows 可运行。

## 本轮实际结果

- macOS CX02：真实 Codex 权限卡批准前文件不存在；批准后内容 CX02_ALLOWED；拒绝后目标文件不存在。1 passing，证据 packages/desktop/.e2e-artifacts/desktop-e2e-20261203013545217-p18977-0b9e940315c13994。首次失败揭示缺少权限生命周期事件及工具 ID 前缀不一致，修复后通过；每轮审批 ID 独立。
- Windows：ROG-9 使用独立源码快照、Node 24.14.0、Codex 0.171.0-alpha.13.2，CX01+真实批准/拒绝通过（1 passing）。证据 E:/fenjue-codex-validation/source/packages/desktop/.e2e-artifacts/desktop-e2e-20261203014417519-p133724-45e10d528f1e0b59；原主目录未改。协议回归 4 项通过。
- Android：OnePlus 真机独立 codexvalidation 包，原正式包和配对不变。Codex 回合接纳后物理关闭 Wi-Fi，界面识别断线；恢复同 session/引擎/已完成回合，持久化输入仅一条；新回复准确回答 CX03-ORCHID-731 和 CX03_TOOL_4826。网络、输入法和常亮设置已恢复，临时配对已移除。证据 /tmp/fenjue-codex-research/phone-recovery.log、phone-recovery-result.json。
- 工程门禁：root typecheck、CLI bootstrap typecheck、Desktop E2E typecheck、lint（既有告警仍存在）、schema、architecture、61 项架构回归通过；受影响工程回归 46 文件、309 passed / 1 skipped。完整 push 范围选择器要求干净工作区，本轮采用 worktree 范围验证，保留用户并行文档，不声称执行过完整 pre-push。

CX04 最终 Windows 候选回放通过：真实批准/拒绝后完整退出 Electron/Host/CLI，保留 profile 冷重启，恢复同一 session 与 Codex 选择，真实模型正确回答此前批准命令的写入内容。1 passing（84.2 秒），artifact E:/fenjue-codex-validation/source/packages/desktop/.e2e-artifacts/desktop-e2e-20261203015902506-p105384-822b21bfce986493，进程退出码 0。

最终规范化版本：执行路径变量为 ZCODE_CODEX_BIN。Mac 真实审批/拒绝及完整冷重启续聊通过，artifact packages/desktop/.e2e-artifacts/desktop-e2e-20261203021119267-p37636-bf7a1c713d3bf5ed；Windows 同一候选通过，artifact E:/fenjue-codex-validation/source/packages/desktop/.e2e-artifacts/desktop-e2e-20261203021126448-p55316-4eeeace59d5d0b45（1 passing，88.3 秒）。CLI 受影响包类型检查通过，协议 stdio 退出/信号回归 16 项通过。CLI 全量 typecheck 在未改动的 protocol-lifecycle.ts 有 3 项现有重载类型错误；未纳入本轮功能改动或冒充通过。CLI 全量 lint 入口因现有忽略配置输出 No files found 而 JSON 解析失败，未宣称通过；本次全部 CLI 改动文件以相同规则定向扫描 28 文件，10 warnings、0 errors。该入口配置未改动。

## 内置 Codex CLI 增量（2026-12-03）

默认随桌面包分发固定官方 Codex CLI 及完整平台辅助程序、许可；不依赖系统安装。构建验 SHA-512，Main 按 resources/tools/codex 或开发 staging 根目录注入 ZCODE_CODEX_BUNDLE_ROOT，适配器在有该注入时严格使用内置程序。ZCODE_CODEX_BIN 仅作显式覆盖，独立 CLI 无注入时保留 PATH 兼容。资源损坏/缺失明确失败，不偷偷切换其他版本。详见 apps/zcode-cli/docs/design/v2/codex-engine.md。

## 附件与恢复增补（2026-12-03）

结构化导入 v2 持久化 user 与 completed tool 附件，原件由当前会话 ArtifactStore 拥有；引擎只转换请求，不重写历史。派生缓存被删或改写会从原件重建，原件缺失明确失败。图片保持原角色，工具图像不提升为用户消息；不支持的原生媒体保留原始文件引用。

Codex 的发送门禁按活动引擎判断：原生模型下架不阻塞 Codex；切回原生恢复目录检查。仅跳过闲置原生模型不可用告警，损坏历史继续阻止续写。

### 附件增量验收结果

- macOS：内置程序真实读取当前图片、历史工具图片与 PDF/MP4/WAV/ZIP 原件，校验四份原件 SHA-256；真实原生 → Codex → 原生往返续聊通过。当前原生模型未开启视觉能力，因此其验收只声明原件引用和 Codex 图像事实回传。
- macOS 定向 CX06：删除闲置原生 Provider 后完整冷启动，真实 Codex 读取原图片续聊通过。artifact `desktop-e2e-20261203084026588-p28238-02a7b7d983795113`。
- Windows 原件探针：当前图片、历史工具图片及 PDF/MP4/WAV/ZIP 的真实读取与 SHA-256 校验通过；仅对固定合成文件 Get-FileHash 命令作一次审批，不授权持久策略。
- Windows 定向 CX06：ROG-9 独立源码与内置 win32-x64 Codex，同一场景通过（exit 0）。artifact `desktop-e2e-20261203084431905-p50820-641a6f3de64215b9`；原工作区未改。
- Android OnePlus 真机：隔离包上传图片、物理 Wi-Fi 断线、恢复同 session 且输入只有一条、强制停止 App 后从原生设备目录进入，真实 Codex 再次识图通过。临时包与配对已移除，输入法、常亮与网络恢复。
- CLI 定向回归 142 项、旧协议回归 125 项、工程测试 28 项、运行时资源与精确审批工程测试 6 项通过。根 typecheck、lint、架构检查与本次文件格式检查通过；lint 仍有仓库已有告警，相关 Hooks 依赖已复核。全仓 fmt:check 未通过（大量未改动文件），未自动格式化无关文件。

完整桌面长链本轮有审批等待或最后续聊超时的失败记录，不记为完整重放通过；诊断回放走通真实批准、拒绝、首轮冷恢复及历史图片读取，新的模型下架边界由上述独立场景验收。未生成或发布新正式安装包。

## Codex 思考强度与菜单一致性（2026-12-04）

Codex 模型入口复用 ModelConfigSelect 的 Composer 菜单、思考强度滑杆和 ghost 按钮；打开与悬停均使用 bg-hover，不使用 bg-accent。Agent 入口同样复用 ghost 按钮。

Codex 目录附带模型支持的 reasoningEfforts 和 defaultReasoningEffort。仅显示目录声明的档位；目录未知时不猜测档位。executionEngine.reasoningEffort 可缺省，缺省沿用 Codex 配置，滑杆显示未指定（—），不把目录默认档位当作已生效选择；显式选择随模型选择一起由草稿 owner 或正式会话 Runtime 持久化，后续 turn/start 传入 effort。切换模型时不兼容的显式档位清除，使用新模型默认值，不改写焚诀的 reasoningLevel。

```mermaid
sequenceDiagram
  participant UI as Composer
  participant Owner as Draft / Session Runtime
  participant Adapter as Codex adapter
  UI->>Owner: executionEngine(modelId, reasoningEffort)
  Owner-->>UI: 草稿更新 / CAS ACK 与权威投影
  Owner->>Adapter: 下一轮选择（冷恢复读取相同持久记录）
  Adapter->>Adapter: turn/start(effort)
```

CX01 覆盖草稿和正式会话滑杆改选、刷新后保留、切模型与菜单按钮打开态底色；CLI 回归覆盖目录档位映射、持久恢复和实际请求 effort（缺省时不覆盖 Codex 配置）。保持运行中禁用、owner/lease 和原 CAS admission；桌面 continuous 与手机 replayable 传递相同配置，不改变交付语义。

冷恢复目录补发：Host 的既有 WorkspaceIngestState 保存同代 workspace-config 最近已应用的派生事件；onDynamicWorkspaceEvent 先登记监听，再同步补发该最新配置，禁止回放历史任务终态。runtime 换代或不可用时清除，按 workspaceIdentity 隔离，不触发 Agent 激活。桌面 continuous 与远端 replayable 均在同一摄入 owner 完成 logical frame 后补发，迟到旧代帧沿用原有拦截。UI 仍只写原 workspace Zustand 投影，不创建第二目录 owner。

```mermaid
sequenceDiagram
  participant CLI as CLI workspace-config
  participant Host as Host WorkspaceIngestState
  participant UI as Composer hook
  CLI->>Host: 最新 logical frame
  Host->>Host: 原子应用水位与派生配置事件
  UI->>Host: 晚订阅（刷新/恢复）
  Host-->>UI: 登记监听后补发同代最新配置
```

滑杆每次键盘/指针手势最多提交一次末尾补偿：onChange 已提交时，keyup/pointerup 不再读取可能仍旧的受控投影重复提交。只有没有 change 的首档选择才由手势结束补交，不等待超时、不创建第二份选中事实。CX01 的 End 选择必须在 ACK 和刷新后保持最高档。

## 原生选型失效后的切回

已持久化会话切向焚诀时，由目标 Host 依次使用有效的当前绑定、持久记录、配置默认；都没有时按目录顺序选择首个供应商的首个可用模型，沿用现有默认档位。切换直接完成，不显示补选弹窗。没有可用模型则提示先配置模型并保留 Codex。切向 Codex 和调整其模型、档位只要求 Codex 自身可执行。

会话配置仍由 Runtime 持有。命令沿用会话 FIFO、模型配置串行边界和 idle-only foreground lease。SessionStore 同一事务更新原生选型、引擎和命令提交事实。自动选择也在成功回执中记录实际应用的完整模型，ACK 丢失后可按原 commandId 冷重试。桌面 continuous 和手机 replayable 接收相同权威配置。Composer 采用同一快照中的原生选型，保留正文和其他草稿字段。显式协议选型保留严格校验，旧 Host 不支持自动恢复时显示实际拒绝，界面不先行切换。

CX06 验证失效记录后直接切回、空目录提示、冷恢复及新模型续聊，并覆盖手机直切与重连。事务和幂等回归继续保留。详见[恢复方案](./Codex切回焚诀的模型恢复方案.md)。

## 跨模型与跨引擎续接（2026-12-22）

同一焚诀会话保留自己的 Codex 绑定。模型和思考强度属于回合参数。离开 Codex 时保留绑定，其他引擎只向原会话历史追加消息。Runtime 独占绑定和历史水位，适配器复用已有消息投影、附件校验和工具配对。无需新增 UI 或 Host 状态。

```text
SessionStore clean → Runtime 验证前缀与运行环境 → adapter resume(model)
→ Runtime dirty → adapter inject_items(未覆盖历史) → turn/start(model, effort, 当前输入)
→ 会话持久化成功 → Runtime clean 并推进水位
adapter resume 遇到写入冲突或未知异常 → 既有回合失败事件 → 保留原 clean 与水位
```

无新增历史时跳过注入。压缩通过显式 `compactBoundary` 将摘要及保留内容补入已有 thread；普通前缀改写、导入/rewind、权限或工作区变化沿用 fresh 路径。注入或执行失败保留 dirty，不重试工具。验收覆盖同模型、多次换模、档位变化、compact 后续接、离开后直接返回或携带中间消息返回、冷恢复、新会话隔离与异常回退。旧版含模型的指纹首次升级可能重建一次。
