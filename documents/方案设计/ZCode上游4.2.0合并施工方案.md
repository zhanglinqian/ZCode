# ZCode 上游 4.2.0 合并施工方案

> 状态：已提交本地双亲合并 `9b4777aee`，集成验收进行中。尚未形成发布候选。各任务实测证据与待办见第 7 节。

## 1. 施工基线与范围

历史试合以焚诀 `8db8bda0` 和 `a442956f` 为私有基线，共同祖先为 `a4b44451`。计划从开工时核准的焚诀主线创建集成分支，对官方 `82a618d4` 做一次保留双亲的合并。开工时 `feat/20261207-paired-model-facts` 和 `origin/main` 同指 `e47f28b55`，分组失败提示、仅控制端状态和桌面 4.0.41 版本号提交均已在其祖先中。T01 核实实际远端后重新冻结双亲。

实际出包使用规定的各端主源码目录，保留本地改动。并行改动会进入构建时，先核对构建输入并安排构建窗口。

本次范围为官方 `main` 的 v4.2.0 快照。Computer Use 包仍声明 `zcodeCuaPlaceholder: true`，现有行为保持原状。官方快照未直接修改 `apps/fenjue-mobile` 或 `packages/android`，手机端纳入 Host 兼容验收。模型接力按现有领域逻辑与设置页回归，Host 自动切换与续跑属于后续工作。焚诀发布版本按届时正式发行线核定。

## 2. 上游变化与冲突证据

官方 v4.2.0 是一个源码快照，变更 1,315 个文件，新增 269 个、删除 20 个，约增加 137,744 行、删除 14,719 行。CLI、Desktop、UI 分别涉及 394、319、254 个文件。

| 上游变化 | 需要复核的焚诀行为 |
| --- | --- |
| Worktree 创建、删除与退出守卫，会话新增项目归属字段 | 会话归属、命令 cwd、远程工作区身份、退出时正在执行的操作 |
| 数据目录迁移、SQLite 一致性快照、冷启动核验 | 焚诀与官方数据隔离、旧任务打开与续跑、中断重试 |
| 系统文件关联、多窗口附件投递、Chrome 扩展 Browser Backend | 附件进入最近聚焦窗口的草稿，支持冷启动和多文件投递，内置浏览器仍为默认 |
| 手机发起 SSH、WSL、Docker Source Server 更新 | 能力声明、运行任务守卫与目标确认。配对设备继续复用已有 Host attachment |
| 供应商 revision 53 与 Coding Plan 加油包 | 专项层、默认思考档、配对工作区套餐归属 |
| Windows 更新前 Authenticode 状态检查与 NSIS 变更 | 焚诀 Ed25519 验签、原安装路径、安装并发与提权 |

| 试合并基线 | 焚诀变更路径 | 与上游重叠 | Git 冲突文件 |
| --- | ---: | ---: | ---: |
| `origin/main@8db8bda0`（4.0.38） | 590 | 101 | 23 |
| `a442956f`（4.0.41） | 591 | 101 | 23 |

两次历史试合均使用 `git merge-tree --write-tree`。当时另有 `docs/settings-mcp-list.md` 和 `package-lock.json` 的未提交改动与上游重叠。本轮盘点时这两个文件没有工作区改动，施工仍需对照固定双亲复核。历史冲突分派见第 5 节。

## 3. 任务顺序与交付门禁

本轮交付目标是将官方 4.2.0 固定快照纳入焚诀集成线，同时保住已有的会话数据、配对路由、模型行为和更新验签。施工以 [4.2.0 更新记录](../上游与焚诀更新/ZCode4.2.0更新记录.md) 确认范围，以各任务引用的功能规格确定验收标准。

