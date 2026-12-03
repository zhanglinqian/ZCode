# Codex 执行引擎与结构化上下文

本功能在同一 SessionStore/CommandInbox 内切换 executionEngine，不增加独立业务队列。完整产品规则、所有者/事件顺序、V4 合同和当前验收见根目录 `documents/方案设计/Codex会话内双向切换方案.md`。

## 配置与执行边界

`ZCODE_CODEX_BIN` 是可选的目标端 Codex CLI 可执行文件路径，优先于 PATH 中的 `codex`。只在 bootstrap 的 codex-engine adapter 读取，不接受 shell 命令片段；不包含凭据。空值回到 PATH；路径不存在或不可执行时，将 spawn 错误沿当前回合传播，不自动安装或切回别的引擎。Windows exe 直接启动；npm cmd/bat 仅对入口路径加引号后经 shell。测试覆盖 POSIX shebang、Windows cmd、含空格的真实 Windows exe 与初始化取消。

executionEngine 会话配置只选择引擎和 Codex 模型 ID，普通 API ModelSelection 保留以便切回。运行中、排队或后台任务存在时拒绝切换，独占 lease 防止输入交错。恢复从 runtime/execution_engine entry 读取同一选择。原始文本和已结算工具通过正式 DTO 原子追加；不支持内容明确拒绝。

## 外部工具与审批

Codex 在其进程内执行工具，providerExecuted 事件仅进入焚诀的既有持久化/投影，不经本机 native 工具执行器二次执行。真实审批先登记 broker，再通过 runtime appendEvent 发布 PermissionRequested，按当前 trace/turn 和原 tool ID 关联，随后发布 PermissionResolved。每次请求 ID 唯一，禁止跨轮复用 RPC ID。未知交互或缺少生命周期发布端口时拒绝升级。

取消优先 turn/interrupt；初始化取消直接结束副本。结束后等待进程退出，Windows 收口本轮进程树，不在未知执行状态下自动重试。Codex 运行 mode 对应沙箱与用户审批；不改变 native 工具 schema、执行权限或 hooks。

## 验证

CLI bootstrap 两份定向 Vitest 文件覆盖 6 项；桌面候选 CX01/CX02/CX04 验证真实审批、同会话切换、冷重启与续聊；Android CX03 在独立真机包物理断网后恢复同 session/引擎并真实续聊。源码入口与命令见根目录 scripts/codex-context/README.md。未支持的附件、自动安装发现和长上下文覆盖 UI 不宣称可用。
