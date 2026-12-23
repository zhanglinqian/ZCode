# 当前会话累计实际 Token 消耗（规划与验收）

状态：首版已随 mac 预览版 `4.2.7-a.17` 发布。首帧显示与重连续传修复已通过协议层验收，桌面与手机端到端验收待完成。计量口径见 §1/§3，首帧交付规则见 §8。

## 1. 功能与边界

用户确认：每次真实模型请求的完整消耗累计。第一轮 10K、第二轮 12K（含重复上下文），显示 22K；计入当前会话直接派生的主对话、Subagent（含多层）、自动/手动压缩、后台模型调用及其他会话归属明确的真实模型请求。不计算独立会话或全局任务的消耗。Fork/编辑分支的新会话是独立计量主体；复制历史 transcript 不复制源会话的消费，区分派生执行与用户拥有的独立会话。

推荐界面：聊天输入框下方工具栏独立展示 `22K 词元`（英文界面 `22K tokens`）；短标签紧凑展示，鼠标悬浮/键盘 focus/触摸查看精确总数及输入、输出、缓存命中/写入和其他必要明细。与 context window 圈、套餐额度、应用全局统计分离；模型锁定期间仍可看见累计指标。新会话无请求可显示 0，旧会话事实不全时标记已记录用量/未知，不能把缺失伪装为 0。响应流中仅在收到可确认请求用量后更新，不估算正在生成的 Token。不在本轮定义货币成本或积分。

改动层：presentation、authority/persistence、recovery，非模型选择或请求准入；无用户提交命令、草稿、默认继承副作用。

## 2. Impact Brief：已核对现有代码

| 优先级 | 事实与源码 | 影响 |
|---|---|---|
| must-inspect | `packages/ui/src/v4/SessionPane.tsx` → `V4ComposerToolbar.tsx` → `ChatContextUsage` | toolbar 现有 taskUsage 只读取 `usage.contextWindow`；新增独立累计展示与测试锚点，复用 `tokenNumberFormat.ts` 和 i18n；不要塞进现有上下文水位计算。 |
| must-inspect | `packages/shared/src/zcode-protocol-v4/snapshot.ts` → `sessionUsageStateSchema` | 现有 `cumulative` 字段是四项数值；核实所有消费者，优先 additive 新增明确的 sessionActualUsage 事实而非静默改变其原语义。 |
| must-inspect | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/product-projection.ts` → `onModelComplete`/`seedUsage` | 当前只对 main_turn 更新累计 (非主轮提前返回)；seed 受 context 水位守卫，不能直接作为所有实际消费及 cold restore 权威。保留 contextWindow 边界。 |
| must-inspect | `apps/zcode-cli/packages/adapters/src/storage/session-store/repositories/usage.ts`、`apps/zcode-cli/docs/design/v2/usage-observability.md` | `model_usage` 是权威账本，多种 querySource 持久化；`queryTaskUsage` 按 source 扣除旧输入 baseline，不能直接作为本功能总量。新增只读精确聚合，不破坏旧接口。 |
| must-inspect | `apps/zcode-cli/packages/core/src/runtime/methods/usage-observability.ts`、`subagent.ts`、session-store port | 以模型请求/尝试的稳定事实 ID 幂等记账；子 session 事件有独立 ID，以真实的父子执行归属建立聚合关系，不能简单包含所有带 parentSessionId 的会话。 |
| must-inspect | `apps/zcode-cli/packages/bootstrap/src/codex-engine/index.ts` | `thread/tokenUsage/updated` 当前取 `last` 并归一化；验证引擎累计/last 语义、重复通知、内部多次请求和 resume 边界。DSH 当前可见零值 fallback 也需验证可获得性，缺失显式标记。 |
| must-inspect | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/v4-bridge.ts` 的 `getSessionUsageSeed`、`v4-gateway.ts`、`conversation-topic-publisher.ts` | 当前 seed 主要读取 context 水位；实际累计必须独立于窗口是否已知、是否发生 compact；快照恢复后收到新账本事实时发布绝对聚合值，防止 replay double count。 |
| should-inspect | `packages/ui/src/settings/usage-stats/`、`docs/usage-stats-app-coding-plan-split.md` | 全局应用用量、套餐及余额维持独立口径；不修改全局展示。 |

### UI Surface Matrix