```mermaid
flowchart TD
    T01[T01 固定双亲和冲突清单] --> T02[T02 工程基线与验收入口]
    T02 --> T03[T03 会话库迁移]
    T03 --> T04[T04 数据根和启动迁移]
    T03 --> T05[T05 Worktree 与任务归属]
    T04 --> T06[T06 配对与双交付链]
    T05 --> T06
    T06 --> T07[T07 手机远端服务更新]
    T06 --> T08[T08 系统附件与浏览器]
    T06 --> T09[T09 Provider、模型与额度]
    T04 --> T10[T10 产品身份、安装器和 OTA 验签]
    T07 --> T11[T11 集成提交及源码门禁]
    T08 --> T11
    T09 --> T11
    T10 --> T11
    T11 --> T12[T12 三端候选与实机升级]
    T12 --> T13[T13 预览发布、主线纳入与回填]
```

- **开始处理冲突**须有双亲完整 SHA、共同祖先、试合报告和对应验收用例。每项交互变更先更新对应 spec 和 E2E 再改实现，遵循 [架构治理](../../.agents/skills/architecture-governance/SKILL.md) 和 [桌面 E2E 工作流](../../docs/testing/conversation-session-e2e-development-workflow.md)。
- **冻结候选包源码**须完成 T01–T11。合并过程中按任务登记处理结果，双亲合并提交统一收口。能独立验证的兼容修复可在合并提交后单独提交，并标明归属任务。
- **批准预览候选**须有 T12 三端升级、数据恢复和手机联验的证据。预览切换、焚诀主线纳入、stable 晋级分别记实际时间、提交或清单摘要及授权。T13 的外部操作随各自授权执行。
- 每个任务登记状态、阻塞原因、命令与退出码、用例与结果、脱敏日志或截图位置、复核人。初始状态均为待施工。E2E 报告记录实际请求和执行的用例，按 pending 或正式准入状态保留原证据等级。

## 4. 施工任务

### T01 固定双亲与重跑三方试合

- [x] 运行 `node scripts/check-workspace-freshness.mjs`，记录 `git status --short --branch`，核对私有远端主线及当前构建相关改动。工作区有变动时先标明所有者和影响，安排分支切换与构建窗口。
- [x] 从已确认的官方仓库取得 `82a618d4` 对应完整提交对象，校验其来源、完整 SHA、提交时间与版本。若官方分支继续前进，按本次批准的固定快照施工。分别验证 `a442956f`、MCP 修复 `9e9ec0ef`、Codex 修复 `4d496806` 与实际私有基线的祖先关系，已纳入的提交直接由基线承接。
- [x] 对固定双亲执行 `git merge-base <私有SHA> <上游SHA>` 与 `git merge-tree --write-tree <私有SHA> <上游SHA>`。分别从共同祖先对两侧做 `git diff --name-status`，交叉登记共同修改的路径、重命名和删除。试合退出码 1 时保留冲突输出，其他异常先定位。将本轮路径映射到第 5 节，额外冲突补充所有者与验收。按受影响模块审阅上游单侧变更，重点登记新增入口、删改契约和打包依赖，未覆盖的行为补到所属任务。
- [x] 从固定私有 SHA 在现有源码仓库创建集成分支。确认文件状态后启动保留双亲的 `git merge --no-ff --no-commit <上游SHA>`。若须重做，先保存施工证据并确认现场改动，再在集成分支中止这次合并。

**交付**：完整双亲、共同祖先、试合报告、自动合并重叠路径和实际冲突归属。

### T02 工程基线、依赖和 E2E 准入

- [ ] 以 `mise.toml` 核对工具链。当前检出固定 Node 24.14.0、pnpm 10.33.2，候选以合并后经核对的声明为准。合并根 `package.json`、workspace 包清单、`pnpm-lock.yaml` 和补丁声明，核查指向 `chokidar@4.0.3` 的补丁实体与锁文件引用。检查 `package-lock.json` 的实际使用方。执行 `pnpm install --frozen-lockfile`，安装时发现私有依赖缺失须先定位其引用来源及打包影响。
- [ ] 合并 `architecture-policy.yaml`，保留两侧仍适用的边界和门禁。按 architecture-governance 先跑 `pnpm architecture:check --changed`、再读取各目标模块的 `pnpm architecture:context <module-id>`，记录模块所有者和 baseline 诊断。
- [ ] 合并工具变更规范、会话 E2E 目录、覆盖矩阵和 `e2eSpecAdmission.test.ts`，核对用例 ID、fixture 路径、pending/正式状态和准入规则。执行 `pnpm test:engineering packages/desktop/test/e2eSpecAdmission.test.ts`，并按实际目录核查测试发现情况；若候选项目配置改变测试归属，按候选入口执行并留证。

