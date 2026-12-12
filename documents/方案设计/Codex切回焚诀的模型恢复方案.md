# Codex 切回焚诀的模型恢复方案

> 2026-12-12 · 已实现并通过 macOS 桌面与手机 Web 远控隔离回放，验证记录见末节。现有产品规则见 [Codex 会话内双向切换方案](./Codex会话内双向切换方案.md)。

## 复审结论

本次会话的持久化引擎仍是 Codex，保存的焚诀原生选型在冷恢复时被 Registry 判定为 `model-not-found`。Runtime 保留已保存的选型意图，清空可执行绑定。随后只要该 Runtime 收到当前版本的 `switchExecutionEngine`，就会在检查任务是否空闲之前因缺少绑定而拒绝。与此同时，Composer 在 Codex 活动时锁定普通原生模型控件，会话因此缺少从现有界面重新绑定有效模型并切回的路径。

此前根据截图里的「已工作 1 分 23 秒」断定切换发生于任务运行中，证据不足。该时长对应历史第 26 轮，点击时间和点击时的 Runtime 状态仍未知。日志另有缺少原生绑定的网关拒绝，与目标会话恢复时间紧邻，但该网关记录没有会话 ID、命令 ID 或目标引擎，无法逐条绑定到截图中的点击。

| 证据 | 确认范围 |
| --- | --- |
| 只读会话库中的 `runtime/model_selection` 与 `runtime/execution_engine` | 原生 Provider/模型/档位仍有保存值，活动引擎为 Codex。历史 `last_outcome=completed` 只描述已记录的回合结果。 |
| 12 月 11 日 14:37:36 的 `turn.completed`，耗时 83,490 ms | 对应截图里的历史回复。 |
| 12 月 11 日 20:14:27 至 12 月 12 日 18:40:52 的 `session.model_selection.restore_unbound` | 目标会话多次在冷恢复时未绑定，原因码为 `model-not-found`。时间为北京时间。 |
| 12 月 12 日 18:40:52 目标会话恢复完成，18:40:57、18:41:16 网关记录 `Configure a native model before switching execution engines` | 确认这一守卫在实际切换请求中触发过，与目标会话恢复紧接。缺少逐请求关联。 |
| [恢复逻辑](../../apps/zcode-cli/packages/bootstrap/src/app/create-app.ts#L696)、[命令处理](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/handlers/model-config.ts#L265)、[运行时守卫](../../apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts#L207)、[Composer 锁定](../../packages/ui/src/v4/ConversationComposer.tsx#L2824) | 原生绑定检查对所有切换方向生效，且先于空闲守卫。UI 的 `canStop` 不能覆盖 Runtime 对排队输入、后台任务和独占 lease 的全部判断。 |

双向切换由焚诀提交 `433db70d` 引入，早于官方 4.2.0 合并提交 `9b4777ae`。当前证据未定位该缺陷的首次引入提交，也未证明 UI 存在运行中仍可点击的竞态。

12 月 11 日 14:20:27 的压缩请求使用的是 Codex 适配模型。流式摘要先因历史附件原件不可用而失败，随后回退到非流式请求，触发适配器的流式执行约束。主回合随后完成。该日志支持这一次压缩失败的因果链，压缩处理留在原有专项中调查。

## 当前产品规则（2026-12-12：去掉恢复弹窗）

用户在原 Agent 选择器点击「焚诀 Agent」后直接提交切换，不再显示模型补选弹窗。选择由目标 Host 的 Session Facade 在 Runtime 独占 lease 内准备，Renderer 不维护恢复选择状态。

- 显式完整选型（兼容已有协议调用方）必须严格验证，非法时拒绝，不自动替换。
- 普通切回依次使用：有效的当前原生绑定、有效的持久原生记录、有效的目标 Host 配置默认模型；没有有效记录或默认时，按 Registry 顺序取第一个可见普通供应商的第一个可用模型。跳过隐藏、Highspeed、空供应商和无法补齐合法档位的模型。
- 已有完整选型保留档位；自动选择新模型沿用现有默认档位规则。切回后可在输入框原有模型选择器调整。
- 没有可用模型时返回 `engine.nativeSelectionRequired`，提示先配置模型并保留 Codex。Provider 准备期间目录变化、任务占用或 CAS 冲突时拒绝本次切换，不继续尝试其他模型掩盖失败。
- Runtime 继续作为唯一配置提交者，原子保存原生模型、引擎与命令事实。保留 owner/lease、revision、幂等、提交后投影恢复和旧协议字段。目标 Host Registry 是唯一目录源，不读取客户端本机目录。

```mermaid
sequenceDiagram
    participant UI as 桌面 continuous / 手机 replayable
    participant Host as 目标 Host / V4
    participant RT as Session Runtime
    participant Store as SQLite
    UI->>Host: switchExecutionEngine(zcode)，当前 revision
    Host->>RT: CommandInbox / config barrier / owner 路由
    RT->>Host: lease 内准备有效记录 → 默认 → 首个可用模型
    alt 无可用模型或准备失败
        Host-->>UI: 失败回执，保留 Codex
    else 准备成功且最终守卫通过
        RT->>Store: 同事务保存选型、引擎、commandId 回执
        RT-->>UI: 权威配置（桌面连续事件 / 手机快照与补帧）
    end
```

验收：有效原选择优先；失效或无记录时默认优先；默认失效时首个供应商首个模型；空目录无弹窗且 Codex 不变；准备中 Registry 变化拒绝；忙碌与事务回滚保留旧态；桌面直接切回后冷恢复并用新模型续聊；手机直接切回、断线重连与新模型续聊。以下历史补选弹窗验证只代表上一版本，不作为当前交互验收。

## 施工验证

- Runtime 9 项、SQLite session store 64 项、V4 gateway、选型恢复与 Session Facade 共 127 项通过。Session Facade 另有 1 条既有的关闭超时用例，在同步基线 `b8a6d6b7` 的源码及原用例上复现 5 秒超时。定向回归覆盖配置写入失败回滚、提交后投影丢失、原生绑定缺失时调整 Codex 档位、准备期间任务进入队列、命令查询与重复回执。相同 Host 发布的桌面增量、手机断线后的增量补帧和初始快照均读取同一完整配置。
- macOS 桌面 CX01/CX06 候选回放 1/1 通过，产物 `packages/desktop/.e2e-artifacts/desktop-e2e-20261212115333311-p30767-22c8c6b481b27c0e`。验证撤下旧 Provider 后冷恢复、取消保留 Codex、补选后切回、同会话冷重启和新模型实际请求。
- 设备实装与物理网络断线尚未执行。候选仍在 `manual-review/pending`。

### 旧 Host 返回缺少选型的成功 ACK

macOS 隔离桌面回放 1/1 通过，退出码 0。用例在 Renderer 的 Host RPC 边界捕获实际补选请求，重放旧 Host 忽略 `nativeModelSelection` 时的 `accepted` 回执。回执匹配同一 `commandId`，缺少 `result`，且回放未推送配置增量。客户端显示「目标设备未确认已应用所选模型，请检查会话配置。」，补选弹窗保持打开，同一会话仍显示 Codex。撤去注入后，从同一弹窗重试，当前 Host 应用选型，冷重启后同一会话使用所选模型续聊。

此弹窗专用注入入口随直接切回交互移除，以下仅保留历史证据。产物目录为 `packages/desktop/.e2e-artifacts/desktop-e2e-20261212135130289-p78124-3c65e4b8da1b34e1/`，含 `summary.md`、`cx06-legacy-host-ack.json` 和 `cx06-legacy-host-ack.png`。

### 撤下原生 Provider 后继续 Codex

[V4 冷恢复集成回归](../../apps/zcode-cli/packages/bootstrap/tests/v4-cold-resume.test.ts) 先在隔离 SQLite 中打开已有历史的 Codex 会话，确认原生模型绑定有效。关闭 Server 和 Runtime 后从 Registry 撤下原生 Provider，再用同一数据库重建 Server。冷订阅确认原生执行绑定为空，Codex 初始配置为 `gpt-fixture / medium`。V4 `switchExecutionEngine` 返回 `accepted`，发送前的权威快照和 SQLite 引擎条目均已记录 `gpt-fixture-updated / high`。

V4 `sendText` 通过生产 Codex adapter 启动本地协议回放子进程。子进程收到一次 `thread/start`（模型 `gpt-fixture-updated`）和一次 `turn/start`（`high` 档位和本轮原文），返回 `CX06_CODEX_COLD_CONTINUED`。同一会话的 V4 快照显示该回复，SQLite 保存了由 `codex-engine` 使用新模型完成的 assistant 消息。回复后的权威快照和 SQLite 引擎条目仍是新配置，原生选型条目的数据和时间戳均保留。定向回归 1/1 通过，完整冷恢复测试文件 128/128 通过。

复现命令为 `ZCODE_DATA_BASE_DIR="$(mktemp -d)" pnpm --filter @zcode/bootstrap exec vitest run tests/v4-cold-resume.test.ts -t 'V4 更新 Codex'`。

### 首次 ACK 丢失后的冷重试

[V4 与 SQLite 集成回归](../../apps/zcode-cli/packages/bootstrap/tests/v4-cold-resume.test.ts) 使用隔离数据库和真实 V4 Server、Runtime、命令执行器。首次提交补选后丢弃响应，关闭旧实例及数据库连接，在同一测试进程中启动全新 Server 并原样重发同一 `commandId`。新 Server 尚未创建会话 Runtime 即从持久回执返回 `duplicate`，回执保留 `zcode` 引擎、`glm / glm-4.6` 和 `deep` 档位。随后冷订阅也恢复该配置。

SQLite 中引擎、原生选型和配置回执各一条。重试与冷订阅均未调用单条或事务写入入口，三个条目的 ID、数据和时间戳逐项一致。完整冷恢复测试文件 127/127 通过。

复现命令为 `ZCODE_DATA_BASE_DIR="$(mktemp -d)" pnpm --filter @zcode/bootstrap exec vitest run tests/v4-cold-resume.test.ts -t '首次 ACK 丢失'`。

### 后台任务占用时拒绝补选

[Runtime 定向回归](../../apps/zcode-cli/packages/core/tests/execution-engine-persistence.test.ts) 11/11 通过。通过真实 RuntimeTaskRegistry 登记同一会话的运行中后台 Workflow，覆盖提交前已占用与准备原生选型期间开始占用两种时序，前台和队列均无工作。两次切回均返回 `engine.sessionBusy`。Runtime 仍持有原 Codex 配置与原生选型，SessionStore 测试夹具的引擎与原生模型条目逐项一致。两次均未构造成功回执、发起配置事务或发布配置事件。

复现命令为 `ZCODE_DATA_BASE_DIR="$(mktemp -d)" pnpm --filter @zcode/core exec vitest run tests/execution-engine-persistence.test.ts --reporter=verbose`。

### 手机 Web 远控回放

`FENJUE_E2E_CODEX_MOBILE_RECOVERY=1` 启用同一候选的手机分支，沿用 case-local Provider fixture。macOS 上以隔离 Electron Host、测试 relay 和 390px 手机 Chrome 回放通过 1/1，退出码 0。手机打开同一工作区和会话，选择仅目标 Host 配有的 `engine-recovery-provider / engine-recovery-model`。桌面确认选型生效后主动关闭 relay WebSocket，连接数从 1 增至 2。自动重连后同一会话仍显示焚诀引擎和历史，手机成功续聊。目标 Host SQLite 的 `model_usage` 记录与补选一致。

产物目录 `packages/desktop/.e2e-artifacts/desktop-e2e-20261212120206292-p36917-4cf4240f82f3e188/`，含 `summary.md`、`cx06-mobile-recovery.json` 和 `cx06-mobile-recovery.png`。

### 零个可用原生模型的回放

组合回放 1/1 通过，退出码 0。冷启动后隔离 Host 的 Registry 就绪日志记录 `providerCount: 0`，同一会话点击切回焚诀，收到 `failed / engine.nativeSelectionRequired`。弹窗显示「目标设备暂无可用模型，请先配置模型。」，确认按钮禁用。桌面权威投影仍为 `codex`，只读比对 SQLite 的 `runtime/execution_engine`，确认切换前后的配置与更新时间一致。取消后保留 Codex。随后补入合成 Provider，同一次回放继续通过手机 Web 补选、重连及新模型续聊。

重放 CX01/CX06 时同时设置 `FENJUE_E2E_CODEX_EMPTY_CATALOG=1` 和 `FENJUE_E2E_CODEX_MOBILE_RECOVERY=1`。后者启用现有本地测试登录，避免冷启动时无模型的未登录实例停在登录页。将 `config/provider/zcode-builtin.json` 复制到新临时目录，在副本中置空 `config.providerConfigRules` 的 `providerRules` 和 `templateRules`，保留模型规则并通过 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 指向该副本。测试在建立历史后移除隔离实例内的全部个人 Provider，继续使用 common 和 CX01/CX06 的 case-local replay fixture。

产物目录 `packages/desktop/.e2e-artifacts/desktop-e2e-20261212123109057-p60672-43099c58cf0f60d1/`，含 `summary.md`、`cx06-empty-catalog.json`、`cx06-empty-catalog.png` 和 `cx06-mobile-recovery.json`。

## 无弹窗直接切回验证

- 自动选模定向回归 8/8，通过有效当前记录、持久记录、Host 默认、首个模型、无效记录与默认、隐藏及空供应商、空目录、显式非法选择和准备期间 Registry 变化。与现有 model selection 回归组合 11/11 通过。
- V4 网关 116 项、完整冷恢复 129 项通过。自动及显式选择均覆盖首次 ACK 丢失后关闭真实 SQLite、重建 Server 并用同一 commandId 重试；自动分支选择夹具目录第一模型 `glm-4-air / medium`，回执、SQLite 和冷订阅一致且无重复写入。并行构建期间完整文件曾有三条超时，独立复跑在原阈值下 129/129 通过，没有放宽断言。
- 桌面隔离回放 1/1 通过：`packages/desktop/.e2e-artifacts/desktop-e2e-20261212-151953-213`。空目录显示提示、无弹窗、Codex 与 SQLite 不变；补入合成供应商后直接切回、冷重启、同会话使用新模型续聊。
- 手机 Web 隔离回放 1/1 通过：`packages/desktop/.e2e-artifacts/desktop-e2e-20261212-151748-335`。390px 浏览器直接切回，无恢复弹窗，relay 连接数 1 → 2 后续聊完成。`model_usage` 确认目标 Host 使用 `engine-recovery-provider / engine-recovery-model`。已查看截图。
- 复现桌面分支：沿用 CX01/CX06 隔离回放，启用 `FENJUE_E2E_CODEX_EMPTY_CATALOG=1 FENJUE_E2E_CODEX_MOBILE_RECOVERY=1 FENJUE_E2E_CODEX_DESKTOP_RECOVERY=1`；手机分支不设置最后一个开关。空 builtin 副本和 case-local replay fixture 沿用上述空目录准备方式。
- 根 `pnpm typecheck`、Bootstrap 与 E2E 类型检查、`pnpm lint`、架构检查和差分空白检查通过。Lint 为 1449 个已有告警、0 错误；已复核本次切换回调的 Hooks 依赖，无新增诊断。fixture check 通过，仍有真实 Codex 分支既有 marker 未匹配警告。
- Session Facade 全文件复跑为 15 通过、1 失败：既有 `timeout reports failure but retains store until the actual owner drain completes` 仍在 5 秒超时；本次选模相关 11 项均通过，未改关闭流程或超时断言。
- 本轮未生成或发布新安装包，未提交代码；候选仍为 manual-review/pending，未做新版本实体设备安装验收。