| 场景 | 入口/展示 owner | 权威 owner | 默认/校验/动作 | 模式与隔离 |
|---|---|---|---|---|
| 本地桌面会话 | V4ComposerToolbar 独立只读控件 | 对应运行环境 CLI 账本聚合 → V4 snapshot | 新会话 0；缺失/partial 明示；无写动作 | desktop-continuous 绝对累计，切换 session 不串账 |
| 远程及手机会话 | 同一 snapshot 消费与适配 UI | 远端 CLI 权威账本 | 断线显示最后确认数据且可标示未同步，重连恢复 | remote-replayable；workspaceIdentity + sessionId，不从本地统计补远程 |
| Context 及全局设置 | 现有控件保持 | 原各自 owner | 无新提交动作 | 不改变上下文压缩阈值、账户 quota、/usage 口径、模型选择 |

证据层级：上述为当前文件与直接调用者文本核对，非完整 codegraph 深度 2 证明。当前 shell 找不到 codegraph；工作区 freshness 检查因 `.git/FETCH_HEAD` 写权限失败，不能声明远端最新。继续施工前恢复该检查，并验证所有 codegraph seed/callers/impact。

图谱 delta（拟，施工前核验）：新增 `capability.session-actual-usage`（别名“会话累计 Token 消耗”）和 `ui-surface.conversation-session-actual-usage`，连接账本、执行归属、V4 snapshot、toolbar 及 cold recovery；以 must-remain-isolated-from 连接 context window、app usage、plan quota；现有 `capability.app-usage` 未描述独立会话全量口径属于 graph-drift-candidate。未运行图谱 integrity/seed check，不直接改现有 semantic graph。

## 3. 计量合同及施工顺序

1. 一条请求事实只计一次。每条实际输入、输出按 provider 归一化后的总数；`input_tokens` 已含 cache read/write 时不再相加，reasoning 已含 output 时也不相加。复用 canonical normalization；provider total 和 computed total 可不一致，保留原始值/来源，测试适配器选定的可信口径；不做全局费用推断。
2. 同一次请求的重复通知/upsert/断线重放不重复记账；真实重试是新的实际尝试，provider 有用量才计入；失败或取消有已报告用量照计，无报告时标记未确认，不用猜测值。引擎若只有累计计数，校验同一 thread+generation 单调增量，处理 resume 初始 baseline 和切换新 thread；不要把 last 和 total 同时相加。若无法可靠取得所有引擎用量，明确 partial，不宣称精确全量。
3. 按 workspace owner + 当前会话真实执行归属聚合，遍历子执行关系或持久化稳定计量归属 ID；单个事实只有一个主归属，父会话展示子树聚合，子会话自身可查看自身执行范围（不回加父会话账本）。并行/多层 child、后台迟到、恢复和进程重启均可重算。不要靠扫描 UI transcript、标题、当前模型或临时 runtime registry 推断历史归属；不复制 fork 前真实消费，不把独立 fork 的新请求加回原会话。
4. CLI SQLite 执行精确聚合；必要时新增归属字段、索引和迁移，对无法建立可靠归属的历史记录显示 partial。账本 upsert 成功后通知对应聚合 owner，以版本/序号发布绝对快照，防止冷水位先到/迟到 child 覆盖，避免每个 delta 扫全表。Replay 时不重复增量记账。冷热一致，服务端权威；UI 仅格式化。
5. V4 additive 字段示意：`sessionActualUsage: { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, completeness: 'complete' | 'partial' | 'unknown', revision }`（命名实施时对齐现有 schema）；缺少字段的旧服务降级为未知，旧 UI 继续兼容。向前后兼容和差量同步需验证；不借用 `contextWindow` 或现有累计状态的 hydration guard。
6. UI 增加独立 read-only label、精确数字明细、i18n、可访问性与短宽适配；使用现有 token compact formatter，展示值来源不另存 localStorage。设置独立 test ID 供 E2E 断言。无命令写入或 provider 配置修改。

## 4. 状态组合、剪枝与验收矩阵（规划，未运行测试）

确认日志：R1 用户选实际累计 22K；R2 用户选包含会话全部实际消耗。产品固定边界：当前会话、所有真实衍生请求、缓存不双计、独立会话不串账。以下为建议验收用例，不代表既有覆盖。没有业务差异的主题/语言/模型档位组合合并代表测试；账户额度与权限无新联动；错误/取消按有无可靠 usage 分组；desktop 与 remote 两种交付独立验证，不全笛卡尔积。