**交付**：可复现的安装命令、未降级的准入规则、集成测试入口和用例清单。

### T03 会话库迁移和 schema

- [ ] 在 `apps/zcode-cli/packages/adapters/src/storage/session-store/migrations.ts` 保留 `0027_goal_continuation_allowance` 与 `0027_session_owner_project_path` 两个完整 ID 及原 SQL，检查 runner 如何按完整 ID、校验和和顺序处理。核对实际 schema 与 `schema.baseline.sql`，包含项目归属和续跑字段。已发布 SQL 保持字节稳定。
- [ ] 先扩充 `apps/zcode-cli/packages/adapters/tests/session-store.test.ts` 的 CLI 回归，再处理迁移冲突。用空库、共同基点旧库、已应用焚诀续跑迁移的旧库副本和可取得的上游迁移旧库副本，校验两条迁移各记一笔、原历史和续跑值保留、第二次启动可重入。
- [ ] 运行 `pnpm --filter @zcode/adapters exec vitest run tests/session-store.test.ts` 与 `pnpm db:schema:check`。收集迁移前后库结构、脱敏账本与旧任务读写证据。出现 checksum 不符、字段丢失或会话不可打开时停止进入 T04/T05。

**交付**：可重复的迁移结果及 schema 门禁记录。

### T04 数据根、冷启动迁移和 MCP

- [ ] 用 [数据根解析器](../../packages/shared/src/node/dataRootPaths.ts) 串起 Desktop Main、Host、CLI 与上游迁移入口。核对最近修复的 [用户级 MCP 路径](../../docs/settings-mcp-list.md)，覆盖路径末尾已有 `.zcode`、独立 `ZCODE_DATA_BASE_DIR` 与项目级配置回落。
- [ ] 在隔离副本验证备份、SQLite 一致性快照、迁移中断、再次启动、完成标记及冷启动校验。检查旧设置、历史任务、项目归属及进行中的续跑信息，确认失败时可以用迁移前副本恢复。测试用隔离目录启动两个产品，验证各读写自己的数据根。
- [ ] 用设置页实际打开用户级 MCP，验证能读取、切换启用状态并在冷重启后保留。核对 Host 与 CLI 读同一配置，且没有产生 `.zcode/.zcode`。

**交付**：启动和中断重试日志、目录和配置落点、可恢复快照证据。

### T05 Worktree 与任务归属

- [ ] 先按 [Worktree 规格](../../docs/git/worktree.md) 登记创建失败、窗口关闭/退出、删除及删除后历史读取用例。接通 Main 窗口守卫和 Host Worktree 操作，核对 `owner_project_path`、`workspacePath`、`workspaceIdentity` 的各自用途，验证工作目录与项目归属可独立变化。
- [ ] 用隔离 Git 仓库执行新任务创建、fork、冷启动恢复、删除和创建中退出。复用桌面 `git/worktrees/manual-review/pending/git-managed-worktree.test.ts`，按候选继续维护用例。记录首次发送实际 cwd、项目视图归属、确认交互及删除后的历史可读性。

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
- [ ] Desktop E2E 复用 `conversation-session/remote/mobile/conversation-session-web-remote-recovery.test.ts`；设备状态复用 `remote-control/connection/manual-review/pending/paired-device-controller-status.mjs`。补覆盖同路径不同 identity、双设备同时在线、仅控制端状态、局域网回落中继、单对端重连、busy 输入只执行一次和 stale run 丢弃。用 `conversation-session/task-management/conversation-session-task-groups.test.ts` 所属场景补分组失败提示的重试/关闭验证。
- [ ] 运行 `pnpm --filter @zcode/bootstrap exec vitest run tests/codex-engine.test.ts`，再用现有 Codex 切换桌面用例验证同一任务切换、旧历史保留、回合与工具完成事件结算。用脱敏 ID 证明桌面与手机恢复同一会话。

