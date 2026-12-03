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
 Runtime->>Codex: 新 thread + 角色化历史 + turn/start
 Codex-->>Runtime: 文本 / providerExecuted 工具 / 审批
 Runtime->>Store: 既有消息与工具持久化
 Codex-->>Runtime: 结束；等待子进程退出
 Runtime-->>UI: 同一时间线与完成状态
```

唯一业务事实源是 SessionStore；CommandInbox 保留输入所有权。Main、中枢殿和 Renderer 不新增执行队列。Codex thread 是当前回合的执行副本，不是另一份任务状态所有者。每轮从当前模型可见历史重建副本，因此重启不依赖尚存的 Codex 子进程。

切换独占 foreground promotion lease，运行中/排队输入/后台任务拒绝。进程退出后才释放回合，复用现有 stale run、workspaceIdentity、remoteSessionId 和 owner/lease 路由，不新增第二套 epoch。desktop-continuous 与 web-remote-replayable 沿用已有 V4 投影，后者尚未取得本功能的恢复验收证据。

## 结构化上下文追加接口

bootstrap 的 `importEngineContext` 接收严格 DTO：version=1、source=codex/zcode、batchId、expectedLastMessageId，以及 user/assistant 文本和 assistant 已结算工具调用/结果。user 不能携带工具，附件等未知字段拒绝。保留来源，不伪造模型身份，不携带凭据。

SQLite `commitMessageBundle.contextImport` 在同一事务内校验历史尾部、消息所属 session、命名空间和批次哈希，再写消息/parts/批次标记。相同批次同哈希幂等成功；异哈希或尾部冲突拒绝。导入历史不执行工具。

App 公开方法持有 idle 独占 lease 调用追加，再从 Store 恢复 runtime。提交成功而恢复失败时阻止后续模型生成，不能继续使用旧内存历史。普通引擎切换无需把整份时间线重复追加：两个引擎已经共享同一 Store。

## 执行适配与安全边界

使用 Codex CLI `app-server` stdio JSON-RPC，不解析交互终端。CLI 从目标电脑 PATH 解析 `codex`，可用 ZCODE_CODEX_BIN 指定路径。凭据仍由目标端 Codex 管理，不通过配对链路复制。当前实测 CLI 0.171.0-alpha.13.2；正式发行前仍需固定受支持版本与安装发现流程。

历史 user/assistant/system 按 user/assistant/developer 导入，工具保留 function_call/function_call_output 配对，不提升为指令。历史调用 ID 稳定哈希到协议长度限制，名称超限保留原名元数据。新用户输入通过 turn/start 发送。

Codex 自行执行工具，结果标记 providerExecuted，焚诀不能二次执行。命令/文件审批进入当前会话 permission broker；未知交互拒绝。plan 使用只读并拒绝升级；yolo 继承用户完整访问选择；其他模式只读沙箱，操作升级需请求审批。非流式入口拒绝执行，防止执行后丢失工具记录。取消结束执行副本，包括初始化阶段；不对失败的外部工具回合进行焚诀通用自动重试。

## 桌面交互

会话顶部提供执行引擎选择和 Codex 模型 ID；仅已建立的可写会话展示。使用 V4 switchExecutionEngine CAS 命令及既有 config barrier，配置以权威投影为准；失败显示提示，不乐观切换。data-testid：execution-engine-select、execution-engine-model。

CX01 候选维护在 conversation-session/models/manual-review/pending；验收同一 session 双向选择、历史不变、renderer 重开恢复。模型真实语义由独立 CLI 探针补足。

## 已执行验收

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| Codex 注入历史后真实模型续聊 | 通过 | live-result.json：代号、颜色、工具构建号 |
| Codex App Server 重启恢复 | 通过 | verify-live.py 新进程 thread/resume 后真实回复 |
| 正式结构化接口 → SQLite → 新焚诀进程真实续聊 | 通过 | native-reverse-live.log，三个事实准确 |
| 同一 session 焚诀→Codex→焚诀→Codex | 通过 | roundtrip-tools-output.log，四个事实和 Codex 临时生成的桥接事实准确 |
| Codex 实际只读命令结果供焚诀续聊 | 通过 | 统一 Store 持久化工具；焚诀正确回答 BRIDGE-TOOL-4826 |
| 焚诀进程重启后恢复活动 Codex 引擎 | 通过 | integrated-restart.log，桥接事实与其他事实准确 |
| 桌面 CX01 选择/renderer 恢复/切回/历史保持 | 通过 | packages/desktop/.e2e-artifacts/desktop-e2e-20261202174701491-p63442-ddb3d79b476df375，1 passing |
| CLI 导入和协议工程回归 | 通过 | 6 项：幂等/冲突/严格内容、长 ID 配对、工具结果、初始化取消 |

真实模型仅使用 `/tmp/fenjue-codex-research` 合成会话，证据在该目录。持久可复跑入口在 `scripts/codex-context/README.md`。不将临时日志视为跨平台发布证明。

首版边界：Windows 当前验证使用 ZCODE_CODEX_BIN 指向已安装并登录的 Codex exe，自动安装/发现未实现；附件扩展与长上下文覆盖范围显示尚未实现。未实现项不能记为可用。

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