| Case | Setup / action | Assertions | Evidence layer |
|---|---|---|---|
| STU01 | 新会话，mock 10K→12K 两次真实请求 | 0→10K→22K；上下文指标仍单独反映最近水位 | store + projection + desktop E2E |
| STU02 | 已含缓存的 input、reasoning 已含 output，多个模型 | 依 normalization 精确累加，cache/reasoning 明细不在总量重复相加 | adapter + SQL unit |
| STU03 | 工具链多次 model complete；压缩后下一轮 input 减小 | 每次真实请求计入，压缩前消费不回扣，压缩自身也计入 | runtime + projection + replay |
| STU04 | 有用量失败、retry 成功、无用量取消；通知重放 | 两次实际有用量请求各记一次，未知显式降级，无虚假 0 | adapter + ledger + projection |
| STU05 | 主会话 10K、并行子执行 3K+5K、递归/后台 2K | 父累计 20K；迟到 child 只计一次，其他 session 不变 | ownership SQL + integration |
| STU06 | A/B 会话，独立 fork，跨 workspace/remote | A/B 分离；fork 初始 0（未请求），复制文本不复制用量；远程账本仅由远端提供 | storage + desktop E2E |
| STU07 | 已累计，切模型/执行引擎、compact | 累计不清零；Codex last/total 重复通知、线程身份切换不重计 | provider replay + engine integration |
| STU08 | CLI 重启、冷打开、历史缺失、contextWindow=null | 首个会话快照携带账本合计，打开已有会话时随会话内容显示。窗口已有水位或容量未知时仍交付同一账本事实，覆盖不足时如实标记 | cold hydration + projection |
| STU09 | 手机断线，父/子完成后 replay / snapshot reconnect | 与桌面精确值相同，回放不会双计 | remote replayable E2E |
| STU10 | 窄窗/中英文、触摸/键盘、模型锁定 | 指标独立可读、精确明细可访问；额度圈/套餐菜单仍正常 | UI component + manual review |

## 5. E2E / 施工交接

先以真实 `model_usage` schema、执行链路及 Codex/DSH 协议证据验证 normalization 和 owner；用确定性 provider fixture 造 10K/12K、并行 child、失败用量和重复事件；临时 SQLite fixture 检查重启/迁移，barrier 控制定序与断线，独立 remote replayable 样本；不要用 sleep 或依真实账户额度才可过的测试。按 `docs/testing/conversation-session-e2e-development-workflow.md` 和 requirement matrix workflow 回填 case catalog、coverage matrix，待 review 后按 `e2e-case-lifecycle` 交接。待验证事项：确切 Codex/DSH 计量数据可用性、历史归属完整性、兼容协议消费者；这些是工程验证项，不是未决产品口径。

本轮未修改产品源代码，未执行测试，未改既有图谱/catalog/matrix。下一步为执行引擎与持久化事实验证，再按 STU01–STU10 施工。

## 6. 施工事实复核与决议（2026-12-23）

代码复核确认（shell 文本核对，非 codegraph；仓库无 codegraph 工具，按影响面人工清单执行）：

1. `model_usage.id` 主键幂等，runtime 已用 `usage_model_<source>_<logical>_<attempt>` 稳定写入；重试是独立 attempt 行，直接 sum 即为真实消耗，不需要 baseline 扣减。
2. 归属事实已持久化：workflow/子代理走 `session_task_link`（唯一 `child_session_id`，含 `parent_session_id`、`root_workflow_run_id`、`parent_link_id`）；`model_usage.session_id` 即记账会话。子代理会话 id 形如 `sess_subagent_*`；goal verification / compact / title 都记在主会话行内。fork/编辑分支独立会话不经 link，天然不串账。
3. 快照现有 `usage.cumulative` 只在 main_turn 更新、seed 受 context 水位守卫（`product-projection.ts` seedUsage/onModelComplete），不能承载全量口径；按方案 §3.5 走 additive 字段 `sessionActualUsage`（`.optional()` + 带默认值，保证旧快照 round-trip 兼容，不触碰 `cumulative` 语义）。
4. 新增聚合查询 `querySessionActualUsage(sessionID)`：SQL 递归 CTE（`session_task_link.parent_session_id` 向下展开）聚合子树 `model_usage`，`provider_total_tokens` 缺失时回退 `computed_total_tokens`；不做 input baseline 扣减。`queryTaskUsage` 保持原语义不动。
5. completeness 以覆盖标记实现：`session` 表新增 `usage_coverage`（`complete`/`partial`，默认 `partial`；schema 契约禁止对既有表追加列级 CHECK，取值封闭由写入点保证），首个 `ModelComplete` 记账点原子置 `complete`；标记早于该点的历史行视为 partial，不回填猜测值。`revision` 从聚合自身派生：`modelRequestCount * 2 + (complete ? 1 : 0)`——请求数只增不减，覆盖翻位同位递增，无需内存计数器；投影按 revision 拒绝旧值，发布绝对聚合快照防 replay 双计。
6. UI 在 composer 工具条新增只读标签（`formatCompactTokenNumber` + i18n + test id），与 context 圈、套餐额度分离；不新增写入路径。