**交付**：桌面连续流、手机重放、对端切换和 Codex 的独立结果。

### T07 手机发起 SSH、WSL、Docker Source Server 更新

- [ ] 从上游固定提交定位 capability、目标确认、运行任务守卫和更新 RPC。逐层检查手机 UI → 现有 Host attachment → 远端更新服务的参数、身份与授权，区分远端更新与本机软件 OTA。
- [ ] 按 SSH、WSL、Docker 分别验证「能力不支持」「目标取消」「任务运行中」「空闲且确认后更新」。前 3 类保持目标连接与版本；允许更新时记录目标身份、版本变化、重新连接及现有任务历史。切换目标或断线期间到达的响应不得更新其他工作区状态。
- [ ] 用实际候选桌面 Host 与现有手机客户端联验，确认过程中复用目标 Host。需要远端发行包时先核对 `pnpm check:e2e-remote-targets` 与实际版本。

**交付**：每种 backend 的守卫和实际更新结果，缺少环境的项登记为待验。

### T08 系统文件附件与 Chrome Browser Backend

- [ ] 合并 Main 的文件关联和多窗口草稿投递，核对 IPC 参数、生命周期和文件权限。上游本地路径投递与焚诀对端附件字节通道分别跑通，原生打开文件由最近聚焦窗口接收，上传目标随会话工作区身份。
- [ ] 复用 `conversation-session/attachments/conversation-session-v4-attachment.test.ts`，补冷启动、运行中、多文件、多窗口切焦、对端路径不可见场景。核对附件数量、文件字节、会话归属和一次性投递；仅加入草稿且不自动发送。
- [ ] 从固定上游树核对 Chrome 扩展 Browser Backend 的注册、配置与可用性提示。用干净设置验证默认内置路径，另测显式启用扩展及扩展不可用时的反馈。核对候选包的依赖及资源，依上游占位声明验收 Computer Use 的显示与不可用行为。

**交付**：通过不同附件入口投递的证据、浏览器两条路径与包资源核对结果。

### T09 Provider、模型菜单和额度

- [ ] 在 `config/provider/zcode-builtin.json` 上复核官方 revision 53、两类规则及焚诀两份专项层。按实际加载器验证 Bundled → Active → CDN 刷新、刷新失败及重新启动，逐项比对有效配置的 GPT-6.2、默认档、禁用档、一次性迁移。记录有效配置来源和最终值，包含打包态。
- [ ] 更新相关 spec 和 E2E 后合并设置、菜单、权益 hook、会话提示、五种语言。对端工作区模型、额度和套餐身份随对端；切换工作区时旧请求返回不能覆盖当前对象。验证 5 小时额度、加油包余额、购买资格三个字段独立，覆盖加载、接口失败、无资格、零余额和有效余额。
- [ ] 复跑 Desktop `settings/providers/provider-builtin-refresh.test.ts`、`settings/providers/coding-plan-entitlement-presentation.test.ts`。浏览器执行 `node --test packages/ui/test/browser/manual-review/pending/model-relay.test.mjs`，使用 `CHROME_EXECUTABLE_PATH` 指定已安装的 Chrome。验证模型接力候选、阈值、顺序和保存，以及领域层未知额度保持策略。本轮按既有范围验收接力设置与领域逻辑。

**交付**：本机与对端状态截图、配置层差异和额度矩阵。[焚诀行为差异](../../docs/fen-jue/behavior-deltas.md) · [模型接力规格](../../docs/fen-jue/model-relay.md)

### T10 产品身份、安装器与 OTA 验签

