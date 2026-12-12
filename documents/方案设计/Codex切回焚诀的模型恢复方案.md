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

## 推荐方案

用户在原 Agent 选择器点「焚诀 Agent」时，优先使用当前 Host Registry 验证通过的原生选型。若已保存选型失效，保持 Codex 可用，在此次切换流程中调用已有原生模型选择组件。用户确认有效 Provider、模型和所需档位后，一次提交选型与引擎切换。取消、目录为空、选型验证失败或提交前冲突时，继续显示当前权威配置。

| 场景 | Host / Runtime 行为 |
| --- | --- |
| 切向焚诀，保存的选型仍有效 | 复用该选型。若 Runtime 尚未绑定，按完整选型重新绑定。 |
| 切向焚诀，选型失效或缺失 | 返回可恢复原因码。提交替代选型时，重新校验其当前 Registry 归属、Provider 准备状态、模型及档位。目录为空时提示先配置可用模型。 |
| 切向 Codex 或调整 Codex 模型、档位 | 校验目标 Codex 运行时和选型。闲置的原生绑定无需就绪。原生保存值保留；Codex 的模型 ID 只写入 Codex 配置。 |
| 前台运行、排队、后台任务、owner/lease 冲突或 revision 过期 | 继续由目标 Runtime 和现有 V4 admission 裁决。保留状态并反馈实际拒绝原因。 |

单纯加回旧 ID 依赖实际路由、档位和 Registry 重新就绪，只能作为经验证后的临时恢复手段。自动按同名模型替换可能改变 Provider 路由。先切到焚诀再要求选模型会让会话进入已切换但无法发送的状态。仅改 toast 能解释失败，恢复流程仍缺一步。

## 接口、状态所有者和提交顺序

