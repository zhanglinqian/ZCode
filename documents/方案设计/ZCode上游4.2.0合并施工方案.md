# ZCode 上游 4.2.0 合并施工方案

> 已提交本地双亲合并 `9b4777aee`，正在做集成验收。尚未冻结发布候选。

## 任务清单

**已签收 3/13（23.1%）**。详细步骤见第 4 节，逐次运行证据见第 7 节。

| 任务                                                                                              | 状态         | 剩余验收                                                                                                 |
| ------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------- |
| [T01 固定双亲与重跑三方试合](#t01-固定双亲与重跑三方试合)                                         | 已签收       | 固定双亲、共同祖先与 23 个冲突归属。                                                                     |
| [T02 工程基线、依赖和 E2E 准入](#t02-工程基线依赖和-e2e-准入) | 已签收 | 冻结安装与架构门禁通过，准入 28/28，三个缺失入口的逐用例证据已补齐。 |
| [T03 会话库迁移和 schema](#t03-会话库迁移和-schema)                                               | 已签收       | 空库和三种旧库夹具通过，真实旧发行包升级归 T12。                                                         |
| [T04 数据根、冷启动迁移和 MCP](#t04-数据根冷启动迁移和-mcp)                                       | 待签收       | 已有 Windows E2E：CDD01 冷启动与 EACCES、CDD05/07/08、CDD06 PRECOMMIT 与 RESTORE、CDD03 busy 拒绝 1/1、双产品默认根与用户级 MCP。仍待验：成功保存后旧根写入屏障和 Windows 文件符号链接。源码已确认 Main 收到 Host 成功便直接返回，现存 Host 仍持有旧根，尚无跨 Host 屏障或 pending 状态。 |
| [T05 Worktree 与任务归属](#t05-worktree-与任务归属)                                               | 待补验       | 三个路径字段已核对，归属逻辑与上游逐字节一致，「冷恢复/激活/冷列表共用一个归属函数」属实。Windows 本地 WT-01、WT-11 冷恢复、WT-08/09/43 删除、WT-52 重试与删除后历史只读访问已通过。待决一项：存量缺陷（非合并引入）——官方插件命令端点在本地 worktree 会话里用 cwd 重算身份 key，会被 Host 拒绝而表现为未登录，同类的 MCP 端口已修而命令端点漏改。待验：真实设备远端。 |
| [T06 配对路由、会话恢复和 Codex 回归](#t06-配对路由会话恢复和-codex-回归)                         | 验收中       | 所有权已核对：两条链路不混用，owner/lease、stale run 丢弃、`CommandInbox` 与身份守卫在合并后全部保留，三个路由冲突文件两侧行为并存，「对端项目单跳通知」完整。`codex-engine` 24/24（20 秒预算；默认 5 秒为 23 加 1 超时）。同任务切换 Codex 和冷恢复已通过。手机 Web 远控恢复回放 `desktop-e2e-20261211-040456-197` 为 10/10、退出码 0。待裁定：Main 进程持有 lease 表与重放缓冲，与「Main 不保存队列、快照」的字面有出入。待验：手机恢复同一会话的脱敏 ID、双设备、局域网回落中继；分组失败提示仍为 pending 人工复核。 |
| [T07 手机发起 SSH、WSL、Docker Source Server 更新](#t07-手机发起-sshwsldocker-source-server-更新) | 待设备联验   | 桌面 Host 到远端 CLI 的链路在合并结果里完整存在，与上游逐字一致；能力字段、`updateHost` RPC、`expectedTarget` 确认与三层运行任务守卫已定位；相关工程测试 17/17。手机端入口不在本仓库（上游放在独立的手机 App 仓库），不是合并遗漏。待验：四种情形在 SSH、WSL、Docker 上实跑；手机端对 `updateHost` 响应的身份匹配（本仓库无法确认）。本机无远端目标，`check:e2e-remote-targets` 恒跳过。 |
| [T08 系统文件附件与 Chrome Browser Backend](#t08-系统文件附件与-chrome-browser-backend)           | 验收中       | 系统文件整组 5/5、附件冷恢复不变量 1/1、扩展桥接冒烟 Edge 渠道 10/10、默认浏览器设置 BU-E2E-029 1/1、Computer Use 占位门控 4/4 与不可用契约 3/3。IPC、生命周期与文件权限已核对。待决四项：① AR01 旧断言按 v3.18.0 的三行路径文案编写；当前焚诀 `32549cb70` 后不支持原生文件输入的模型实际收到正文、两行原件说明和附件路径投影三块内容。已按实际请求更新断言，Windows 默认回放 `desktop-e2e-20261211-054546-032` 1/1、退出码 0；用例仍 pending，待人工复核；② 探针证实的缺陷——关于、资源管理器等辅助窗口获得焦点后会被选为打开文件的投递目标，文件丢失且无提示（上游代码原样带入）；③ 打开文件的 IPC 载荷没有运行时校验，不符合项目协议规定；④ 扩展冒烟脚本依赖仓库依赖图里不存在的 `sharp`。另：覆盖矩阵 AT01–AT03 原标 `covered` 但引用的单测已不存在，已更正为 `unit-retired`，拖拽投递无自动化；冷启动打开文件只能装包验证（归 T12）；对端附件缺远端目标。 |
| [T09 Provider、模型菜单和额度](#t09-provider模型菜单和额度)                                       | 验收中       | 三条验收中两条已勾选：内置 Provider 加载链路（集成 12/12、刷新节奏 8/8、Registry 54/54、焚诀默认档与一次性迁移 17/17）与三个复跑入口（权益展示 15/15、Provider 刷新 1/1、模型接力 1/1、领域层 18/18）。语言一项：新增 `CTP-34` 覆盖其余 8 种语言下降级可用（单跑 1/1、整组 15/15），不断言翻译完整。已知缺失 37 个权益 key（其中 21 个是上游 4.2.0 带入且只补了中英），运行时回落英文。剩余：对端工作区模型/额度/套餐身份与切换竞态缺远端目标（`private queue absent`）。另：专项层唯一来源文件与漂移校验脚本从未入库；安装包内配置核验归 T12。 |
| [T10 产品身份、安装器与 OTA 验签](#t10-产品身份安装器与-ota-验签)                                 | 验收中       | Windows 原生验签 5/5、签名与 NSIS 工程 14/14。三条验收中第 189 行已勾选。第 188 行的验签函数已用真实签名包验证 15/15。第 187 行源码核对完成：两条 Windows 信任链按产品分别可达，NSIS 安装路径与规格一致。待补：编排函数 `publishDownloadedUpdate` 在候选包内的端到端验证（归 T12）。待决：Windows 发布脚本的 `stage` 未带 `-channel`，发不了预览版；三端发布脚本均未入库。未核对：macOS/Linux 发布脚本不在本机。 |
| [T11 集成提交与源码门禁](#t11-集成提交与源码门禁)                                                 | 可先复核     | 本机可做的门禁已过：冲突清零（未合并 0）、schema 兼容、受影响工程测试 33 文件 130 用例全过、React Hooks 专项补扫相对合并前新增 0 条。四块双侧差异已审阅。待补：其余冲突文件的差异审阅；`ZCODE_E2E_SPEC` 多文件运行与 manifest 核对；按固定私有 SHA 跑 `verify:pre-push`。T01–T10 签收后冻结 SHA。 |
| [T12 三端构建和实机升级](#t12-三端构建和实机升级)                                                 | 待候选冻结   | 同一 SHA 三端出包，验证旧包 OTA、验签安装、旧任务续聊、手机断网恢复和回退。                              |
| [T13 预览发布、主线纳入与回填](#t13-预览发布主线纳入与回填)                                       | 待验收与授权 | T12 通过后，按阶段授权执行预览发布、主线纳入和 stable 晋级，记录前后清单摘要。                           |

### 共用验证

- 工程检查按同一源码和配置共用一次结果。桌面 E2E 在同一构建输入下复用产物，各任务保留自己的用例结果。
- T04 排查与其他本机任务可独立推进。T05–T09 涉及远端的场景尽量共用设备时段，分别记录目标、会话和断言。
- 真实旧包升级、包资源与实装检查归 T12，同一份适用证据由 T03、T08、T09、T10 引用。设备联验可共用连接与日志，每个阶段按对应构建记录结果。

### 需要配合

- 实机联验时确认 SSH、WSL、Docker 测试目标与已配对手机客户端可用。
- 候选冻结后确认三端构建及验收设备的使用时段，并核对可用的旧版安装包与 blockmap。
- 预览发布、主线纳入和 stable 晋级分别确认授权。

## 1. 施工基线与范围

历史试合以焚诀 `8db8bda0` 和 `a442956f` 为私有基线，共同祖先为 `a4b44451`。计划从开工时核准的焚诀主线创建集成分支，对官方 `82a618d4` 做一次保留双亲的合并。开工时 `feat/20261207-paired-model-facts` 和 `origin/main` 同指 `e47f28b55`，分组失败提示、仅控制端状态和桌面 4.0.41 版本号提交均已在其祖先中。T01 核实实际远端后重新冻结双亲。

实际出包使用规定的各端主源码目录，保留本地改动。并行改动会进入构建时，先核对构建输入并安排构建窗口。

本次范围为官方 `main` 的 v4.2.0 快照。Computer Use 包仍声明 `zcodeCuaPlaceholder: true`，现有行为保持原状。官方快照未直接修改 `apps/fenjue-mobile` 或 `packages/android`，手机端纳入 Host 兼容验收。模型接力按现有领域逻辑与设置页回归，Host 自动切换与续跑属于后续工作。焚诀发布版本按届时正式发行线核定。

## 2. 上游变化与冲突证据

官方 v4.2.0 是一个源码快照，变更 1,315 个文件，新增 269 个、删除 20 个，约增加 137,744 行、删除 14,719 行。CLI、Desktop、UI 分别涉及 394、319、254 个文件。

| 上游变化                                                  | 需要复核的焚诀行为                                                     |
| --------------------------------------------------------- | ---------------------------------------------------------------------- |
| Worktree 创建、删除与退出守卫，会话新增项目归属字段       | 会话归属、命令 cwd、远程工作区身份、退出时正在执行的操作               |
| 数据目录迁移、SQLite 一致性快照、冷启动核验               | 焚诀与官方数据隔离、旧任务打开与续跑、中断重试                         |
| 系统文件关联、多窗口附件投递、Chrome 扩展 Browser Backend | 附件进入最近聚焦窗口的草稿，支持冷启动和多文件投递，内置浏览器仍为默认 |
| 手机发起 SSH、WSL、Docker Source Server 更新              | 能力声明、运行任务守卫与目标确认。配对设备继续复用已有 Host attachment |
| 供应商 revision 53 与 Coding Plan 加油包                  | 专项层、默认思考档、配对工作区套餐归属                                 |
| Windows 更新前 Authenticode 状态检查与 NSIS 变更          | 焚诀 Ed25519 验签、原安装路径、安装并发与提权                          |

| 试合并基线                       | 焚诀变更路径 | 与上游重叠 | Git 冲突文件 |
| -------------------------------- | -----------: | ---------: | -----------: |
| `origin/main@8db8bda0`（4.0.38） |          590 |        101 |           23 |
| `a442956f`（4.0.41）             |          591 |        101 |           23 |

两次历史试合均使用 `git merge-tree --write-tree`。当时另有 `docs/settings-mcp-list.md` 和 `package-lock.json` 的未提交改动与上游重叠。本轮盘点时这两个文件没有工作区改动，施工仍需对照固定双亲复核。历史冲突分派见第 5 节。

## 3. 任务顺序与交付门禁

本轮交付目标是将官方 4.2.0 固定快照纳入焚诀集成线，同时保住已有的会话数据、配对路由、模型行为和更新验签。施工以 [4.2.0 更新记录](../上游与焚诀更新/ZCode4.2.0更新记录.md) 确认范围，以各任务引用的功能规格确定验收标准。

```mermaid
flowchart TD
    Base[T01 固定合并基线] --> Local[T02–T10 按场景推进]
    Base --> Review[T11 工程检查与双亲差异复核]
    Local --> Freeze[T11 汇齐签收后冻结候选]
    Review --> Freeze
    Freeze --> Upgrade[T12 三端出包和实机升级]
    Upgrade --> Release[T13 分阶段授权与发布]
```

- **开始处理冲突**须有双亲完整 SHA、共同祖先、试合报告和对应验收用例。每项交互变更先更新对应 spec 和 E2E 再改实现，遵循 [架构治理](../../.agents/skills/architecture-governance/SKILL.md) 和 [桌面 E2E 工作流](../../docs/testing/conversation-session-e2e-development-workflow.md)。
- **冻结候选包源码**须完成 T01–T11。合并过程中按任务登记处理结果，双亲合并提交统一收口。能独立验证的兼容修复可在合并提交后单独提交，并标明归属任务。
- **批准预览候选**须有 T12 三端升级、数据恢复和手机联验的证据。预览切换、焚诀主线纳入、stable 晋级分别记实际时间、提交或清单摘要及授权。T13 的外部操作随各自授权执行。
- 每个任务登记状态、阻塞原因、命令与退出码、用例与结果、脱敏日志或截图位置、复核人。初始状态均为待施工。E2E 报告记录实际请求和执行的用例，按 pending 或正式准入状态保留原证据等级。

## 4. 施工任务

本节记录各任务完整执行步骤、验证入口和交付物。当前进度与下一步见文首[任务清单](#任务清单)。

### T01 固定双亲与重跑三方试合

- [x] 运行 `node scripts/check-workspace-freshness.mjs`，记录 `git status --short --branch`，核对私有远端主线及当前构建相关改动。工作区有变动时先标明所有者和影响，安排分支切换与构建窗口。
- [x] 从已确认的官方仓库取得 `82a618d4` 对应完整提交对象，校验其来源、完整 SHA、提交时间与版本。若官方分支继续前进，按本次批准的固定快照施工。分别验证 `a442956f`、MCP 修复 `9e9ec0ef`、Codex 修复 `4d496806` 与实际私有基线的祖先关系，已纳入的提交直接由基线承接。
- [x] 对固定双亲执行 `git merge-base <私有SHA> <上游SHA>` 与 `git merge-tree --write-tree <私有SHA> <上游SHA>`。分别从共同祖先对两侧做 `git diff --name-status`，交叉登记共同修改的路径、重命名和删除。试合退出码 1 时保留冲突输出，其他异常先定位。将本轮路径映射到第 5 节，额外冲突补充所有者与验收。按受影响模块审阅上游单侧变更，重点登记新增入口、删改契约和打包依赖，未覆盖的行为补到所属任务。
- [x] 从固定私有 SHA 在现有源码仓库创建集成分支。确认文件状态后启动保留双亲的 `git merge --no-ff --no-commit <上游SHA>`。若须重做，先保存施工证据并确认现场改动，再在集成分支中止这次合并。

**交付**：完整双亲、共同祖先、试合报告、自动合并重叠路径和实际冲突归属。

### T02 工程基线、依赖和 E2E 准入

- [x] 以 `mise.toml` 核对工具链。当前检出固定 Node 24.14.0、pnpm 10.33.2，候选以合并后经核对的声明为准。合并根 `package.json`、workspace 包清单、`pnpm-lock.yaml` 和补丁声明，核查指向 `chokidar@4.0.3` 的补丁实体与锁文件引用。检查 `package-lock.json` 的实际使用方。执行 `pnpm install --frozen-lockfile`，安装时发现私有依赖缺失须先定位其引用来源及打包影响。
- [x] 合并 `architecture-policy.yaml`，保留两侧仍适用的边界和门禁。按 architecture-governance 先跑 `pnpm architecture:check --changed`、再读取各目标模块的 `pnpm architecture:context <module-id>`，记录模块所有者和 baseline 诊断。
- [x] 合并工具变更规范、会话 E2E 目录、覆盖矩阵和 `e2eSpecAdmission.test.ts`，核对用例 ID、fixture 路径、pending/正式状态和准入规则。执行 `pnpm test:engineering packages/desktop/test/e2eSpecAdmission.test.ts`，并按实际目录核查测试发现情况；若候选项目配置改变测试归属，按候选入口执行并留证。

**交付**：可复现的安装命令、未降级的准入规则、集成测试入口和用例清单。

2026-12-10 Windows 整项复核（Codex）确认以下三条均通过。

1. 冻结安装：Node 24.14.0、pnpm 10.33.2 与 mise 一致。对照合并双亲核对根清单、workspace 清单及锁文件，`chokidar@4.0.3` 同时有补丁实体、根声明与锁文件引用。根 npm 锁文件由产品身份门禁读取并校验。启动 `pnpm install --frozen-lockfile` 覆盖 59 个 workspace，退出码 0，锁文件与补丁无工作区差异。pnpm 提示跳过 core-js@3.51.0 构建脚本，CUA 构建及桌面 postinstall 正常完成。
2. 架构：双亲的架构策略 ID 均保留。`pnpm architecture:check --changed` 以 origin/main 共同祖先为基线，退出码 0，违规、基线和新增均为 0。已读取 desktop、provider、session、remote-projects 的架构上下文；前两者未纳管，后两者归 conversation，其中 remote-projects 已纳管。
3. E2E 准入：两侧的 Codex 与 SSH 超时约束均保留，工具变更链路保留 Codex 外部执行及附件语义。工程准入 28/28、产品身份 19/19，合跑退出码 0。准入检查包含实际嵌套目录发现、pending 默认排除和环境门禁；补查三个缺失入口的逐用例报告，Worktree 8/8、打开附件 3/3、BR117-F01 1/1，均退出码 0，前两组仍按候选证据使用。具体

 会话库迁移和 schema

- [x] 在 `apps/zcode-cli/packages/adapters/src/storage/session-store/migrations.ts` 保留 `0027_goal_continuation_allowance` 与 `0027_session_owner_project_path` 两个完整 ID 及原 SQL，检查 runner 如何按完整 ID、校验和和顺序处理。核对实际 schema 与 `schema.baseline.sql`，包含项目归属和续跑字段。已发布 SQL 保持字节稳定。
- [x] 先扩充 `apps/zcode-cli/packages/adapters/tests/session-store.test.ts` 的 CLI 回归，再处理迁移冲突。用空库、共同基点旧库、已应用焚诀续跑迁移的旧库副本和可取得的上游迁移旧库副本，校验两条迁移各记一笔、原历史和续跑值保留、第二次启动可重入。
- [x] 运行 `pnpm --filter @zcode/adapters exec vitest run tests/session-store.test.ts` 与 `pnpm db:schema:check`。收集迁移前后库结构、脱敏账本与旧任务读写证据。出现 checksum 不符、字段丢失或会话不可打开时停止进入 T04/T05。

**交付**：可重复的迁移结果及 schema 门禁记录。

### T04 数据根、冷启动迁移和 MCP

- [x] 用 [数据根解析器](../../packages/shared/src/node/dataRootPaths.ts) 串起 Desktop Main、Host、CLI 与上游迁移入口。核对最近修复的 [用户级 MCP 路径](../../docs/settings-mcp-list.md)，覆盖路径末尾已有 `.zcode`、独立 `ZCODE_DATA_BASE_DIR` 与项目级配置回落。
- [x] 按 [T04 冷启动路径规则与验收](../../docs/desktop/configurable-data-directory.md#t04-冷启动路径规则与验收) 固定实例启动根。分别取得默认库冷启动续聊、自定义库路径保留、两个显式启动根隔离的证据，并核对 Host 只读探测使用相同的默认库规则。
- [ ] 在隔离副本验证备份、SQLite 一致性快照、迁移中断、再次启动、完成标记及冷启动校验。检查旧设置、历史任务、项目归属及进行中的续跑信息，确认失败时可以用迁移前副本恢复。测试用隔离目录启动两个产品，验证各读写自己的数据根。证据：CDD06 RESTORE `desktop-e2e-20261210-091418-450`、CDD06 PRECOMMIT `090719-394`、CDD01 EACCES `041316-898`、CDD03 忙态拒绝 `desktop-e2e-20261211-042106-306`（1/1、退出码 0），双产品默认根 `desktop-e2e-20261209-154620-783` 与 `154759-095`。历史 CDD03a `120340-385` 只作为修复前实测记录；后续明确要求 busy 拒绝后已更新规格和实现。保存成功至重启前的写入阻断仍待验收。
- [x] 用设置页实际打开用户级 MCP，验证能读取、切换启用状态并在冷重启后保留。核对 Host 与 CLI 读同一配置，且没有产生 `.zcode/.zcode`。

**交付**：启动和中断重试日志、目录和配置落点、可恢复快照证据。

### T05 Worktree 与任务归属

- [ ] 先按 [Worktree 规格](../../docs/git/worktree.md) 登记创建失败、窗口关闭/退出、删除及删除后历史读取用例。接通 Main 窗口守卫和 Host Worktree 操作，核对 `owner_project_path`、`workspacePath`、`workspaceIdentity` 的各自用途，验证工作目录与项目归属可独立变化。
  - 2026-12-10 三个路径字段已核对（静态审阅，未运行测试）。`workspaceKey` / 远程会话的 `workspace_id` 是归属身份；worktree 会话的 `workspacePath` 是 cwd；`session.owner_project_path` 只作永久删除的归属证据。「冷恢复 / 激活 / 冷列表共用一个归属函数」属实：`server-operations.ts` 的 `isLocalSessionDirectoryInWorkspace`（约 1751 行），冷恢复与激活经 `validateSessionActivationWorkspace` 调用，冷列表经 `v4-bridge.ts` 的薄封装调用；永久删除另走更严的规则。合并未改变归属行为：归属逻辑与上游 4.2.0 逐字节一致，相对合并前焚诀主线的变化只是把「远程 worktree 一律拒绝」放宽为按 identity 路径判定，属上游的规格演进。`docs/git/worktree.md` 的未提交改动是规格更新（§8.3 删除占用时序、§12 验收清单），与未提交代码一致。2026-12-11 修复已定位的官方插件命令端点存量缺陷：CLI app 把 Host 给出的会话 `workspaceKey` 随 `workspacePath` 一并登记，命令认证头沿用该 key，不从 worktree cwd 重算；bootstrap 定向回归 22/22、bootstrap typecheck 通过、lint 退出码 0（仅现有告警）。Windows 隔离 worktree E2E 在本候选 8/8（`desktop-e2e-20261211035505878-p73792-650116bf3ee90cfb`）。远端 Core E2E 在 before hook 阶段未进入任何用例：Host 连接返回 online，但远端项目行未显示，Host response schema 校验报错；`desktop-e2e-20261211035827431-p82892-0988ac95fbcf0803` 为 0 tests、退出码 1，待定位。WT-21 等真实设备及 SSH/WSL/Docker 仍待验。
- [x] 用隔离 Git 仓库执行新任务创建、fork、冷启动恢复、删除和创建中退出。复用桌面 `git/worktrees/manual-review/pending/git-managed-worktree.test.ts`，按候选继续维护用例。记录首次发送实际 cwd、项目视图归属、确认交互及删除后的历史可读性。

**交付**：Host 操作、CLI cwd 与 UI 归属对应记录。

### T06 配对路由、会话恢复和 Codex 回归

```mermaid
sequenceDiagram
    participant D as 桌面 Renderer
    participant M as 手机 Web
    participant H as 持有 attachment 的 Host
    participant R as CLI Runtime
    D->>H: desktop-continuous 请求
    H->>R: 按 workspaceIdentity、remoteSessionId、owner/lease 路由
    M->>H: web-remote-replayable 附着与恢复
    R-->>H: 会话事件与当前 run
    H-->>D: 连续流
    H-->>M: 快照及可重放事件
    R->>R: CommandInbox 串行接收 busy 输入
```

- [ ] 依据 [配对规格](../../docs/paired-devices/README.md) 合并 Host、Main、preload 及共享 channel 契约，使用现有 `IPlatformService` 和 hooks。确认桌面窗口 Host、远程工作区注册表、对端 attachment 和 CLI runtime 的所有权。Main/relay 负责调度和转发，CLI 持有业务状态与串行 admission。
  - 2026-12-10 所有权已核对（静态审阅，未运行测试）。两条链路在每条 attachment 建立时定死：本机桌面与配对桌面控制端走 `desktop-continuous`，手机走 `web-remote-replayable`，未发现混用；三者解析到同一份运行时。会话快照与增量由 CLI 产生，外部中继服务与中继客户端不持有业务状态，入站 acceptor 只有有界的字节排队。owner/lease（`taskRealtimeBus.ts`）、stale run 丢弃、`CommandInbox` 串行接收、attachment 换代、身份守卫在合并后全部保留，相关文件与两侧父提交逐一相同，lease 调用点三个版本一致。身份在远程链路贯穿传递，路由与归属判定中未发现忽略 identity、只比路径的匹配。三个路由相关的冲突文件（`host/index.ts`、`main/index.ts`、`channels.ts`）两侧行为并存，「对端项目单跳通知」完整保留（`host/index.ts` 第 1914–1924 行，两个订阅点，带止环）。**两处需按规格口径裁定，未处理**：① Main 进程持有 lease 表、有界重放环和手机传输缓冲，属跨 Host 转发的协调态而非事实源，但与「Main 不保存任务队列、快照」的字面有出入；② `WorkspaceShellLayout.tsx` 第 1480–1484 行在目标不带 identity 时按路径找 tab，属导航跳转而非归属校验，同路径开两个 tab 时取第一个。
- [ ] Desktop E2E 复用 `conversation-session/remote/mobile/conversation-session-web-remote-recovery.test.ts`；设备状态复用 `remote-control/connection/manual-review/pending/paired-device-controller-status.mjs`。补覆盖同路径不同 identity、双设备同时在线、仅控制端状态、局域网回落中继、单对端重连、busy 输入只执行一次和 stale run 丢弃。用 `conversation-session/task-management/conversation-session-task-groups.test.ts` 所属场景补分组失败提示的重试/关闭验证。
  - 2026-12-11 已补 `conversation-session/task-management/manual-review/pending/conversation-session-task-group-placement-failure.test.ts`（GRP06/CR-02，候选 pending）。只对隔离 `tasks-index.sqlite` 的目标分组建 `BEFORE INSERT` 触发器让成员写入失败，任务创建、模型回复、目录读取、分组读取与提示都走真实路径。断言：首发成功后任务可阅读；提示带「重试加入分组」与关闭按钮且成员为空；解除故障后重试只入原组一次、不新增任务；第二个任务复现失败后关闭提示，任务保留且不入组。Windows 回放 `desktop-e2e-20261210-161251-760` 为 1/1、退出码 0；仍为 manual-review/pending，待人工复核转正。
- [ ] 运行 `pnpm --filter @zcode/bootstrap exec vitest run tests/codex-engine.test.ts`，再用现有 Codex 切换桌面用例验证同一任务切换、旧历史保留、回合与工具完成事件结算。用脱敏 ID 证明桌面与手机恢复同一会话。
  - 2026-12-10 `codex-engine.test.ts` 在 20 秒预算下 24/24、退出码 0。如实记录：默认 5 秒预算下整组为 23 通过 1 超时（`pauses a blocked goal after one Codex verification turn…`），该用例单独运行本底约 4.8 秒、余量只有 0.2 秒，整组运行时机器负载稍高即超时；放宽预算后通过，逻辑断言全部成立，与此前登记的同一用例同一原因，未改测试。Codex 切换桌面用例此前 1/1。未验：「用脱敏 ID 证明桌面与手机恢复同一会话」需要手机。

**交付**：桌面连续流、手机重放、对端切换和 Codex 的独立结果。

### T07 手机发起 SSH、WSL、Docker Source Server 更新

- [ ] 从上游固定提交定位 capability、目标确认、运行任务守卫和更新 RPC。逐层检查手机 UI → 现有 Host attachment → 远端更新服务的参数、身份与授权，区分远端更新与本机软件 OTA。
  - 2026-12-10 链路已定位（静态审阅）。桌面 Host → 服务 → 传输 → 远端 CLI 的后半段在合并结果里完整存在，核心文件与上游逐字一致；合并相对上游有改动的 5 个文件都是保留焚诀配对分支所致，不触及本功能。能力字段是 `readDirectory().hosts[]` 上的 `canUpdateServer`，仅当 `upgradeTarget === "server"` 时声明，未命中返回 `remote-project.update-unavailable`。更新 RPC 是 `remoteProjectService.updateHost({ id, force?, expectedTarget? })`，经手机白名单已放行的 `remote-projects` 频道，复用现有 Host attachment，不新建连接。确认靠 `expectedTarget`（按 backend 分 ssh / wsl / docker 三种，不含凭据），`force` 必须带它，否则返回 `remote-project.update-confirmation-required`；目标改址或换账户返回 `remote-target-changed`。运行任务守卫共三层：远端 supervisor 按**在途 turn 数**判定（真正的守卫），远端 prepare-update 返回 `blocked`，桌面按同 Profile 互斥；被拒时手机收到的是正常响应 `{ status: "running-tasks", expectedTarget }`，不是错误。与桌面 OTA 是两套独立代码，仅通过「桌面版本决定远端目标版本」间接关联。**手机端入口不在本仓库**：上游文档 `docs/web-remote-control/mobile-remote-host-update.md` 写明手机按钮和确认框在独立的手机 App 仓库实现；`packages/android` 是 WebView 壳，`apps/fenjue-mobile` 的 `update/` 是手机 App 自身的增量更新，与此无关。这不是合并遗漏。未确认：`runningTasks` 清单里 worktree 操作项的来源；`updateHost` 响应在手机端是否按 `host.id` / `membershipId` 匹配当前对象（调用方不在本仓库）；`state:projects` 广播不带目标身份。
- [ ] 按 SSH、WSL、Docker 分别验证「能力不支持」「目标取消」「任务运行中」「空闲且确认后更新」。前 3 类保持目标连接与版本；允许更新时记录目标身份、版本变化、重新连接及现有任务历史。切换目标或断线期间到达的响应不得更新其他工作区状态。
- [ ] 用实际候选桌面 Host 与现有手机客户端联验，确认过程中复用目标 Host。需要远端发行包时先核对 `pnpm check:e2e-remote-targets` 与实际版本。

**交付**：每种 backend 的守卫和实际更新结果，缺少环境的项登记为待验。

### T08 系统文件附件与 Chrome Browser Backend

- [ ] 合并 Main 的文件关联和多窗口草稿投递，核对 IPC 参数、生命周期和文件权限。上游本地路径投递与焚诀对端附件字节通道分别跑通，原生打开文件由最近聚焦窗口接收，上传目标随会话工作区身份。
  - 2026-12-10 补 IPC 参数、生命周期与文件权限的源码核对，并运行探针验证窗口选择。IPC：`OpenAttachmentPaths` 是单向 Main → Renderer 的 `string[]`，元素是 realpath；Main 侧校验绝对路径、登记扩展名、`stat().isFile()`，拒绝 UNC 与 `\0`，同批去重，日志只记扩展名。生命周期：未启动时两级暂存（Main 级队列与 preload 级缓存），窗口 ready 后冲刷；目标窗口关闭时改投下一个 ready 的窗口；强制升级期间明确丢弃。文件权限：读文件全程用户权限、无提权；注册表默认 HKCU，仅用户主动选「所有用户」才写 HKLM；Renderer 无法伪造该载荷（该 channel 没有 Main handler，`window.zcode` 没有通用 IPC 出口）。合并完整：相关 9 个上游文件与快照逐字一致，两条附件通道入口分离、各自完整，在 `addPreparedAttachments` 汇合。**运行时证实一处缺陷（上游代码原样带入，非合并引入）**：`getMainApplicationWindows()` 是减法过滤（所有窗口减 CUA 指示窗与更新状态窗），关于、Endpoint 输入、强制升级提示、资源管理器、迁移进度五类辅助窗口都落在「主窗口集合」内，获得焦点后会被选为投递目标。探针 `desktop-e2e-20261210-144510-217`：只有主窗口时第二实例打开文件进入输入框；新建一个带 parent 的模态窗口后（硬断言确认其存在且 `modal: true`）同样操作，输入框卡片为空，文件丢失且无提示。探针文件已删除，未入库。**协议合规缺口**：该 IPC 载荷在 `packages/shared/src/zcode-protocol/index.ts` 里没有 schema，preload 接收处无运行时校验，而同文件其它载荷都有 `safeParse`；因 Renderer 无法反向利用，属不符合项目协议规定而非可利用漏洞。其余未处理项：Main 侧无文件大小与数量上限（8 个上限只在 Renderer 裁剪）；跨事件无去重，`second-instance` 与 `open-file` 同时到达会加两张卡；`RendererReady` 的处理未校验 sender；「对端设备工作区 + 用 ZCode 打开文件」这条组合路径无测试，`sizeBytes: 0` 的路径附件能否被字节上传正确处理未确认。
- [ ] 复用 `conversation-session/attachments/conversation-session-v4-attachment.test.ts`，补冷启动、运行中、多文件、多窗口切焦、对端路径不可见场景。核对附件数量、文件字节、会话归属和一次性投递；仅加入草稿且不自动发送。
  - 2026-12-10 部分完成。已验：该规格在 `desktop-e2e-20261210-135036-145` 为 1/1（仅附件首发 → edit 删除一个 → active branch 与 provider 仅保留剩余 ref）；附件冷启动恢复不变量最新默认回放 `desktop-e2e-20261211-054546-032` 为 1/1、退出码 0。原文件删除并完整重载后，热态与冷恢复首轮 user content 的三块内容（正文、两行原件说明、附件路径投影）逐字一致；本次未设置 `E2E_PROVIDER_REPLAY_FIXTURE_PATH`。AR01 仍是 pending，待人工复核。未验：规格本身未补多文件投递与对端路径不可见场景；多窗口切焦在当前架构下不存在。旧断言按 v3.18.0 的三行文案编写；焚诀 `32549cb70`（2026-12-03）起 `.zip` 等非文本附件改走原件持久化；合并前主线已含该分支，4.2.0 合并对相关三个文件只加了 PDF 页数与类型整理，不是合并引入的回归。`ZCODE_E2E_AR01_OBSERVE` 是临时观察开关，不改变产品行为。2026-12-10 补：覆盖矩阵里 AT01、AT02、AT03（拖拽 OS 文件、拖拽工作区文件、草稿标题栏 drop）原标 `covered`，但引用的是 `useComposerAttachments` 单测与 `SessionPane` / `WorkspaceShellLayout` 组件测试，当前仓库里一个都不存在（`packages/ui/src` 下测试文件数为 0），git 历史也没有删除记录。已按矩阵既有约定更正为 `unit-retired`。多文件投递、一次性投递、仅入草稿目前只有 OFA01（一次打开三个文件、不自动发送）和 PIA02（`pending`）覆盖，拖拽类场景无任何自动化。
- [ ] 从固定上游树核对 Chrome 扩展 Browser Backend 的注册、配置与可用性提示。用干净设置验证默认内置路径，另测显式启用扩展及扩展不可用时的反馈。核对候选包的依赖及资源，依上游占位声明验收 Computer Use 的显示与不可用行为。
  - 2026-12-10 部分完成。已验：扩展桥接冒烟在 Edge 渠道 10/10（退出码 0）；默认浏览器设置 BU-E2E-029 在 `desktop-e2e-20261210-134837-798` 为 1/1，覆盖干净设置默认内置、显式启用 Chrome 与 Edge、扩展不可用时显示扩展页链接并按所选浏览器发起打开/复制、完整重载后保留、改回内置后连接行消失；Computer Use 占位判定单测 4/4，本机 `@zcode/zcode-cua@0.6.6` 为占位包，`isRealComputerUseProducerInstalled` 与 `isSharpRequiredByComputerUse` 均返回 `false`，文档列出的五处门控在源码中全部接入。未验：候选安装包内的依赖与资源（待 T12 出包）；Computer Use 在界面上的显示行为尚未取证。占位包的不可用行为已由 `packages/zcode-cua/test/availability.test.ts` 验证 3/3：执行入口返回 `isError` 且不触发 broker 准备，broker 方法返回 `unavailable`，进程内入口返回 `helper_unavailable`。已知问题：冒烟脚本 `chrome-extension-bridge-smoke.ts` 顶层 import 的 `sharp` 不在仓库依赖图内（无包声明、锁文件无条目），按 spec §9 命令直接运行会在启动前报 `ERR_MODULE_NOT_FOUND`；本次用仓库外的一次性解析钩子把该导入指到本机已安装的一份后跑通，未改仓库文件与依赖。

**交付**：通过不同附件入口投递的证据、浏览器两条路径与包资源核对结果。

### T09 Provider、模型菜单和额度

- [x] 在 `config/provider/zcode-builtin.json` 上复核官方 revision 53、两类规则及焚诀两份专项层。按实际加载器验证 Bundled → Active → CDN 刷新、刷新失败及重新启动，逐项比对有效配置的 GPT-6.2、默认档、禁用档、一次性迁移。记录有效配置来源和最终值，包含打包态。证据（2026-12-10）：两份 Release 均 revision 53、schemaVersion 1，经真实 Decoder 解码；正式 Release 含两层专项层（`providerConfigOverrides` 向 OpenAI 模板前插 `gpt-6.2-astra`/`gpt-6.2-sol`，`modelConfigOverrides` 14 条 modelRules + 2 条 modelApiRules，GPT-6.2 五档 low/medium/high/xhigh/max、上下文 1050000）。构建入口 `loadBuiltinProviderConfig` 四种起点选源正确，非法 `ZCODE_ENV` 被拒。实际加载器 `NodeZCodeBuiltinProviderConfigSource` 集成测试 12/12（物化、远端刷新、重启重读、Bundled 缺失、幂等）；刷新节奏 8/8（URL 不变跳过 CDN、失败保留并退避、force）；Registry 运行时整组 54/54；模型选项映射 40/40；焚诀默认档 D1 与一次性迁移 D2 17/17（含真实内置配置词表守护）。修复：该集成测试把远端 revision 写死为 48/49/50，包内已是 53 后被正确判为 stale，已改为按包内 revision 偏移。**边界**：① 打包态只验证了选源与解码，安装包内 `resources/config/provider/zcode-builtin.json` 的最终文件核验归 T12；② 测试 Release 不带专项层，仅登记事实；③ `package-overrides.md` 规定的唯一来源 `zcode-builtin.fenjue-overrides.json` 与写入/校验脚本 `scripts/fenjue/builtin-overrides.mjs` 在仓库任何分支历史中都不存在，专项层漂移校验目前无法执行，待补。
- [ ] 更新相关 spec 和 E2E 后合并设置、菜单、权益 hook、会话提示、五种语言。对端工作区模型、额度和套餐身份随对端；切换工作区时旧请求返回不能覆盖当前对象。验证 5 小时额度、加油包余额、购买资格三个字段独立，覆盖加载、接口失败、无资格、零余额和有效余额。**部分完成（2026-12-10 Windows）**：本机可验部分已有证据——权益展示 `desktop-e2e-20261210-125944-175` 14/14 覆盖三个字段独立与五种购买限制、余额失败、资格恢复、会话额度提示；设置与菜单由 Provider 刷新 1/1、composer 工具栏 14 通过覆盖。**未完成**：① 对端工作区的模型、额度、套餐身份随对端，以及切换工作区时旧请求不覆盖当前对象——`pnpm check:e2e-remote-targets` 返回 `skipped: private queue absent`，本机无远端目标；后一项也没有现成用例。RPR-01 的历史验证均在 macOS Docker 远端 runner 上，4.2.0 代码上未复验。② 五种语言——没有对应 spec，权益展示只覆盖 en-US 与 zh-CN。两项需补用例并安排远端环境后才能签收。2026-12-10 补语言一项：静态核对权益相关 154 个 key，占位符无问题；缺失 37 个——`codingPlan.credits.*` 16 个与 `chat.quota.*` 5 个在其余 8 种语言都缺，经查是**上游 4.2.0 带入的**（上游自己只补了 en-US 与 zh-CN），`settings.modelRelay.*` 16 个在 es/hi/id/pt/tr 缺，是焚诀原有的功能历来没补。运行时经 `localeMessages.ts` 的 `{ ...enUS, ...<语言> }` 回落为英文，不露 key。另：全库层面 zh-CN 相对 en-US 缺 5 个（合并前两侧都缺的存量），ja/ko/ru 各缺 583 个。仓库此前没有任何翻译完整性测试。新增 `CTP-34`（`coding-plan-entitlement-presentation`，原拟编号 CTP-24 与既有团队订阅用例重号，已改）：依次切到 ja/ko/ru/es/pt/tr/id/hi，断言语言切换生效、额度横幅回落为英文、含余额百分比、不露消息 key 与未替换占位符、不横向溢出、关闭按钮不被遮挡。**它验证降级后的可用性，不断言翻译完整**。Windows 回放 `desktop-e2e-20261210-143715-595` 为 1/1；整组复跑 `desktop-e2e-20261210-155222-715` 为 15/15、退出码 0（既有 14 例全过 + CTP-34）。首轮 `143521-646` 失败是用例沿用只认 Close/关闭的关闭按钮选择器，其它语言下 `common.close` 已本地化，属用例缺陷；整组首跑 `144937-946` 失败于新用例开头恢复目标项目超时——探针 `145700-215`、`145909-405` 证实窗口宽度与前序独立草稿都不影响工作区恢复，前序用例结束时活跃的是 `.zcode/workspace/draft-*` 草稿，`activeWorkspacePath` 不等于项目路径，而 `CTP-CREDITS-CONVERSATION`（HEAD 已有）以 480 宽收尾且不恢复。已为会话入口新增 `prepare(..., "conversation")` 分支：只等主界面可操作，再由用例从侧栏新建草稿，不依赖上一个用例的导航状态；并在用例内固定 1100×900 视口、结束后恢复，最窄窗口仍由 `CTP-CREDITS-CONVERSATION` 覆盖。是否补翻译另行决定，未改任何文案。
- [x] 复跑 Desktop `settings/providers/provider-builtin-refresh.test.ts`、`settings/providers/coding-plan-entitlement-presentation.test.ts`。浏览器执行 `node --test packages/ui/test/browser/manual-review/pending/model-relay.test.mjs`，使用 `CHROME_EXECUTABLE_PATH` 指定已安装的 Chrome。验证模型接力候选、阈值、顺序和保存，以及领域层未知额度保持策略。本轮按既有范围验收接力设置与领域逻辑。证据（2026-12-10 Windows）：Provider 刷新 `desktop-e2e-20261210-120900-162` 为 1/1；权益展示 `desktop-e2e-20261210-125944-175` 为 14/14（复跑前为 2 通过 12 失败，修复了网关路径、语言隔离、模型弹层收尾三处测试基础设施问题后才通过）；模型接力浏览器用例单独运行 1/1；领域层 `packages/shared/test/modelRelay.test.ts` 18/18，含额度未知时保持当前模型与未知候选作兜底。均退出码 0。

**交付**：本机与对端状态截图、配置层差异和额度矩阵。[焚诀行为差异](../../docs/fen-jue/behavior-deltas.md) · [模型接力规格](../../docs/fen-jue/model-relay.md)

### T10 产品身份、安装器与 OTA 验签

- [ ] 合并 `packages/desktop/electron-builder.config.js`、`src/main/autoUpdater.ts` 和实际 NSIS 变更。按 [发布与验签规格](../../docs/desktop/fen-jue-product-identity.md) 核对产品身份、构建期 URL、`receivePreviewUpdates`、已签名通道以及安装路径。检查上游 Windows Authenticode 条件与焚诀信任链分别按产品配置可达，保留已验证的 per-user 安装、UAC 内外层交接及安装互斥。
  - 2026-12-10 源码核对完成（未出包）。产品身份由 `desktopProductIdentity` 一个对象驱动，appId、productName、artifactName、deb/rpm/pacman 包名都取自它。两条 Windows 信任链按产品分别可达：上游 4.2.0 把官方的 Authenticode 验签从下载回调挪到退出前（`autoUpdater.ts` 第 2071–2074 行把 `verifyUpdateCodeSignature` 置空，第 752 行在 `quitAndInstallUpdate` 里对 NSIS 实际启动的文件验签），焚诀的 Ed25519 在下载完成时做、退出前跳过 Authenticode（`shouldVerifyWindowsUpdateSignature()` 返回 `ZCODE_PRODUCT_FLAVOR !== "fenjue"`）。说明：那处置空不按产品分支，官方 Windows 包也受影响，这是上游的设计变更，焚诀不发布官方 Windows 包。Authenticode 签名由 `ZCODE_ENABLE_WINDOWS_SIGN=1` 显式打开，焚诀构建不设即不签。NSIS 安装路径与规格一致：`oneClick: false`、`allowToChangeInstallationDirectory: true`、未设 `perMachine`（per-user）。未验：候选包内行为与 UAC 内外层交接，归 T12。
- [ ] 核对下载完成事件经 `publishDownloadedUpdate` 绑定实际下载条目，以其 `fenjueSigUrl` 验证包字节，旧清单兼容路径只取同一条目的 URL。准备签名不可取、签名损坏、错误条目和包字节不符的验证材料，均须在显示可安装前失败。
  - 2026-12-10 部分完成。已验发布门禁 `verify-fenjue-release.mjs`（签名之后、stage 之前的那道关卡），用 4.0.41 真实发布产物的副本在临时目录逐项破坏：原样放行；签名不可取 2/2 拒绝（删 `.sig`；去掉 `fenjueSigUrl` 且无 `.sig`）；签名损坏 3/3 拒绝（非法 base64、截断、翻转首字节）；错误条目 1/1 拒绝（`fenjueSigUrl` 指向不存在的条目）；包字节不符 3/3 拒绝（改包末字节、改条目 `sha512`）。旧客户端兼容报告 4/4：能发现 AppImage 在前导致 deb 用户验签失败，`--prefer deb` 后翻转。客户端侧 15/15：验签入口实际调用的两个真实函数用 4.0.41 的真实包与真实 `.sig` 验证（`.sig` 经本地 HTTP 服务提供）。签名地址解析 6/6——取实际下载条目、旧清单回落同一条目的 `url + ".sig"`、Linux 双格式不受清单顺序影响、非法 `fenjueSigUrl` 不取、下载条目缺失返回 `null` 供调用方拒绝、含空格文件名百分号编码且幂等；`verifyDownloadedUpdateFile` 9/9——真实包通过，签名不可取 3 种（404、连接被拒、空内容）、签名损坏 2 种（非法 base64、截断）、错误条目、包字节改 1 字节均抛错。未验：编排函数 `publishDownloadedUpdate` 本身（`ZCODE_PRODUCT_FLAVOR` 分支、`macVerifyInFlight` 并发保护、失败交给 `handleAutoUpdateFailure` 后不进入「已下载」）依赖打包态常量与 electron-updater 内部状态，需在候选包内验证，归 T12。说明：只改顶层 `sha512` 时门禁放行，经核对属设计如此——`electron-updater` 的 `getFileList` 在 `files` 非空时不读顶层 `path`/`sha512`（标记为 deprecated），焚诀清单始终带 `files`。
- [x] 验证 `packages/desktop/scripts/verify-fenjue-release.mjs` 及实际发布脚本的调用顺序。预览版本在届时 stable 基线上加一后加 `-a`，验证预览设置关闭和开启的请求路径和 prerelease 比较。
  - 2026-12-10 已验。从 `autoUpdater.ts` 抽取真实函数转译求值（不引入 electron）：预览设置到请求路径 7/7（关闭不改写、开启把 `/current/` 换成 `/current-preview/`、三端一致、未注入 URL 的官方通道不动、幂等）；prerelease 比较 8/8（`4.0.33-a` 保留预发布号、`4.0.33-a < 4.0.33`、stable 基线 4.0.32 不视为降级、已装正式版不会被推同号预发布）；版本号策略 3/3。Windows 发布脚本 `release-win.ps1` 的顺序与规格一致且每步失败即终止：版本核对 → 签名 → 清单绝对化 → 门禁 → `SHA512SUMS` → stage/upload/seal，promote 不在脚本内。缺口：该脚本的 `stage` 未带 `-channel`，只能发 stable；发布器 CLI 本身支持 `-channel stable|preview`（默认 stable，通道写进已签名清单），Windows 侧目前无法走预览通道。未核对：macOS/Linux 的 `fenjue-release-nix.sh` 不在本机。另：三端发布脚本均未入库（`build/release/` 被 gitignore，`release-win.ps1` 在用户主目录），入库的只有门禁脚本与发布器源码。

**交付**：官方/焚诀更新分支清单、签名和拒绝用例、Windows 安装检查项。

### T11 集成提交与源码门禁

- [ ] 用 `git diff --name-only --diff-filter=U` 确认冲突清零。逐项签收第 5 节历史冲突与本轮新增冲突，复查自动合并中的 lockfile、schema、品牌、包配置和远端协议。审阅相对两侧父提交的差异，确认两侧行为都有对应验收。
  - 2026-12-10 冲突清零已确认：未合并路径 0、未合并索引项 0；合并提交 `9b4777aee` 双亲为 `e47f28b55` 与 `82a618d43`，与 T01 一致；重算冲突清单 23 个文件与第 5 节一致。双侧差异审阅已覆盖四块（均为静态审阅）：配对路由（3 个冲突文件两侧行为并存）、Worktree 归属（归属逻辑与上游逐字节一致）、手机远端更新（28 个文件存在，5 个相对上游有改动都是保留配对分支所致）、系统文件打开（9 个上游文件与快照逐字一致）。其余冲突文件（数据目录迁移、autoUpdater、设置页、i18n 等）未逐一审阅。
- [ ] 在桌面 E2E 构建前运行 `pnpm typecheck`，再运行 `pnpm lint`、`pnpm architecture:check --changed`、`pnpm db:schema:check` 与受影响的包测试。复核 React Hooks 诊断，忽略路径按 [专项规则](../../docs/testing/react-hooks-lint.md) 补扫。Desktop 单文件按包入口执行 `pnpm --filter @zcode/desktop exec wdio run wdio.conf.ts --spec <包内路径>`；多文件按 E2E 工作流设置 `ZCODE_E2E_SPEC`，核对 manifest。
  - 2026-12-10 已执行：`pnpm db:schema:check` 两个基线库均 compatible、退出码 0。受影响工程测试按 `--scope worktree`（基线 HEAD，未提交改动）选中 33/190，130 用例全部通过、退出码 0。React Hooks 专项补扫按文档的独立配置对 11 个源码目录扫了三遍（合并前焚诀主线 457 条、上游快照 446 条、当前 441 条），按「文件 + 规则 + 规范化消息」取差集：**当前相对合并前新增 0 条、消失 16 条**，`rules-of-hooks` 保持 18 条不变。注意：直接用原始消息做键会得到「新增 8 条」的假阳性，因为 oxlint 列依赖名时顺序不稳定。未执行：`ZCODE_E2E_SPEC` 多文件运行与 manifest 核对。
- [ ] 建立双亲合并提交，记录父 SHA 和独立修复提交，按实际仓库合同执行 `pnpm verify:pre-push`。确认 changed-scope 的基线覆盖整个集成差异。受影响工程测试另以固定私有 SHA 运行 `pnpm test:engineering:affected --base <私有SHA>`，保存实际测试清单。工程与 runtime 验收分别签收，缺测、跳过和基线失败如实记录。

**交付**：候选 SHA、门禁结果、实际运行的用例与已知差异。

### T12 三端构建和实机升级

- [ ] 同一候选 SHA 在规定主源码目录构建 macOS arm64、ROG-9 Windows x64、rog9-wsl Linux x64。核对工作区状态、构建输入、包内产品身份和版本，产物归集 `build/fenjue-releases/<ver>/<platform-arch>/`。核对校验和、大小、签名、清单绝对 URL 和实际包条目，按产品合同完成 Windows 签名交接。
- [ ] 用各端**已发布的来源包**在隔离环境通过现有测试发布入口执行「携旧数据启动 → 下载 → 验签 → 安装 → 冷启动 → 打开并继续旧任务」，记录来源版本、目标版本和候选 SHA。开工时落实该测试入口及旧包、旧 blockmap 的取得方式；入口缺失时单独标记 OTA 待验并先完成其余实装项目。macOS/Windows 具备匹配旧 blockmap 时须记录差分下载；整包回落按原因单独登记。Windows 核对原安装路径、HKCU 与 UAC；Linux 在 550w 或行渊验证 deb、签名条目和提权；分别记载旧 AppImage 用户迁移路径。
- 2026-12-11 M8 Windows x64 单机预览实装：在 ROG-9 主工作区基于 `integration/zcode-4.2.0`（HEAD `e11aaa2a8`，含当时未提交改动）构建焚诀 `4.0.42-a`。打包退出 0，运行时依赖及包体大小检查通过。M8 安装前核对 EXE SHA512，NSIS 退出 0，`app.asar` SHA256 与本机构建一致。16:12 在 M8 会话 1 复验，UI Automation 找到一个可见应用主窗口并确认停在首次登录页；配对端口对本机回环连接可达，监听地址覆盖本机接口。测试账号登录、迁移和续聊待验。此前一加手机及 ROG-9 到 M8 局域网配对 TCP 端口探测均超时，具体网络拦截点未确认，手机同会话与断线恢复待验。此包为未签名单机验证包，发布通道未切换。
- 16:12 之后再次从 ROG-9 向 M8 候选版的局域网配对端口建立 TCP 连接，连接成功。手机端连接和实际配对尚待复验。
- [ ] 在候选客户端上验证 T10 的拒绝用例及预览开关。联验已装手机端对新 Host 的重连、历史和继续执行，至少保留一次断网期间仍运行的恢复证据。演练「旧客户端 + 迁移前快照」冷启动，确认恢复后的旧任务可读。

**交付**：三端实装报告、差分/整包记录、脱敏验签日志、手机联验及恢复记录。

### T13 预览发布、主线纳入与回填

- [ ] 放行前核对三端报告、上一版入口清单摘要、预案与授权。按 [发布合同](../../docs/desktop/fen-jue-product-identity.md) 签名、校验、stage、上传、封存版本目录，再按 `promote -expected <旧摘要> <platform> <version>` 切对应已签名通道。Windows 由 ROG-9 上传，macOS 由构建机上传。保留历史包与 blockmap。
- [ ] 切换后复核 `current-preview/<platform>/`、包地址与签名，确认 stable 入口摘要仍与切换前一致。若候选验证后转正，以正式版本号重建、验收并走 stable 发布流程。
- [ ] 发生验签拒绝异常、错误通道、安装路径变化、数据损坏或配对会话丢失时停止后续晋级。按发布合同恢复对应通道的上一份清单并复核摘要；已升级设备按 T12 的恢复演练处理本机应用与数据。主线若已纳入，走正常提交回退流程，保留合并历史。
- [ ] 回填 [4.2.0 更新记录](../上游与焚诀更新/ZCode4.2.0更新记录.md) 的实际合并时间（含时区）、父提交、集成和主线提交、三端工件与各阶段验收，区分预览发布和 stable 晋级。

**交付**：切换前后摘要、发布与回退证据、上游合入时间记录。

## 5. 历史冲突处理分派

以下 23 项是旧基线试合结果。T01 按实际路径重算，重名文件以试合输出的完整路径为准。Git 自动合并的共同修改路径同样按所属任务复核。

| #   | 历史冲突文件                                  | 任务 | 判定依据                                                                     |
| --- | --------------------------------------------- | ---- | ---------------------------------------------------------------------------- |
| 1   | `00-tool-change-chain.md`                     | T02  | 按合并后的工具变更入口与准入规则核对两侧指令                                 |
| 2   | 会话库 `migrations.ts`                        | T03  | 两条完整迁移 ID、已发布 SQL 和历史账本                                       |
| 3   | `session-store.test.ts`                       | T03  | 两侧旧库升级和冷重启的回归断言                                               |
| 4   | `attachment-media-resolver.ts`                | T08  | 解析目标身份与本地／对端媒体来源                                             |
| 5   | `media-attachment-path.ts`                    | T08  | 实际字节落点与引用路径一致                                                   |
| 6   | `electron-builder.config.js`                  | T10  | 产品身份、包目标、文件关联、安装与签名配置                                   |
| 7   | Desktop `src/host/index.ts`                   | T06  | attachment 与 owner/lease 路由；T04/T05/T07 联审启动、Worktree、远端更新入口 |
| 8   | Desktop `src/main/autoUpdater.ts`             | T10  | 实际下载条目、验签失败状态和通道分流                                         |
| 9   | Desktop `src/main/index.ts`                   | T06  | Main/Host 生命周期；T04/T05/T08 联审数据迁移、退出守卫与系统文件入口         |
| 10  | `e2eSpecAdmission.test.ts`                    | T02  | 保持新增测试和既有准入约束                                                   |
| 11  | `settingService.ts`                           | T09  | 配置唯一写入路径，产品默认档与迁移；T04/T10 联审数据根和预览设置             |
| 12  | `channels.ts`                                 | T06  | 调用端与注册端契约一致；T07/T08 联审远端更新及附件                           |
| 13  | `SettingsPage.tsx`                            | T09  | 模型接力与新额度入口；T06/T10 联审配对与预览开关                             |
| 14  | `ComposerModelMenu.tsx`                       | T09  | 有效模型、思考档、对端归属和选中态                                           |
| 15  | `useUsageEntitlement.ts`                      | T09  | 以目标设备和账号获取额度，拒绝结果串用                                       |
| 16  | `en-US.ts`                                    | T09  | 合并新增与自有文案键，核对其他语言                                           |
| 17  | `zh-CN.ts`                                    | T09  | 同一业务字段译名统一，区分额度与购买资格                                     |
| 18  | `SessionPane.tsx`                             | T09  | 会话提示、附件与路由绑定；T06/T08 联审                                       |
| 19  | `useV4SessionQuotaBanner.ts`                  | T09  | 提示遵循会话及对端权益，切换后清理旧状态                                     |
| 20  | `architecture-policy.yaml`                    | T02  | 依赖方向、受管目录与准入条件                                                 |
| 21  | 根 `package.json`                             | T02  | 包脚本、实际依赖及锁文件同步                                                 |
| 22  | `conversation-session-case-catalog.md`        | T02  | 用例 ID、场景与 fixture 对应                                                 |
| 23  | `conversation-session-e2e-coverage-matrix.md` | T02  | 验证状态、执行入口和覆盖证据对应                                             |

## 6. 排期与进度

原方案预留 3–5 个工作日，其中源码整合和工程门禁约 1–2 天，旧库迁移、三端实装与手机联验约 2–3 天。T01 重算后按实际冲突量校正工期；上游对象获取、跨机时段、签名交接与预览观察单独记录等待时间。

完成度按 13 项施工任务的整项签收统计，当前数字见文首[任务清单](#任务清单)。T12 须三端和手机联验均通过后才签收，T13 分别登记各项授权范围内的上线状态。需要延期的验收附上具体环境、阻塞证据与剩余动作。

## 7. 本地集成证据（2026-12-09）

私有主线为 `e47f28b5561d6811bb83996dd7c1dd4f78d8279e`，上游为 `82a618d43999f50b22115cfba5d602ec2c6b9e8b`，共同祖先为 `a4b4445141eb7d3b3e99eada9292775383bfc44e`。从 Mac 主源码目录验证官方提交属于 `upstream/main` 历史，核对版本和时间后按 SHA 取回。两个父提交在本地集成分支合并为 `9b4777aeef9f7ac043a4f4bf15f1492c022de3d4`。源码合并保留焚诀版本 4.0.41，正式版本号仍按发行线核定。

| 任务 | 已有证据                                                                                                                                                                                                                                                                                                                                                               |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T01  | 新基线试合退出码 1。焚诀变更 598 路径，上游变更 1,315 路径，重叠 102 路径。实际 23 个冲突与历史清单一致，提交前 `git ls-files -u` 为空。                                                                                                                                                                                                                               |
| T02  | `pnpm install --frozen-lockfile`、架构检查通过。准入与产品身份工程用例 47 项通过，包含根 npm 锁文件版本检查。                                                                                                                                                                                                                                                          |
| T03  | CLI 会话库和逐迁移边界共 91 项通过，`pnpm db:schema:check` 通过。夹具模拟共同基点、仅焚诀 0027、仅上游 0027，并验证两条账本、历史行、归属及续跑数据。                                                                                                                                                                                                                  |
| T04  | Main 分别传递 App 根和 CLI 实例启动根。Windows 已验证默认库和自定义库续聊、并发显式启动根隔离、双产品默认根隔离、提交后清理失败的冷启动恢复，以及焚诀换根后用户级 MCP 的启停和冷重启。Main 和 Host 的 MCP 项目级与兼容目录回落探针通过。此前完整规格记录的空目标保存后立即冷启动失败，现由 `desktop-e2e-20261211-043032-079` 定向复验 1/1、退出码 0。CDD03 busy 拒绝由 `desktop-e2e-20261211-042106-306` 定向复验 1/1、退出码 0。当前确认 `packages/desktop/src/host/index.ts` 的 Host 迁移成功后立即回报，`packages/desktop/src/main/index.ts` 随即 settle Renderer；Main 未通知其他窗口 Host、未冻结服务通道，也不阻止后续 Host 创建。故设置页虽提示重启生效，保存成功后旧 Host 仍可写其启动时的旧根，重启时目标副本可能缺少这段新增数据。下一步按 `docs/desktop/configurable-data-directory.md` 先由 Main 建立跨窗口唯一的 migrating/restart-pending 状态，等待全部 Host 屏障确认；再做 E2E：两个窗口 Host 同时启动、空闲时从一窗迁移，在另一窗和迁移窗尝试发消息及改 App 设置，断言提示需重启、旧根索引/任务/日志无变化、目标保留历史；模拟任一 Host 不确认时迁移不提交且已锁 Host 解锁；最后冷启动新根并续聊。 |
| T05  | 合入上游 Worktree 归属与退出守卫。生命周期工程测试 6 通过、1 跳过。修正 Windows 远程身份夹具，CLI Worktree 10 项通过。                                                                                                                                                                                                                                                 |
| T06  | 合并 Host、配对通道与会话入口，保留对端项目单跳通知。Codex CLI 协议回归 24 项通过，Windows 单次默认 5 秒预算有 1 项超时，复跑使用 20 秒。                                                                                                                                                                                                                              |
| T07  | 合入手机侧远端更新入口。Source Server 更新和断连夹具通过。远端目标检查因本地无 private queue 而跳过。                                                                                                                                                                                                                                                                  |
| T08  | 合并桌面附件通道、系统文件关联、扩展入口与 CLI 媒体逻辑。CLI 附件冷恢复 24 项、媒体能力投影 28 项通过，Windows 浏览器夹具路径门禁 8 项通过。Windows 桌面附件 E2E 使用 VS 2026 通过原生预构建，用例首次运行 1/1 通过。                                                                                                                                                  |
| T09  | Provider 规则测试 29 项、模型接力 Edge 浏览器用例 1 项通过。保留对端作用域，内存请求身份与持久缓存分别绑定。                                                                                                                                                                                                                                                           |
| T10  | 源码保留按产品选择的原生 Authenticode 与 Ed25519 验签，Windows NSIS 编译夹具与原版 app-builder-lib 模板的插入、幂等及还原检查通过。VS 2026 定向运行原生验签 3 项通过、2 项跳过。                                                                                                                                                                                       |
| T11  | 已建立双亲本地提交。根类型、架构、schema 和 lint 通过，lint 为 0 错误、1,449 条告警。Windows 显式全量工程复跑 1,229 通过、0 失败、42 跳过，退出 0。按私有主线 SHA 模拟 pre-push 时，affected 选择 190/190 被跳过。                                                                                                                                                     |
| T12  | 待施工。                                                                                                                                                                                                                                                                                                                                                               |
| T13  | 实际合并时间已写入更新记录。                                                                                                                                                                                                                                                                                                                                           |

T08 定向回归首轮 18 通过、6 失败。五个路径引用用例的冷恢复结果包含已持久化的用户消息时间，调整夹具后按账本中的创建时间验证，并逐项比较其余内容。页数恰好达上限的本地 PDF 在合并后被投影为 `[File: source: …]`，恢复 PDF 专用标签后，短 PDF 的原件和路径、超限 PDF 的引用文字及其实际文件均通过实时与冷恢复断言。`attachment-resume-wire.test.ts` 复跑 24/24，`media-capability.test.ts` 复跑 28/28。

工程全跑首轮为 1,211 通过、18 失败、42 跳过。后续产品身份、E2E 路径门禁及固定哈希资产均已各自复跑通过。原安装依赖中的 NSIS 模板在开工前已被修改，仓库测试仍在该副本上失败，独立下载原始锁定版模板后核对通过。其余失败涉及 Windows 创建符号链接、官方数据导入权限断言、插件准入的路径分隔符、Git 临时配置访问 `nul`、Windows 入口 shim 构建。未将首轮总计改写为通过。

插件 E2E 准入定向复跑首轮 3 通过、1 失败。dry-run 退出 0，脚本用 node:path.relative 生成 Windows 原生反斜杠，而测试固定匹配正斜杠。测试改用 node:path.join 构造当前平台的预期目标路径，复跑 4/4 通过，包含缺少人工审核确认时拒绝 --apply 的断言。

遥测字段契约定向复跑首轮 0 通过、9 失败，均停在夹具的 `git init -b test`。Git for Windows 2.52.0 的单变量对照显示，`GIT_CONFIG_GLOBAL` 指向 Node 的 Windows NUL 设备路径时，Git 报 `Invalid argument` 并退出 128；改指向真实空配置文件后退出 0。夹具将该文件放在临时仓库外，继续隔离用户全局配置。原命令复跑 9/9 通过。

定向复跑 Windows 入口 shim 的重复构建子进程，捕获 stderr `CMake Error at CMakeLists.txt:4 (project): Generator Visual Studio 17 2022 could not find any instance of Visual Studio.`。CMake 配置退出 1，脚本抛出 `Windows entry shim CMake failed: 1` 并以 1 退出，测试在比较 EXE 字节之前失败。显式指定 VS 18 生成器和 VS 自带 CMake 后仍报找不到实例。`vswhere -all` 查到 VS 18 实例，但 `isComplete` 和 `isLaunchable` 均为 `False`。重复构建的字节一致性仍待在可用的 MSVC 环境验证。

后续本地提交 `9d1f3bed3` 统一启动语言的数据根，并修复两组跨平台测试夹具。`496717315` 对打包清单涉及的 Gen UI 资源固定 LF，四个仓库 blob 的内容未改，Windows 哈希回归复跑通过。当前未推送，未执行三端候选包构建或通道发布。

补充浏览器夹具首轮为 18 通过、3 导航超时，分别落在配对计数、个人套餐提示与 Worktree 设置页的首次打开，超时前未进入业务断言，三项定向复跑仍超时。相关结果仅覆盖浏览器夹具。

### T11 全量工程复跑（2026-12-09）

Windows 使用仓库锁定的 Node 24.14.0 与 pnpm 10.33.2 显式执行 `pnpm test:engineering`，附加 default 和 JSON reporter，退出码 1。190 个规格中 182 通过、4 失败、4 跳过。1,271 项测试中 1,224 通过、5 失败、42 跳过。首轮失败 18 项，本轮剩余 5 项。原始控制台日志和 Vitest JSON 位于本机临时目录 `zcode-engineering-full-7215ca3214144a9cb2115442135ecceb` 下的 `raw.log` 与 `results.json`。

此前修复的插件 E2E 准入 4/4、遥测字段契约 9/9、产品身份 19/19、E2E 路径 8/8、Gen UI 资源哈希 1/1 均在全量运行中通过。桌面 E2E 准入规格 28/28 也通过。CLI 附件回归使用独立的 CLI 入口，既有定向结果见 T08。

| 失败规格                                         | 原始错误及核对结果                                                                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `e2eSharedStageCache.test.ts:109`                | `Error: EPERM: operation not permitted, symlink`，创建 renderer 快照目录链接失败。                                   |
| `officialDataImportEstimateProgress.test.ts:115` | `Error: EPERM: operation not permitted, symlink`，创建迁移夹具的 `cli-link` 失败。                                   |
| `officialDataImportEstimateProgress.test.ts:142` | `promise resolved "'import'" instead of rejecting`。夹具调用 `chmod(0o000)` 后复制成功，未触发预期的不可读文件错误。 |
| `nsis-install-section-patch.test.ts:55`          | `expected false to be true`，首次调用返回 `changed: false`。当前安装的模板已含 `zcode-installer-details-v1` 标记。   |
| `preinstalledEntryShim.test.ts:310`              | `expected 1 to be +0`。同轮隔离复跑捕获到 CMake 获取 `VCTargetsPath` 时的 `MSB8020`，缺少 VS 2022 的 `v143` 工具集。 |

本机现可显式使用 VS 2026 生成器。独立临时目录内两次 shim 构建成功，EXE SHA-256 均为 `57B11BE5C03567110071F7F3BD3F56BCDC75F77657346CD361DB72C5A756593F`。同一生成器下原生验签测试退出 0，3 项通过，2 项因缺少嵌入签名及目录签名夹具跳过。以上为定向验证，全量工程原始结果仍保留。T08 桌面定向复跑结果见下节，三端实机验证待执行。

### T11 Windows 入口 shim 定向复跑（2026-12-09）

设置 `ZCODE_WINDOWS_VS_GENERATOR='Visual Studio 18 2026'` 后执行 `pnpm test:engineering packages/desktop/test/preinstalledEntryShim.test.ts`。首轮 15 项通过、1 项失败，退出码 1。重复构建子进程已退出 0，失败位置推进到第 311 行的 EXE 字节比较（`expected false to be true`）。套件优先复用已有 EXE，首轮没有采集原 EXE 的哈希或编译器版本。

保留首轮生成的 EXE，以同一生成器再跑一次完整规格。16 项全部通过，0 失败、0 跳过，退出码 0。「重复构建产出相同字节，入口替换判断才可靠」实际执行并通过，耗时约 6.14 秒。复跑前后的 SHA-256 均为 `57B11BE5C03567110071F7F3BD3F56BCDC75F77657346CD361DB72C5A756593F`。两次日志、Vitest JSON 和复跑前后哈希保存在本机临时目录 `zcode-shim-vs2026-4duil4c4.hls`。全量工程回归仍以原始报告为准。

### T08 Windows 桌面附件 E2E 复跑（2026-12-09）

在 Windows 主源码目录将 `ZCODE_WINDOWS_VS_GENERATOR` 设为 `Visual Studio 18 2026`，将 `ZCODE_E2E_SPEC` 设为 `./test/e2e/conversation-session/attachments/conversation-session-v4-attachment.test.ts`，执行 `pnpm --filter @zcode/desktop exec wdio run wdio.conf.ts`。CMake/MSBuild 生成 `zcode-runtime-host.exe` 和 `zcode-installer-process-helper.exe`。生命周期记录中 `prepare:desktop-build`、`prepare:agent-build`、`prepare:plugin-cache` 与 `prepare` 均为通过，WDIO 退出码为 0。

Manifest 显示请求和实际配置均为目标规格。唯一用例「仅附件首发 → edit 删除一个 → active branch 与 provider 仅保留剩余 ref」首次运行通过，0 失败、0 跳过，测试体耗时 6.997 秒。用例验证两个 PNG 经粘贴和分块上传后可在空正文下发送、已发送图片的 Blob 预览可打开，以及编辑删除首图后当前分支和 provider 回放夹具所见请求均只保留第二个引用。系统文件关联投递、多窗口切焦、对端路径不可见和 Chrome 扩展仍待实测。

本机证据目录为 `packages/desktop/.e2e-artifacts/desktop-e2e-20261209-140844-018/`，含 `manifest.json`、`lifecycle-events.ndjson`、`test-results.ndjson` 与 `summary.md`。原始 WDIO 日志位于本机临时目录 `zcode-t08-windows-0jm40qip.yt0/wdio.log`。

### T04 Windows 数据目录迁移 E2E（2026-12-09）

使用 VS 2026 通过原生预构建，执行 `conversation-session-configurable-data-directory.test.ts` 完整规格，退出 1，4 项通过、3 项失败、1 项跳过。CDD05 取消退出后保存、CDD07 拒绝已变化目标、CDD10 拒绝目录链接和悬空链接均通过。CDD10 的文件符号链接用例因 Windows 当前权限跳过。

| 失败用例               | 实际进度和失败点                                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CDD01 空目标换根       | 保存结果、启动指针、目标目录 canary 和任务库通过。测试误要求正常保存后仍存在完成凭据，停在重启前。现行规格要求路径提交后立即清理标记，清理失败时才留给冷启动核验。       |
| CDD07 坏库取消与确认   | 已打开原生确认框，但断言采样时启动设置的 `setting.json.lock` 仍存在。尚未确认锁持有者，取消保留和确认续迁未执行。                                                        |
| CDD08 健康目标与源写锁 | 源写事务期间保存成功，目标库字节、sidecar 和源目标记录断言通过。重启已打开新数据根下的默认会话目录，等待旧项目工作区的测试辅助函数超时。重启后的设置和任务库断言未执行。 |

本机证据目录为 `packages/desktop/.e2e-artifacts/desktop-e2e-20261209-142239-941/`，含 manifest、生命周期、逐用例和汇总报告。原始日志位于本机临时目录 `zcode-t04-cdd01-jpwchiea.ksz/wdio.log`。

CDD01 改为断言正常保存后凭据已清理。首次单例复跑 `desktop-e2e-20261209-142852-008` 通过该断言并完成重启，随后复现 CDD08 的旧工作区等待超时。两处测试改用现有重启辅助函数，等待新根下的默认会话，再通过既有入口验收原项目或设置。

第二次完整规格 `desktop-e2e-20261209-143329-038` 退出 1，6 通过、1 失败、1 跳过。CDD07 两项和 CDD08 完整通过。CDD01 在旧进程退出屏障遇到 `Get-CimInstance Win32_Process` 调用失败。复用同批桌面及 Agent 构建产物的 CDD01 单例 `desktop-e2e-20261209-143748-871` 跨过退出屏障，从侧栏打开原任务后 Agent 报 `Session not found`，原历史断言超时，退出 1。

Agent 的 SQLite 启动事件将会话库路径取 SHA-256 后作为 `databaseId`。复算两条路径的摘要，确认重启前打开隔离 HOME 的 `.zcode/cli/db/db.sqlite`，重启后打开新 App 根下的同名库。Main 将切换后的 App 根作为 `ZCODE_DATA_BASE_DIR` 下发给 Host，CLI 默认会话库按该变量求值。这条链路同时存在于合并前的焚诀基线。CDD01 要求用户通过设置切换 App 根时保留原 CLI 会话库，两条规则需要明确各自的配置入口，同时保留启动时显式隔离数据根的双实例语义。

实现按 T04 规格固定实例启动根，并由本地 Host 传给 Agent。CLI 用户配置、默认会话库和 Host 引导的只读探测使用该启动根，App 任务索引仍随选中根切换。CLI 会话存储规格 63/63 通过。隔离路径探针验证了旧用户配置中的自定义库、显式环境覆盖、历史默认字面量以及缺配置时各启动根的默认库。

Windows 使用 VS 2026 定向运行 CDD01，报告 `packages/desktop/.e2e-artifacts/desktop-e2e-20261209-145053-174/summary.md` 记录 1 通过、0 失败、0 跳过，退出码 0。原任务恢复旧历史并续聊完成，App 任务索引仅在新根推进。Agent 重启前后使用原 CLI 会话库，SQLite `databaseId` 一致。

自定义库场景复用 CDD01 和 VS 2026，使用独立的 `ZCODE_E2E_HOME_DIR`。在 WDIO 重建隔离 HOME 后、首次启动 Electron 前，将启动根 `.zcode/cli/config.json` 的 `storage.sessionDbPath` 设为同目录下 `cdd01-custom.sqlite` 的绝对路径，并以该文件替换用例的库存在性断言。模型响应使用既有回放。切换 App 根并完整重启后，侧栏打开同一任务，旧历史可见，续聊完成，任务索引仅在新 App 根推进。报告 `packages/desktop/.e2e-artifacts/desktop-e2e-20261209-145717-923/summary.md` 记录 1 通过、0 失败、0 跳过，退出码 0。

保存和冷启动前后的 Agent 日志分别记录了 `session` 库的 SQLite `ready` 事件。两次 `databaseId` 均为 `3832b994b5fc3b649da4cc0627d688ab123b4bf7b2e189d98098680762ca22ed`，与配置中自定义库绝对路径的 SHA-256 相符。本机临时目录 `zcode-t04-custom-db-dezt0kl4.5xe` 留存 `wdio.log` 和 `database-id-evidence.json`。运行后撤下临时夹具改动。

Windows 并发双实例复用同批桌面及 Agent 构建产物和 CDD01 回放。两个 WDIO runner 各有独立 E2E HOME，分别映射为不同的 `ZCODE_DATA_BASE_DIR`。双方创建任务并完成首轮后才放行 A 保存新 App 根和完整冷重启。A 的 Electron PID 从 56444 变为 81972，B 始终为 111072，且 B 的启动设置未选择新根。重启后两个实例均在原 task ID 下恢复历史并续聊，双方的任务列表、App 任务索引和 CLI `session` 表均没有对方的任务。A 的 App 任务索引只在新根推进。

两个 runner 各 1/1 通过、退出码 0。A 的冷重启前后均有会话库 `ready` 事件，`databaseId` 一致，均匹配 A 原启动根的库路径摘要。B 冷启动时记录了与 A 不同的库路径摘要，并在 A 重启后以原进程续聊、通过原库行断言。报告分别位于 `packages/desktop/.e2e-artifacts/desktop-e2e-20261209-150337-973/` 和 `packages/desktop/.e2e-artifacts/desktop-e2e-20261209-150338-119/`。本机临时目录 `zcode-t04-dual-kctmiisj.pai` 留存两个原始日志、执行版用例和 `database-id-evidence.json`。临时夹具已撤下。A 的测试后清理扫描出现 CIM 警告，业务断言和冷重启退出屏障已通过。

同一 HOME 的 Windows 双实例复跑使用同批桌面与 Agent 产物。ChromeDriver 启动前向两个实例注入共同的测试 HOME、USERPROFILE 和 Electron home，保留不同的 ZCODE_DATA_BASE_DIR、Chromium profile 和清理目录。首轮停在设置页展示值断言。输入框未选目录时显示共同 home，复跑按此检查，并独立断言真实启动根、开库路径及任务索引。项目记忆页不在本轮双实例断言范围。

复跑 A、B 各 1/1 通过，退出码均为 0。Electron 冷重启前后的进程内采样确认三个 HOME 值一致、两个启动根各自保持原值。仅 A 保存新 App 根并冷重启，PID 从 15700 变为 29504，B 保持 PID 61444 且无选中根。A 的两次 SQLite ready 事件均匹配原启动根的 databaseId，B 的启动摘要与 A 不同，且 A 重启后 B 继续用原库续聊。两边在各自原任务恢复历史并完成后续对话，任务列表、App 任务索引和 CLI session 表均排除了对方任务。A 的任务索引仅在新 App 根继续更新。

本机证据目录为 packages/desktop/.e2e-artifacts/desktop-e2e-20261209-151519-767/（A）和 packages/desktop/.e2e-artifacts/desktop-e2e-20261209-151520-050/（B）。临时目录 zcode-t04-shared-home-rerun-z35bu4hp.hy4 留存 WDIO 原始日志、执行版夹具和 database-id-evidence.json。工作区的临时夹具已按运行前文件哈希恢复。

Windows CDD01 EACCES 在隔离 HOME 中使用 VS 2026 构建并定向复跑。故障规则只在保存提交后的完成凭据删除处注入一次 `EACCES`。旧 Host 记录 `Committed migration receipt will be verified on next startup`，错误分类为 `permission_denied`。设置页返回保存成功，启动指针指向新根且迁移 ID 与完成凭据一致。退出屏障确认旧进程退出后凭据仍在，新实例启动后凭据已清除，原任务恢复历史并续聊完成，且任务索引仅在新 App 根推进。

Manifest 的 `requestedSpecs` 指向数据目录规格，逐用例与汇总记录 CDD01 EACCES 首次通过，1 通过、0 失败、0 跳过，WDIO 退出 0。本机证据在 `packages/desktop/.e2e-artifacts/desktop-e2e-20261209-152307-245/`，含 `test-results.ndjson`、`summary.md` 和 `runtime-logs/0-0/desktop/2026-12-09.log`。WDIO 原始输出另存于临时目录 `zcode-t04-receipt-d4n3b5ij.3bt/wdio.log`。

关闭故障注入后，用另一隔离 HOME 复用同批产物运行普通 CDD01，保存后和旧进程退出后均无残留凭据，冷启动续聊通过。报告 `packages/desktop/.e2e-artifacts/desktop-e2e-20261209-152606-836/summary.md` 记录 1 通过、退出 0。

### T04 双产品默认根与 MCP 冷重启（2026-12-09）

同一隔离 Windows HOME 下顺序运行 `production` 与 `fenjue` 编译身份的 Electron 候选产物，启动时未指定 `ZCODE_DATA_BASE_DIR`。两轮各创建一个完成的任务，任务列表、App 索引和 CLI 会话表均只发现本轮任务。ZCode 的实际库落在 `$HOME/.zcode`，焚诀落在 `$HOME/.fen-jue-home/.zcode`。两轮 Agent 的 SQLite `ready` 事件各自匹配对应的 CLI 库路径摘要。报告 `desktop-e2e-20261209-154620-783`、`desktop-e2e-20261209-154759-095` 各 1/1 通过，退出码 0。此处验收的是构建身份与默认数据落点，双产品安装包联验归 T12。

焚诀从设置页迁移 App 数据后冷启动，MCP 设置页仍读取实例启动根的用户配置。关闭后同一文件写入 `enabled: false`，下一次冷启动显示关闭；重新启用后该字段移除，再次冷启动恢复启用。最终设置页显示已连接和 1 个工具，Agent 记录 `mcp.server.connected`，本地 stdio 夹具收到 `initialize` 和 `tools/list`。两个数据根均无重复 `.zcode/.zcode`，新 App 根也无 CLI 目录。运行报告目录内保存 `t04-product-root-evidence.json` 和焚诀的 `t04-mcp-wire.ndjson`。运行版夹具和完整 WDIO 日志保存于本机临时目录 `zcode-t04-products-1hh014j2.p4b`，仓库内两份临时夹具已恢复到运行前的文件字节。

另用隔离文件系统探针分别调用 Main 的兼容读取入口和 Host 的 MCP 同步服务。两入口均验证三组配置优先级，6/6 通过。实例启动根的用户配置压过真实 HOME 的 `.agents/mcp.json`，项目 `.zcode/config.json` 压过项目 `.agents/mcp.json`，缺少主配置时分别回落。选中 App 根里放置的同名用户配置始终未被读取。证据位于同一临时目录的 `mcp-fallback-evidence.json`。

用恢复后的仓库夹具在另一隔离 HOME 复用焚诀候选产物，执行完整数据目录规格。`desktop-e2e-20261209-155144-598` 记录 6 通过、1 失败、1 跳过，退出码 1。普通 CDD01 的续聊和项目记忆通过。CDD07 第一项在首次确认框出现时发现 `setting.json.lock` 仍存在，`waitForDataBaseDirRecoveryDialog()` 的即时断言失败，取消及确认续迁未走到。锁持有者未确认，测试后现场没有残留该锁。文件符号链接用例因本机权限跳过，目录与悬空 junction 通过。逐用例结果和诊断现场分别保存在该报告目录和临时目录的 `full-data-home`。

随后复跑 `desktop-e2e-20261209-161637-732`：8 项中 6 通过、1 失败、1 跳过，退出码 1。CDD07 的取消/确认续迁和目标变化拒绝续迁均通过，故此前确认框出现时锁仍存在的问题本轮未复现；file symlink 仍因 Windows 权限跳过。唯一失败为“空目标保存后立即冷重启，App 使用新根且 CLI/项目路径不变”，报告将其归类为 Unknown，具体失败原因尚未从逐用例日志定位。当前 T04 首要动作是先定位并复现此失败，再补迁移前副本恢复；无需重复 CDD07 已通过的场景，除非失败复现改变其结论。

### T11 Windows 工程门禁复验（2026-12-09）

先以 VS 2026 定向复跑上次 5 个失败用例所在的 4 个规格，27 通过、4 失败。Shim 16/16 通过，两个符号链接用例仍报 `EPERM`，`chmod(0o000)` 仍未触发读取失败，NSIS 仍检测到已打补丁的模板。

共享缓存夹具改用运行时的默认目录链接类型，官方数据导入夹具在 Windows 使用 junction，复制错误由一次仅匹配指定源文件的 `EACCES` 触发。NSIS 本地已安装模板经比对，仅有已知安装阶段补丁及末尾换行差异，已备份并恢复锁定版 `app-builder-lib@26.17.0` 的原始模板。三个相关规格定向 15/15 通过。

随后以 VS 2026 显式执行 `pnpm test:engineering`，190 个规格中 186 通过、4 跳过。1,271 个用例中 1,229 通过、42 跳过、0 失败，退出码 0。缓存、数据导入、NSIS、shim 四个规格在全量中分别通过 6、5、4、16 项。类型、架构、schema、Lint 和 diff 检查通过，Lint 记录 1,449 条告警。本机临时目录 `zcode-t04-products-1hh014j2.p4b` 保留 `full.log`、`engineering-full.json`、定向结果和原 NSIS 模板备份。桌面运行时结果见 T04 的完整数据目录 E2E 复跑。

### 2026-12-10 开工验收

- T03 已签收。固定双亲的对应 SQL 与当前提交逐条对照一致。会话库 63 项、逐迁移边界 28 项和 schema 门禁均通过。另调用实际会话库入口验证四种 SQLite 夹具，三种旧库均可读写旧任务，二次开库账本稳定。

| 夹具起点 | 迁移前 0027 账本 | session / session_target 列数 | 二次开库 |
| -------- | ---------------- | ----------------------------- | -------- |
| 空库     | 空               | 0 / 0 → 28 / 16               | 通过     |
| 共同基点 | 空               | 27 / 13 → 28 / 16             | 通过     |
| 焚诀旧库 | 仅续跑           | 27 / 16 → 28 / 16             | 通过     |
| 上游旧库 | 仅项目归属       | 28 / 13 → 28 / 16             | 通过     |

四种起点迁移后均恰好保留两条完整 ID。运行账本按去除 SQL 首尾空白后计算，续跑迁移 SHA-256 为 `a46254705dc64af477c9695e8040ebff2d3d84feb6d8cc5a6563e1e10ab8d7c3`，项目归属迁移为 `ea9866cacfe9ee4712a4f4fbf2abcdc01d9b4699570cf101e7a4294aa5714947`。历史消息、项目归属和续跑值由旧库回归断言验证。实际旧发行包见 T12。

- T02 准入工程用例 28/28 通过。T10 签名及 NSIS 定向工程用例 14/14 通过，覆盖错签、缺签、包字节变化和模板检查。使用 VS 2026 构建原生验签器，使用本机 Edge 的嵌入式签名及 Windows cmd.exe 的目录签名作为只读样本，原生验签 5/5 通过、0 跳过。
- T04 上轮逐用例日志显示 CDD01 在 Electron 旧进程退出屏障调用 `Get-CimInstance Win32_Process` 失败，未执行冷启动后的业务断言。`desktop-e2e-20261210-014222-551` 的 CDD01 完整通过。CDD07 在首次确认框处再次观察到设置锁，取消和确认续迁尚待本轮重验，目标变化拒绝续迁通过。该批次的 Provider 仍出现相同的进程枚举错误，单独执行两种 PowerShell 的 CIM 查询各 3 次均成功，系统调用失败原因仍待定位。
- T11 当前工作区 typecheck、Lint（0 错误、1,449 告警）、架构边界、schema 和文档短语检查通过。工程架构测试 60 通过、1 跳过。固定私有 SHA 的 affected 选择为 190/190，按脚本规则跳过执行。实际 `pnpm verify:pre-push` 在工作区未提交检查处退出 1。候选尚未冻结。
- T06 Codex CLI 协议复验 24/24 通过。WT-21 后的 Windows 复跑默认 5 秒预算为 23/24，blocked goal 用例超时。使用 `--testTimeout 20000` 复跑为 24/24、退出码 0。
- T07 远端目标检查因本机没有 private queue 跳过。真实 SSH、WSL、Docker 与手机联验仍待取得对应运行证据。本机有 WSL 发行版、SSH 客户端与 Docker CLI，Docker Linux Engine 当前不可连接，ADB 未发现可用设备。T12 已找到本机留档 Windows 4.0.41 安装包、签名、blockmap 和清单，待结合冻结候选及其余平台来源版本核对。

#### 桌面运行时批次

`desktop-e2e-20261210-014222-551` 的 manifest 请求和配置均包含 7 个规格，逐用例报告有 4 个规格产出用例结果，共 18 通过、5 失败、1 跳过。另 3 个规格当次无逐用例结果。后续逐用例报告已确认 Worktree 候选和打开文件附件候选均有实际执行结果，后者在 `desktop-e2e-20261210-015640-660` 为 3/3。内置配置下载失败场景 BR117-F01 在正式回放 `desktop-e2e-20261210-085704-378` 为 1/1、退出码 0，验证 HTTP 500 后保留可用本地配置并继续 Team 切换和 Start 模型选择。Worktree 候选整组 `desktop-e2e-20261210-085453-535` 为 8/8、退出码 0。pending 仍按候选证据使用。

| 任务 | 本轮结果                                                                                                                                                                                                                  | 剩余验收                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| T01  | 双亲已核对，当前无未合并索引项                                                                                                                                                                                            | 已签收                                                                            |
| T02  | 准入 28 项均通过，已对照请求、配置与实际报告                                                                                                                                                                              | 三个入口均有后续逐用例报告。Windows 复核 Node 24.14.0、pnpm 10.33.2，准入 28/28、产品身份 19/19、架构 0 违规。上下文：session 与 remote-projects 属 conversation，desktop 与 provider 未分配 owner。                                    |
| T03  | 两条已发布 SQL、四种迁移起点及账本已核对                                                                                                                                                                                  | 已签收。旧发行包实装见 T12                                                        |
| T04  | CDD01 普通冷启动、CDD01 EACCES 凭据核验及续聊通过（`desktop-e2e-20261210-041316-898` 为 1/1；空目标保存后立即冷启动由 `desktop-e2e-20261211-043032-079` 复验 1/1、均退出码 0）；CDD07 在 `014854-034` 单跑 1/1、`015114-177` 连同 CDD05 3/3 通过 | CDD06 PRECOMMIT 定向回放 `desktop-e2e-20261210-090719-394` 为 1/1、退出码 0；CDD06 RESTORE `desktop-e2e-20261210-091418-450` 为 1/1、退出码 0。忙态迁移 CDD03a `desktop-e2e-20261210-120340-385` 是修复前历史证据；新 CDD03 由 `desktop-e2e-20261211-041440-871`（Main schema 丢弃未知 busy 错误码）与 `desktop-e2e-20261211-042106-306`（1/1、退出码 0）组成，验证 Host 观测 `runningTaskCount=1` 后拒绝、无迁移副作用、任务继续运行且 idle 后重试成功。`desktop-e2e-20261210-120010-832` 的项目入口等待问题已修正为换根后从侧栏打开原项目。Windows 文件 symlink 因权限跳过，Linux 隔离探针已验证三类链接。保存成功至重启前阻断旧根写入仍未验收 |
| T05  | Windows 桌面回放 `desktop-e2e-20261210042111559-p23976-5e8a1f261164ce72`：WT-01、WT-11、WT-05/29、WT-30、WT-42/44/45/46、WT-08/09/43、WT-52 共 7/7、退出码 0；新增 WT-11 重启后可打开原 worktree 任务、展开历史标记。此前删除锁修复 `desktop-e2e-20261210-034340-610`、CLI MCP pool 23/23、releaseUnderDirectory 3/3 仍通过 | WT-21 定向回放 `desktop-e2e-20261210-084250-376` 为 1/1、退出码 0。首轮整组复验 `desktop-e2e-20261210-084938-131` 中，提前创建的 WT-21 目录干扰了后续 fork 的新增目录判定，将 WT-21 移到末尾后整组回放 desktop-e2e-20261210-085453-535 为 8/8、退出码 0；仍需验真实设备远端；候选 E2E 仍在 manual-review/pending，未整项签收 |
| T06  | Codex CLI 24/24，同一已持久化任务的桌面切换及冷恢复 1/1；分组失败提示的重试/关闭回放 `desktop-e2e-20261210-161251-760` 为 1/1、退出码 0（候选 pending）。本轮 `desktop-e2e-20261211-040456-197` 的手机 Web 远控恢复规格 10/10、退出码 0，覆盖 1440/390 视口、后台恢复、失效通知补发与冷启动退回可用 workspace | M8 真机恢复同一会话的脱敏 ID、双设备、局域网回落中继、并发路由与忙时一次执行仍待联验；Web 回放不替代真机证据 |
| T07  | 本机设备准备检查已执行                                                                                                                                                                                                    | 真实三类目标及手机测试尚欠                                                        |
| T08  | 浏览器默认值与切换测试首轮走到冷启动屏障，`015243-374` 遇 CIM 错误；复跑 `desktop-e2e-20261210-134837-798` 为 1/1、退出码 0，覆盖默认内置、启用 Chrome 与 Edge、扩展不可用时的扩展页链接、重载后保留、改回后连接行消失。同一退出屏障当日另在 12 次运行、19 个用例中通过，CIM 调用失败属环境偶发，helper 无重试。系统文件单跑 `015640-660` 的 OFA01、OFA03、OFA05 共 3/3 通过。系统文件整组回放 `desktop-e2e-20261210-132439-811` 为 5/5、退出码 0：OFA01 运行中第二实例打开 PDF/图片/Markdown、OFA02 open-file 事件、OFA03 不支持类型与不存在文件不加、OFA04 登记的 28 种格式逐个用真实文件打开且卡片与预览渲染完成并各存一张截图、OFA05 附件与 deep link 同次启动参数都处理。附件规格 `conversation-session-v4-attachment` 在 `desktop-e2e-20261210-135036-145` 为 1/1。附件冷启动恢复 AR01 默认运行失败（`133007-433`，断言文案过期），观察模式 `desktop-e2e-20261210-134125-620` 为 1/1，首轮 user content 三个内容块在热态与冷恢复后逐字一致。扩展桥接冒烟在 Edge 渠道 10/10、退出码 0，按 spec §9 命令直接运行会因 `sharp` 不在依赖图内而启动失败。Computer Use 占位判定 4/4，占位包不可用契约 3/3，本机门控取值均为占位                                                                                    | AR01 用例去向待定；扩展冒烟脚本缺 `sharp` 依赖待处理；补多文件投递与对端附件；候选包内资源、冷启动打开文件与 Computer Use 界面显示行为                                  |
| T09  | 权益展示整组 Windows 回放 `desktop-e2e-20261210-125944-175` 为 14/14、退出码 0；Provider 刷新 BR117-N02 `desktop-e2e-20261210-120900-162` 为 1/1、退出码 0；模型接力浏览器用例单独运行 1/1；内置 Provider 配置不变量 33/33。权益展示起点为 2 通过 12 失败（`121253-080`），依次定位并修复三处测试基础设施问题：① 上游 4.2.0 的 `official-coding-plan-gateway` 把官方套餐模型消息改写到 `/api/v1/ultra/anthropic/v1/messages`，数据面 mock 只认直连路径，请求落到 `Unhandled E2E mock path`；新增 `coding-plan-model-routes` 让 wdio 四处路由同时覆盖网关与直连路径（工程回归 7/7）。② 桌面主窗口的语言解析里 localStorage 的 `zcode-locale-preference` 优先于 `setting.json`，改变外观的用例留下中文偏好，`prepare()` 只改设置文件失效；现同时清除该偏好。③ 合并式模型弹层的档位辅助函数只按一次 Escape 即返回，目标模型已是当前模型时弹层保持打开并盖住额度横幅关闭按钮；现改为确认弹层关闭 | 加载链路已验：实际加载器集成 12/12（修复了把远端 revision 写死为 48/49/50 的问题，包内已是 53，改为按包内偏移）、刷新节奏 8/8、Registry 运行时 54/54、模型选项映射 40/40、焚诀默认档 D1 与一次性迁移 D2 17/17，两份 Release 均 revision 53。剩余：对端工作区模型/额度/套餐身份与切换竞态缺远端目标（pnpm check:e2e-remote-targets 返回 private queue absent），五种语言缺用例；专项层唯一来源 zcode-builtin.fenjue-overrides.json 与漂移校验脚本 scripts/fenjue/builtin-overrides.mjs 从未入库；安装包内配置核验归 T12。`124956-091` 中 CTP-CREDITS 出现过一次 120 秒超时，`125944-175` 复跑 10 秒通过，未复现。辅助函数改动波及的 `conversation-session-v4-composer-toolbar` 回归为 14 通过 2 失败（`130310-181`），两个失败是像素精度断言（`16px` 对 `15.9983px`、`fit 240px`），把辅助函数恢复为提交版本后同样失败（`130627-390`），属本机 150% 显示缩放下的既有失败，与本次改动无关，未修                          |
| T10  | 签名与 NSIS 工程 14/14，Windows 原生验签 5/5。预览通道 18/18：请求路径 7/7（关闭不改写、开启把 `/current/` 换成 `/current-preview/`）、prerelease 比较 8/8、版本号策略 3/3，验证对象为从 `autoUpdater.ts` 抽取的真实函数。发布门禁用 4.0.41 产物副本验证：基线放行，签名不可取 2/2、签名损坏 3/3、错误条目 1/1、包字节不符 3/3 均拒绝；旧客户端兼容报告 4/4。客户端验签函数用真实签名包验证 15/15（签名地址解析 6/6、`verifyDownloadedUpdateFile` 9/9）。Windows 发布脚本顺序与规格一致且每步失败即终止                                                                                                                                                                              | 编排函数 `publishDownloadedUpdate` 在候选包内的端到端验证；Windows 发布脚本 `stage` 未带 `-channel`，发不了预览版；macOS/Linux 发布脚本不在本机未核对；实际安装待联验                                            |
| T11  | 已执行类型、Lint、架构、schema 与专项 Hooks 扫描。专项结果为 423 条依赖、18 条调用规则诊断，仍需逐项复核相关文件                                                                                                          | 现有变更需归拢并重新跑 pre-push，随后完成候选冻结                                 |
| T12  | 已确认 4.0.41 Windows 来源包留档                                                                                                                                                                                          | 候选冻结后执行三端升级、手机恢复和回退                                            |
| T13  | 发布与主线操作待授权                                                                                                                                                                                                      | T12 实机证据和分阶段授权                                                          |

CDD07 失败时补记锁持有 PID。加油包页面在 Windows 180% 缩放下实测 DOMRect 为 1202.222 × 802.222，视口宽高为 1202 × 802（`015553-708`）。E2E 统一到整数 CSS 像素比较并保留原点检查，产品布局无改动。相同用例 `CTP-CREDITS` 在 `desktop-e2e-20261210-015753-305` 复验 1/1、退出 0。Windows WMI 事件日志可见多条 Win32_Process 查询返回 `0x80041032`，独立探针可成功，系统取消查询的触发条件仍待隔离。

#### T05 WT-01 复选框排查

- Git 识别：原报告 `desktop-e2e-20261210-015243-591` 只有一次初始 `git.refresh`。原夹具在工作区就绪后才执行 `git init`，此时非仓库摘要没有安装 Git watcher，后续新建草稿未重新读取 Git。回放夹具现在核对 `git rev-parse --is-inside-work-tree` 后重载 renderer，走正常 Git 初始化。
- 草稿归属：沿用项目行新建任务入口，等待草稿版本推进及顶部项目名匹配。复选框出现说明以 `draftProjectId` 为门槛的逻辑已通过。
- CLI 能力：原报告未调用 `supportsWorktreeCwd` 或 `getWorkspaceRepositoryInfo`。修正夹具后两条 RPC 均成功，复选框通过启用检查；发送后实际创建 detached worktree，源仓库仍在原分支。
- 定向报告 `desktop-e2e-20261210-020150-707` 的 WT-01 业务断言全部通过。该次运行退出 1，原因是 suite 收尾在 Windows CLI 仍持有工作目录时删除 worktree，触发 EBUSY。已把隔离 HOME 的清理交还 WDIO，待整组复验。
- 完整回放 `desktop-e2e-20261210-020318-607` 为 4 通过、2 失败，退出 1。WT-01、WT-05/29、WT-30、WT-42/44/45/46 通过，收尾未再报告 EBUSY。WT-08/09/43 在后台删除时，Host 记录 Git 返回 Permission denied，目录持有者待查。随后的 WT-52 未看到项目行，未进入复选框或重试删除断言。

#### T05 Windows 后台删除排查

定向回放 `desktop-e2e-20261210-020731-916` 包含 WT-01、WT-05/29、WT-30 及 WT-08/09/43。前三组通过，后台删除复现 Git `Permission denied`，目标为隔离 HOME 内的 `a94f/ZCodeProject`。

Git 报错前后，针对目标目录使用 Win32 `CreateFile` 申请 `DELETE` 权限的只读诊断持续返回错误 32（`ERROR_SHARING_VIOLATION`）。ACL 授予当前账户完全控制。报错后仍有五个运行 `zcode.cjs` 的 Electron CLI 进程以该目录为 OS cwd。观测到的 CLI 退出后，同一目录和同一 ACL 下探针返回 0。脱敏采样见该报告目录的 `worktree-delete-evidence.json`。

进一步按进程命令行、父子关系及 OS cwd 采样确认，实际占用者是 CLI app-server 启动的 Electron MCP plugin-host 子进程（包括 documents、presentations、spreadsheets、zcode-site、node-repl-host）；workspace pool 在 30 秒 idle grace 内仍持有它们。将 CLI app-server 自身 cwd 设为主 checkout 无法释放这些子进程，已撤销该尝试。修复后 Windows E2E `desktop-e2e-20261210-034340-610` 的 WT-08/09/43 与 WT-52 均通过；Git 删除与残留目录重试断言已由实际 Windows 文件系统执行。

#### T05 CLI workspace 释放能力核对

- CLI 按 workspace 仅有会话级释放：共享本地任务进程下 `disposeWorkspace` 会解析为共享 process key 并回收整个物理进程；`releasePreparation` 只关闭该 workspace 的 deferred session，不释放进程 cwd。`session/releaseUnderDirectory` 卸载目标目录内空闲会话，也不终止或切换进程。
- 因 Node 进程 cwd 是进程级状态，共享进程调用 `process.chdir` 会改变其他 workspace 的默认路径语义；退出共享进程会影响其他会话。因此 T05 删除流程不得调用上述进程级操作来规避 Windows 目录占用。
- 删除租约所有者仍为 Host 的 `WorktreeRemovalGate`。检查阶段保持租约，等待已入闸操作结束，再由 CLI 按驻留表原子判断忙闲并卸载目标会话。若 Git 删除因进程 cwd 占用失败，保留 failed 删除记录，释放租约以允许重试；不得杀 CLI、chdir 或绕过 busy 检查。共享进程关闭/迁移仅可在另行设计并能证明其他会话不中断后采用。
- 回归：WT-08/09/43 验证拒绝删除与清理删除的记录/租约语义；增加同一共享 CLI 有其他 workspace 会话时仍保持其运行与 cwd 的验收；WT-52 验证失败后可重试。失败记录可重试时重新获取租约，后台成功/失败均只由原删除任务释放对应租约。

#### T05 修复方案与验收边界

- 根因证据：Windows 运行时采样发现目标 worktree cwd 的持有者是 CLI app-server 启动的 MCP 插件宿主 Electron 子进程。它们由 adapter/pool 持有，在 session 已卸载后仍按 workspace idle grace 保留；此前将 CLI app-server 自身 cwd 移到主 checkout 的方案与该持有者无关，已撤销对应实现。
- 状态所有者：Host `WorktreeRemovalGate` 继续独占删除租约与会话操作闸门；CLI 驻留表继续独占会话集合和忙闲事实；MCP connection pool 独占插件宿主进程、连接键与每个 session 的 lease。不得通过 `process.chdir()` 或结束共享 CLI 绕过任一 owner。
- 连接隔离：workspace MCP 连接复用键包含 workspace identity、project workspace key、规范化后的有效 `workingDirectory` 和 server 配置。stdio 子进程 cwd 是进程可观察状态；不同 cwd 不得共享连接。相同 cwd/key/config 的会话仍可共享并按引用计数。
- 定向释放：普通 session 关闭继续保留 workspace pool 的 idle grace。`session/releaseUnderDirectory` 在对全部目标会话完成 busy 预检后，由每个 session lifecycle owner 串行准入；owner 通过 deactivation 预检后、释放会话前调用目标 app 的专用 MCP lease 释放入口，再等待正常 `app.close()`。只有被释放 lease 的引用归零时才关闭并等待对应 adapter/插件宿主进程树退出；之后同一个 pool owner 清理目标目录下已脱离驻留表的零引用 idle entries。若仍有活动引用或连接关闭失败，释放请求失败，Host 不进入后台 Git 删除；不同目录的其他 lease 保持运行。
- 删除事件顺序不变：Host acquire → settle 闸门内操作 → 检查任务/终端/改动 → CLI 原子判忙 → 目标 MCP lease 释放并等待最后引用实际关闭 → app 去激活 → Host relax（仍拒绝目标 cwd 与已卸载 sessionId）→ removing 记录 → Git 后台删除 → 原任务释放租约并删除记录或写 failed。不同 cwd 的其他 session/lease 保持可用；被卸载目标会话按既有冷恢复恢复；删除失败继续写 failed 并允许重新获取租约重试。
- 回归结果：CLI adapter `tests/mcp-connection-pool.test.ts` 23/23（含已关闭 session 的 idle entry 回收、关闭失败重试、释放目标 cwd 时保留其他 cwd 的活动 lease）；CLI bootstrap `tests/session-release-under-directory.test.ts` 3/3；Windows manual-review E2E `desktop-e2e-20261210-034340-610` 中 WT-01、WT-05/29、WT-30、WT-08/09/43、WT-52 5/5。最终门禁以本轮复核结果为准。以上证明本次占用修复、引用隔离和删除失败后重试通过；T05 其他列出的冷启动、创建中退出、历史读取及真实远端场景仍需验收，整项继续待签收。