- [ ] 合并 `packages/desktop/electron-builder.config.js`、`src/main/autoUpdater.ts` 和实际 NSIS 变更。按 [发布与验签规格](../../docs/desktop/fen-jue-product-identity.md) 核对产品身份、构建期 URL、`receivePreviewUpdates`、已签名通道以及安装路径。检查上游 Windows Authenticode 条件与焚诀信任链分别按产品配置可达，保留已验证的 per-user 安装、UAC 内外层交接及安装互斥。
- [ ] 核对下载完成事件经 `publishDownloadedUpdate` 绑定实际下载条目，以其 `fenjueSigUrl` 验证包字节，旧清单兼容路径只取同一条目的 URL。准备签名不可取、签名损坏、错误条目和包字节不符的验证材料，均须在显示可安装前失败。
- [ ] 验证 `packages/desktop/scripts/verify-fenjue-release.mjs` 及实际发布脚本的调用顺序。预览版本在届时 stable 基线上加一后加 `-a`，验证预览设置关闭和开启的请求路径和 prerelease 比较。

**交付**：官方/焚诀更新分支清单、签名和拒绝用例、Windows 安装检查项。

### T11 集成提交与源码门禁

- [ ] 用 `git diff --name-only --diff-filter=U` 确认冲突清零。逐项签收第 5 节历史冲突与本轮新增冲突，复查自动合并中的 lockfile、schema、品牌、包配置和远端协议。审阅相对两侧父提交的差异，确认两侧行为都有对应验收。
- [ ] 在桌面 E2E 构建前运行 `pnpm typecheck`，再运行 `pnpm lint`、`pnpm architecture:check --changed`、`pnpm db:schema:check` 与受影响的包测试。复核 React Hooks 诊断，忽略路径按 [专项规则](../../docs/testing/react-hooks-lint.md) 补扫。Desktop 单文件按包入口执行 `pnpm --filter @zcode/desktop exec wdio run wdio.conf.ts --spec <包内路径>`；多文件按 E2E 工作流设置 `ZCODE_E2E_SPEC`，核对 manifest。
- [ ] 建立双亲合并提交，记录父 SHA 和独立修复提交，按实际仓库合同执行 `pnpm verify:pre-push`。确认 changed-scope 的基线覆盖整个集成差异。受影响工程测试另以固定私有 SHA 运行 `pnpm test:engineering:affected --base <私有SHA>`，保存实际测试清单。工程与 runtime 验收分别签收，缺测、跳过和基线失败如实记录。

**交付**：候选 SHA、门禁结果、实际运行的用例与已知差异。

### T12 三端构建和实机升级

- [ ] 同一候选 SHA 在规定主源码目录构建 macOS arm64、ROG-9 Windows x64、rog9-wsl Linux x64。核对工作区状态、构建输入、包内产品身份和版本，产物归集 `build/fenjue-releases/<ver>/<platform-arch>/`。核对校验和、大小、签名、清单绝对 URL 和实际包条目，按产品合同完成 Windows 签名交接。
- [ ] 用各端**已发布的来源包**在隔离环境通过现有测试发布入口执行「携旧数据启动 → 下载 → 验签 → 安装 → 冷启动 → 打开并继续旧任务」，记录来源版本、目标版本和候选 SHA。开工时落实该测试入口及旧包、旧 blockmap 的取得方式；入口缺失时单独标记 OTA 待验并先完成其余实装项目。macOS/Windows 具备匹配旧 blockmap 时须记录差分下载；整包回落按原因单独登记。Windows 核对原安装路径、HKCU 与 UAC；Linux 在 550w 或行渊验证 deb、签名条目和提权；分别记载旧 AppImage 用户迁移路径。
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