- 保留 V4 `switchExecutionEngine` 入口和已有引擎选型字段。提议为切向焚诀的请求增加可选的完整原生 `ModelSelection`，由命令 schema 严格校验。兼容缺省字段的现有客户端；实现前验证新客户端访问旧 Host 时收到明确结果，避免旧 Host 丢弃补选字段后被客户端误认成恢复成功。
- Renderer 只持有恢复选择过程中的临时输入。已生效状态以目标会话 snapshot 为准。Host 沿用现有会话路由和 Registry；模型目录、校验、写入使用同一 Host 和会话身份，远程链路延续 `workspaceIdentity` 与 `remoteSessionId`。
- Runtime 是配置提交的所有者。沿用 config barrier 与 CAS，和常规模型配置写入使用同一会话串行边界，在独占 foreground promotion lease 内完成最终守卫及提交。抽取或复用已有完整选型校验流程。`app.setModel` 与 `setExecutionEngine` 目前各自更新状态，直接顺序调用会留下半次修改。
- 持久会话的原生选择与引擎条目须有同一次 durable commit。现有 [Store 单条写入接口](../../apps/zcode-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts#L838) 无法提供此保证。提议在 Store port 增加会话配置的事务写入能力，沿用现有 entry 和恢复格式。草稿只在同一会话内更新内存，由现有首发持久化流程落库。
- 投影需要一次发布完整的新配置。现有 [`ModelSelected` reducer](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/product-projection.ts#L5997) 需要 `modelSelection`。切向焚诀可在同一次配置事件中发布已校验选型和引擎。Codex 配置变化需支持缺少原生绑定的事件形态，并延续协议、实时投影和重放的兼容性。禁止伪造原生选型以满足 schema。
- 首版实现门槛是明确提交点、幂等键和投影恢复合同。提交前失败保留旧配置。提交后发布、ACK 丢失或进程退出时，使用已提交配置及同一命令事实恢复或重新物化权威投影，避免重复写入和把已提交结果当作未提交。实现前核对现有命令回执、冷合并与 replay 能否覆盖这个窗口。若回执与配置目前不能一起确认，应在同一事务写入可关联命令的提交事实，并验证重放。

```mermaid
sequenceDiagram
    participant UI as Composer
    participant Host as 目标 Host / V4
    participant RT as Session Runtime
    participant Store as 会话存储
    UI->>Host: switchExecutionEngine + 会话 revision
    Host->>RT: 当前 owner 路由、串行化及最终守卫
    alt 切向焚诀且缺少有效选型
        RT-->>UI: 结构化 ACK，当前引擎仍为 Codex
        Note over UI: 用户选定有效原生模型
        UI->>Host: 重取当前 revision，提交引擎与完整选型
        Host->>RT: 重新校验及获取独占 lease
    end
    RT->>Store: 持久会话事务提交配置及可恢复的命令事实
    RT-->>Host: 更新 Runtime 事实并发布配置投影
    Host-->>UI: ACK 与权威 snapshot
```

## 错误反馈与验收

已有 [V4 网关](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/v4-gateway.ts#L2889) 能将领域 `reasonCode` 放入 ACK。为原生选择缺失、提交选择无效、会话忙碌、Codex 不可用、操作冲突分别返回稳定原因码，UI 映射为本地化文案；未知错误使用通用提示，技术详情保留在诊断侧。诊断记录命令名、命令 ID、会话 ID、目标引擎种类和拒绝码，方便关联截图和单次请求。

实施先更新双向切换规格及 [现有桌面 E2E](../../packages/desktop/test/e2e/conversation-session/models/manual-review/pending/conversation-session-codex-engine-switch.test.ts)。验收使用隔离数据根和合成 Provider，在不触碰真实会话的条件下记录命令、ACK、配置投影及冷恢复结果。

| 验收场景 | 预期 |
| --- | --- |
| 正常双向切换、Codex 模型与档位切换、草稿首发 | 保持既有语义与同一会话历史。草稿切换期间不创建正式任务。 |
| 移除闲置原生选型后冷启动 | Codex 仍可发送和调整自身配置。点击切回先得到明确原因；取消和目录为空时保留 Codex。 |
| 选择有效模型切回，再次冷启动并续聊 | 最终配置同时包含焚诀引擎和所选原生模型。下一轮确实由目标模型执行。 |
| 旧 Host 忽略补选字段并返回缺少完整选型的 accepted | 明确提示目标设备未确认所选模型。当前权威配置仍从 Host 投影读取。 |
| 选择期间 Registry 变化、任务入队、后台占用、stale revision、重复命令 | 校验以提交时事实为准。确定性拒绝保留原配置，重复请求不会重复提交。 |
| 提交前写入失败、提交后投影或 ACK 中断 | 持久配置只出现完整旧态或完整新态。重试可查明结果；冷启动和重连由权威配置收敛。 |
| 桌面 `desktop-continuous` 与手机 `web-remote-replayable` | 桌面连续投影与手机断线重放分别验收。跨端指向同一 Host/会话，且不会读本机替代目录。 |

原始故障只读复核见上文。截图对应点击仍缺关联 ACK。


## 施工验证

- Runtime 9 项、SQLite session store 64 项、V4 gateway、选型恢复与 Session Facade 共 127 项通过。Session Facade 另有 1 条既有的关闭超时用例，在同步基线 `b8a6d6b7` 的源码及原用例上复现 5 秒超时。定向回归覆盖配置写入失败回滚、提交后投影丢失、原生绑定缺失时调整 Codex 档位、准备期间任务进入队列、命令查询与重复回执。相同 Host 发布的桌面增量、手机断线后的增量补帧和初始快照均读取同一完整配置。
- macOS 桌面 CX01/CX06 候选回放 1/1 通过，产物 `packages/desktop/.e2e-artifacts/desktop-e2e-20261212115333311-p30767-22c8c6b481b27c0e`。验证撤下旧 Provider 后冷恢复、取消保留 Codex、补选后切回、同会话冷重启和新模型实际请求。
- 设备实装与物理网络断线尚未执行。候选仍在 `manual-review/pending`。

### 旧 Host 返回缺少选型的成功 ACK

macOS 隔离桌面回放 1/1 通过，退出码 0。用例在 Renderer 的 Host RPC 边界捕获实际补选请求，重放旧 Host 忽略 `nativeModelSelection` 时的 `accepted` 回执。回执匹配同一 `commandId`，缺少 `result`，且回放未推送配置增量。客户端显示「目标设备未确认已应用所选模型，请检查会话配置。」，补选弹窗保持打开，同一会话仍显示 Codex。撤去注入后，从同一弹窗重试，当前 Host 应用选型，冷重启后同一会话使用所选模型续聊。

在标准 CX01/CX06 隔离桌面回放命令上增加 `FENJUE_E2E_CODEX_LEGACY_ACK=1` 可复现。产物目录为 `packages/desktop/.e2e-artifacts/desktop-e2e-20261212135130289-p78124-3c65e4b8da1b34e1/`，含 `summary.md`、`cx06-legacy-host-ack.json` 和 `cx06-legacy-host-ack.png`。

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