施工顺序：contracts port → session-store 迁移与聚合查询 → runtime 记账点标记 → projection/gateway/bridge 发布 → UI 展示 → 回归（STU01/02/05/06/07/08 优先）。

## 7. 实施记录（2026-12-23）

首版实现已合入本地 `main`，并随 mac 预览版 `4.2.7-a.17` 发布。

- **存储层**：迁移 `0028_session_usage_coverage`（`session.usage_coverage`，默认 partial）；`querySessionActualUsage` 用递归 CTE 沿 `session_task_link` 聚合子树 `model_usage`，`provider_total_tokens` 缺失回退 `computed_total_tokens`；`ensureSessionUsageCoverage` 首次落账原子置 complete。`queryTaskUsage` 原语义不动。
- **Runtime**：`recordModelUsageFact` 落账后调用覆盖标记（capability 探测，旧宿主跳过）。
- **快照与发布**：`sessionUsageStateSchema` 新增可选的 `sessionActualUsage` 字段，含 revision。`setSessionActualUsage` 沿 `state.updated` 发布绝对值并拒绝旧 revision。`ModelComplete` 后 500ms 合并刷新，dispose 清理定时器。bridge 在账本失败或缺少查询能力时标记 `unknown`。
- **UI**：`SessionActualUsageLabel`（`chat-session-actual-usage` test id，complete/partial/unknown 三态 + 明细 tooltip，中英文案），挂 `V4ComposerToolbar` 独立于 context 圈与模型锁定；shared test-ids 登记与 architecture-policy 豁免同步。
- **回归**：adapters `usage-query`（含新增聚合用例：子树归属、不扣 baseline、provider_total 回退、unknown/partial/complete、独立会话不串账）5/5；`session-store` 64/64（迁移清单/整行断言随 0028 更新）；bootstrap `product-projection` 249/249、`codex-thread-resume` 9/9、`v4-cold-resume` 除 2 个**HEAD 基线同样失败**的 CX06 用例（stash 对照证实为分支既有问题，与本次无关）外通过；core usage 相关 2/2；`pnpm typecheck`、`pnpm lint`（1451 警告 0 错误，与基线一致）、`pnpm architecture:check --changed`、`pnpm db:schema:check` 全部通过。

未验（如实登记）：STU01–STU10 的 desktop E2E 与 remote replayable 场景未运行；真实 Codex/DSH 双引擎账本可用性未在真机核验；工具条标签真机渲染未验。`v4-bridge` 的 `getSessionUsageSeed` 在无窗口水位时也返回 unknown 聚合（不再返回 null 跳过），旧快照/旧客户端缺字段不受影响。

## 8. 打开会话时随首帧显示累计（2026-12-23）

冷打开已有会话时，首个可展示的会话快照包含账本累计。`loadPersistedEvents` 原先只交付上下文水位，未启动 runtime 的持久历史分支也没有账本种子。历史事件已建立上下文水位时，投影会跳过整份用量种子。随后 `ModelComplete` 的 `usage` 写入又会整体替换该字段，直到重新查询账本才恢复累计。

```text
订阅会话 → CLI 读取持久历史与对应会话账本 → V4 还原投影并应用账本累计
                                               ├→ 桌面首帧与持续增量
                                               └→ 远程首帧与断线恢复
新请求记账 → 既有刷新管线读取账本 → 按 revision 发布绝对值
```

- `querySessionActualUsage` 先展开会话的执行子树，再用 `session_id IN (SELECT …)` 命中 `model_usage_session_turn_idx`。`model_usage` 继续由 CLI 作为唯一用量事实源，沿用同一查询接口、归属规则与覆盖状态。
- 还原候选投影在生成快照或恢复增量前应用账本种子，按 `revision` 保留已发布的较新合计。`ModelComplete` 更新上下文水位与既有 `cumulative` 时保留账本累计。账本不可用时沿现有 `unknown` 语义展示。
- 已订阅会话发布新合计时推进 V4 传输序号，并与同会话的 runtime 原始序号映射对齐。客户端可以应用此次增量，断线期间错过的增量也可从上次序号恢复。
- 已用临时 SQLite 验证 `desktop-continuous` 与 `web-remote-replayable` 的历史首帧，runtime 尚未启动时交付已确认用量。投影和 publisher 回归覆盖已有窗口水位、旧 revision、模型完成增量和断线续传。
- 使用同一 SQLite 表结构构造 39,000 条用量记录，其中 4,000 条归于目标会话及两层子会话。新旧聚合完全一致。旧查询的执行计划为 `SCAN m`，新查询为 `SEARCH m USING INDEX model_usage_session_turn_idx`，热查询中位数从 1.95 ms 降至 0.35 ms。桌面工具条的实际显示耗时待真机验收。