| # | 历史冲突文件 | 任务 | 判定依据 |
| --- | --- | --- | --- |
| 1 | `00-tool-change-chain.md` | T02 | 按合并后的工具变更入口与准入规则核对两侧指令 |
| 2 | 会话库 `migrations.ts` | T03 | 两条完整迁移 ID、已发布 SQL 和历史账本 |
| 3 | `session-store.test.ts` | T03 | 两侧旧库升级和冷重启的回归断言 |
| 4 | `attachment-media-resolver.ts` | T08 | 解析目标身份与本地／对端媒体来源 |
| 5 | `media-attachment-path.ts` | T08 | 实际字节落点与引用路径一致 |
| 6 | `electron-builder.config.js` | T10 | 产品身份、包目标、文件关联、安装与签名配置 |
| 7 | Desktop `src/host/index.ts` | T06 | attachment 与 owner/lease 路由；T04/T05/T07 联审启动、Worktree、远端更新入口 |
| 8 | Desktop `src/main/autoUpdater.ts` | T10 | 实际下载条目、验签失败状态和通道分流 |
| 9 | Desktop `src/main/index.ts` | T06 | Main/Host 生命周期；T04/T05/T08 联审数据迁移、退出守卫与系统文件入口 |
| 10 | `e2eSpecAdmission.test.ts` | T02 | 保持新增测试和既有准入约束 |
| 11 | `settingService.ts` | T09 | 配置唯一写入路径，产品默认档与迁移；T04/T10 联审数据根和预览设置 |
| 12 | `channels.ts` | T06 | 调用端与注册端契约一致；T07/T08 联审远端更新及附件 |
| 13 | `SettingsPage.tsx` | T09 | 模型接力与新额度入口；T06/T10 联审配对与预览开关 |
| 14 | `ComposerModelMenu.tsx` | T09 | 有效模型、思考档、对端归属和选中态 |
| 15 | `useUsageEntitlement.ts` | T09 | 以目标设备和账号获取额度，拒绝结果串用 |
| 16 | `en-US.ts` | T09 | 合并新增与自有文案键，核对其他语言 |
| 17 | `zh-CN.ts` | T09 | 同一业务字段译名统一，区分额度与购买资格 |
| 18 | `SessionPane.tsx` | T09 | 会话提示、附件与路由绑定；T06/T08 联审 |
| 19 | `useV4SessionQuotaBanner.ts` | T09 | 提示遵循会话及对端权益，切换后清理旧状态 |
| 20 | `architecture-policy.yaml` | T02 | 依赖方向、受管目录与准入条件 |
| 21 | 根 `package.json` | T02 | 包脚本、实际依赖及锁文件同步 |
| 22 | `conversation-session-case-catalog.md` | T02 | 用例 ID、场景与 fixture 对应 |
| 23 | `conversation-session-e2e-coverage-matrix.md` | T02 | 验证状态、执行入口和覆盖证据对应 |

## 6. 排期与进度

原方案预留 3–5 个工作日，其中源码整合和工程门禁约 1–2 天，旧库迁移、三端实装与手机联验约 2–3 天。T01 重算后按实际冲突量校正工期；上游对象获取、跨机时段、签名交接与预览观察单独记录等待时间。

完成度按已签收的 13 项施工任务计。T12 须三端和手机联验均通过后才签收，T13 分别登记各项授权范围内的上线状态。需要延期的验收附上具体环境、阻塞证据与剩余动作。

## 7. 本地集成证据（2026-12-09）

私有主线为 `e47f28b5561d6811bb83996dd7c1dd4f78d8279e`，上游为 `82a618d43999f50b22115cfba5d602ec2c6b9e8b`，共同祖先为 `a4b4445141eb7d3b3e99eada9292775383bfc44e`。从 Mac 主源码目录验证官方提交属于 `upstream/main` 历史，核对版本和时间后按 SHA 取回。两个父提交在本地集成分支合并为 `9b4777aeef9f7ac043a4f4bf15f1492c022de3d4`。源码合并保留焚诀版本 4.0.41，正式版本号仍按发行线核定。

| 任务 | 已有证据 | 剩余验收 |
| --- | --- | --- |
| T01 | 新基线试合退出码 1。焚诀变更 598 路径，上游变更 1,315 路径，重叠 102 路径。实际 23 个冲突与历史清单一致，提交前 `git ls-files -u` 为空。 | 保留已固定的两个父提交供后续复核。 |
| T02 | `pnpm install --frozen-lockfile`、架构检查通过。准入与产品身份工程用例 47 项通过，包含根 npm 锁文件版本检查。 | 候选 E2E manifests 与实际执行列表仍待核对。 |
| T03 | CLI 会话库和逐迁移边界共 91 项通过，`pnpm db:schema:check` 通过。夹具模拟共同基点、仅焚诀 0027、仅上游 0027，并验证两条账本、历史行、归属及续跑数据。 | 三端来源包升级及真实旧数据副本归 T12。 |
| T04 | 启动设置路径在 Main 固定，Host 迁移与启动工作线程按同一路径验收。隔离目录读写冒烟通过，CDD01 增加完成凭据生成及冷启动清除断言。 | 桌面 E2E 在 Windows 原生预构建失败，仍需运行 CDD01、中断恢复、双产品隔离及 MCP GUI。 |
| T05 | 合入上游 Worktree 归属与退出守卫。生命周期工程测试 6 通过、1 跳过。修正 Windows 远程身份夹具，CLI Worktree 10 项通过。 | 桌面创建、fork、删除、退出与真实远程场景待验收。 |
| T06 | 合并 Host、配对通道与会话入口，保留对端项目单跳通知。Codex CLI 协议回归 24 项通过，Windows 单次默认 5 秒预算有 1 项超时，复跑使用 20 秒。 | 真机双链路、并发配对、忙时 admission、Codex 恢复场景待验收。 |
| T07 | 合入手机侧远端更新入口。Source Server 更新和断连夹具通过。远端目标检查因本地无 private queue 而跳过。 | SSH、WSL、Docker 实际目标、守卫与手机联验待完成。 |
| T08 | 合并桌面附件通道、系统文件关联、扩展入口与 CLI 媒体逻辑。 | 附件 E2E 同样停在原生预构建。Windows 浏览器夹具路径门禁 8 项通过。多窗口与 Chrome 扩展实测待完成。 |
| T09 | Provider 规则测试 29 项、模型接力 Edge 浏览器用例 1 项通过。保留对端作用域，内存请求身份与持久缓存分别绑定。 | 产品内额度呈现、刷新回落、对端真机和包内配置待验收。 |
| T10 | 源码保留按产品选择的原生 Authenticode 与 Ed25519 验签，Windows NSIS 编译夹具与原版 app-builder-lib 模板的插入、幂等及还原检查通过。 | Visual Studio 18 安装实例报告不完整，CMake 无法完成原生预构建。原生验证器、验签拒绝与三端安装待验收。 |
| T11 | 已建立双亲本地提交。根类型、架构和 lint 通过，lint 为 0 错误、1,449 条告警。按私有主线 SHA 模拟 pre-push 输入，门禁退出 0，受影响选择 190/190 被跳过。 | 显式工程、桌面运行时仍有失败或未验证项。 |
| T12 | 待施工。 | 同一候选 SHA 三端出包，安装、真实差分、手机重连和回退演练。 |
| T13 | 实际合并时间已写入更新记录。 | 预览发布、私有主线纳入、stable 晋级及线上回退依各自授权执行。 |

工程全跑首轮为 1,211 通过、18 失败、42 跳过。后续产品身份、E2E 路径门禁及固定哈希资产均已各自复跑通过。原安装依赖中的 NSIS 模板在开工前已被修改，仓库测试仍在该副本上失败，独立下载原始锁定版模板后核对通过。其余失败涉及 Windows 创建符号链接、官方数据导入权限断言、插件准入的路径分隔符、Git 临时配置访问 `nul`、Windows 入口 shim 构建。未将首轮总计改写为通过。

后续本地提交 `9d1f3bed3` 统一启动语言的数据根，并修复两组跨平台测试夹具。`496717315` 对打包清单涉及的 Gen UI 资源固定 LF，四个仓库 blob 的内容未改，Windows 哈希回归复跑通过。当前未推送，未执行三端候选包构建或通道发布。

补充浏览器夹具首轮为 18 通过、3 导航超时，分别落在配对计数、个人套餐提示与 Worktree 设置页的首次打开，超时前未进入业务断言，三项定向复跑仍超时。相关结果仅覆盖浏览器夹具。
