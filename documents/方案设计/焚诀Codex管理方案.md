# 焚诀 Codex CLI 管理方案

> 2026-12-20 · 审查基线 `e211784b` · 第一阶段已实现，部分场景待实机验收。第二阶段已开始下载与验签。现行行为见 [Codex 引擎规格](../../apps/zcode-cli/docs/design/v2/codex-engine.md)、[适配器合同](../../apps/zcode-cli/packages/bootstrap/src/codex-engine/CONTRACT.md)和[会话内切换方案](./Codex会话内双向切换方案.md)。

焚诀已内置 Codex CLI。用户需要在设置中确认焚诀实际调用的版本，并让当前 Codex 可见的新模型出现在会话选择器中。第一阶段提供本机版本检查和模型同步，第二阶段集中实现安装、配置、账号、执行策略与远程管理。

## 1. 第一阶段 · 本机版本检查与模型同步

在焚诀 macOS、Windows、Linux 的「设置 → 基础设置 → 模型接力」下方新增同级入口「Codex CLI」。导航、搜索和直达路由遵循相同的平台限制。页面始终指向本机，切换到配对工作区也不改变管理目标。

| 区域 | 展示内容 | 操作及结果 |
| --- | --- | --- |
| 版本管理 | 生效版本、运行时来源、官方稳定版、可取得的发布时间、最近检查时间 | 「检查更新」仅查询版本。第一阶段内置版本仍随焚诀更新 |
| 模型管理 | 可见数量、来源、最近成功读取时间、名称、ID、支持的思考档位及官方默认档位 | 「立即同步」重新读取目录并更新同一作用域下的选择器。失败时显示原因和当前数据来源 |

### 1.1 版本检查

复用 [resolveCodexRuntime](../../apps/zcode-cli/packages/bootstrap/src/codex-engine/runtime.ts) 解析实际入口，对该入口执行 `--version`。显式 `ZCODE_CODEX_BIN` 优先，其次是 Desktop 注入的内置包。仅独立 CLI 未注入包时查找 PATH。内置资源损坏时显示不可用，禁止静默换用系统版本。[构建锁文件](../../scripts/codex-runtime-lock.json)只用于对照构建来源。

手动查询官方 npm 包 `@openai/codex/latest`，校验包名并读取 `version`。完整包元数据实测约 23 MB，单版本约 3.5 KB。仅在响应提供 `time[version]` 时显示发布时间，当前接口未提供。按 SemVer 比较，分别呈现预发布标记和稳定版比较结果。稳定版较低时不提示降级，不按版本数字差推算发布次数。网络失败保留本机结果。查询不携带会话内容、工作区路径或登录凭据。

```mermaid
sequenceDiagram
    participant S as 设置页
    participant H as 本机 Host
    participant R as CLI 运行时解析器
    participant N as npm Registry
    S->>H: 打开页面（无需工作区）
    H->>R: 解析入口并获取版本
    R-->>H: 版本与来源或结构化错误
    H-->>S: 显示本机结果
    S->>H: 点击检查更新
    H->>N: 查询官方包元数据
    N-->>H: 稳定版与发布时间或错误
    H-->>S: 比较结果或检查失败
```

### 1.2 模型目录与刷新规则

- 同步范围为实际运行时的 `app-server model/list` 可见目录。按 `data` 和 `nextCursor` 取完各页，过滤隐藏项，拒绝重复游标、无效响应和空结果。不要把全部 OpenAI API 模型或 `debug models` 原始数量作为验收基准。
- `live` 表示从 app-server 读到结果，无法据此断定本次访问了官方服务器或所有模型都能调用。`local` 表示使用本地回退目录。思考档位逐模型读取，官方默认值与实际执行策略分开。第一阶段不拼接其他目录推算上下文窗口，不展示运行时预算兜底值。
- 复用 [createCodexModelCatalog](../../apps/zcode-cli/packages/bootstrap/src/codex-engine/model-catalog.ts)。普通 `get()` 沿用按需缓存，实时成功 10 分钟、本地回退最多 30 秒、双失败退避 5 秒。`refresh()` 跳过焚诀缓存，同一作用域复用进行中的请求，不承诺绕过 Codex 自身缓存。
- 实时失败时标明失败原因及回退来源。两路均失败时仅保留能确认属于同一身份的上次成功目录，标为过期，无可用数据时显示不可用。区分尝试时间与成功完成时间，失败不能更新成功时间。
- 现有缓存按实例保存，尚未证明可识别外部换号。实施前验证运行时、`CODEX_HOME` 和登录身份变化的可靠信号。身份变化时废弃旧请求及缓存，并清除旧投影。无法确认身份时不得复用历史账号目录。禁止解析或持久化认证凭据。
- 同一 CLI 实例刷新后更新关联工作区。工作区以 `workspaceIdentity?.trim() || workspacePath` 区分，远端继续携带 `remoteSessionId`。不同 Host 独立管理，各窗口的失效通知和重新读取需单独验收。本机刷新不得改写对端目录。
- 新建会话只从最新可见目录选择。已有会话保留原模型引用，模型下架不自动替换，不改正在执行的回合、队列、lease 或原生模型绑定。

```mermaid
sequenceDiagram
    participant S as 设置页
    participant H as 本机 Host
    participant C as CLI 目录服务
    participant A as Codex app-server
    participant G as V4 Gateway
    participant U as 工作区 Store 与选择器
    S->>H: 立即同步
    H->>C: 请求主动刷新
    C->>A: model/list 分页读取
    A-->>C: 目录或失败
    C->>C: 必要时回退，校验身份和请求代次
    alt 取得当前作用域的有效目录
        C-->>G: 提供本次目录
        G->>U: 按工作区发布最新配置
        C-->>H: 同一目录及来源
    else 无有效目录
        C-->>H: 失败原因及可安全保留的历史状态
    end
    H-->>S: 展示结果
```

## 2. 审查证据与实现边界

| 已验证的风险 | 实施要求 |
| --- | --- |
| [Gateway](../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/v4-gateway.ts) 隔离复现中，模拟 Host 先返回 A 再返回 B。缓存已为 B，Publisher 仍为 A。旧 `state.codexModels` 优先于新缓存，重复状态被去重 | 在刷新发布时明确传入本次目录，保留其他最新配置。覆盖 A → B、重新订阅及并发配置变更。桌面端到端仍待验 |
| [工作区协议](../../packages/shared/src/zcode-protocol-v4/workspace-config.ts) 的模型条目采用严格校验。基线快照解析通过，分别加入 `description` 或 `contextWindow` 均返回 `unrecognized_keys` | 保持旧条目形状及校验强度。版本和管理状态通过独立本机接口返回，避免旧端拒绝整份快照 |

采用独立管理模块和薄适配层。本机管理使用 `v4/codex/management` 的 version、check、catalog、refresh 四种只读操作。跨窗口仅通过 broadcastService 发送失效通知，接收窗口由本机 Host 重新读取，不转发目录和凭据。

| 所有者或入口 | 责任与接入原因 |
| --- | --- |
| CLI `codex-engine/` | `runtime-info.ts` 获取版本，目录服务唯一负责读取、缓存和请求合并。通过 `index.ts`、`contract.ts` 对外提供能力 |
| `packages/shared`、`packages/services`、CLI `zcode-protocol/v4-bridge.ts` | 定义并校验本机查询、版本检查与刷新请求，由 Host 转发到同一运行时。无工作区时不得创建虚假路径或会话。旧端缺少管理能力时明确返回不可用 |
| V4 Gateway 与 Workspace Config Publisher | Gateway 负责向订阅工作区发布兼容投影。沿用 `workspace_config_options_update` 与 [useWorkspaceCodexModels](../../packages/ui/src/hooks/useZCodeConfig.ts)。身份失效时验证旧目录可从 Store 清除，现有 Hook 会忽略缺少目录的事件 |
| `packages/ui/src/settings/codex-cli/` | 管理页面，通过 Hook 使用本机服务。只保存交互状态，不建立第二套目录缓存。由 `SettingsPage.tsx`、`settingsPageConfig.ts`、`settingsNavigation.ts`、`settingsSearchIndex.ts` 和语言包完成注册 |

## 3. 第一阶段实施与验收清单

- [ ] 先更新引擎规格和合同，核对无工作区时的 CLI 生命周期、账号失效信号及多窗口通知路径。先补 CLI 回归用例和桌面 E2E，再改实现。
- [ ] 修复 A → B 发布，验证分页、隐藏项、重复游标、并发合并、迟到请求、注销重订阅、回退与双失败。用基线接收方验证快照和增量均兼容。
- [ ] 实现本机版本检查。覆盖系统与内置版本不同、开发覆盖、损坏资源、预发布比较、断网和没有打开项目的场景。
- [ ] 接入设置页。对照同一运行时的可见模型 ID 和档位，验证新增模型同时出现在设置、新任务草稿和已有会话选择器。验证下架、外部换号、多窗口和配对工作区隔离。
- [ ] 测试使用临时 `ZCODE_DATA_BASE_DIR`。执行相关 CLI 测试、`pnpm architecture:check --changed`、`pnpm typecheck`、`pnpm lint` 及 React Hooks 专项检查。分开记录开发态、实际安装包和各平台验收结果。

### 3.1 第一阶段施工记录（2026-12-20）

- 已接入本机版本查询、官方稳定版检查和目录同步。Gateway 按本次结果重新发布，Host 在工作区配置整体替换时显式传递目录清除信号。既有会话模型引用及思考强度执行策略未修改。
- 目录缓存按 CLI 实例持有。每次读取时对照入口、主目录以及配置和登录文件元数据，查询完成后复核。仅有相同文件标记时才允许双失败后保留历史。文件标记不能识别全部系统钥匙串切换，未验证无文件标记的真实换号。
- CLI 定向三组 43 项通过，覆盖主动刷新、过期保留、模拟换号、版本比较、断网、A → B 及桌面和手机订阅的目录替换与清除。扩展协议套件有一项 Windows Shell 快照断言失败，使用基线源码复验同样失败（`zcode-protocol.test.ts:4463`）。
- macOS 开发态候选 E2E `desktop-e2e-20261220154642870-p29023-d04a0bc19911a56e` 通过。隔离数据根和 Codex 主目录，不配置供应商，读取版本后刷新目录，逐一核对新任务模型菜单包含全部设置页模型 ID。
- 使用轻量 npm latest 接口后重新构建，macOS 候选 `desktop-e2e-20261220154800714-p30127-8e02741c91d8cf9e` 开启 `FENJUE_E2E_CODEX_REGISTRY=1` 通过，覆盖在线检查、目录刷新和新任务选择器逐项核对。根与 bootstrap 类型检查、架构检查及 Lint 通过。Hooks 专项对照基线，App.tsx 四条既有多余依赖告警未变。
- 待验收项目包括无项目冷启动、真实登录切换、已有会话模型上下架、多窗口及配对设备隔离、Windows/Linux 实机和签名安装包。上方组合清单按整项验收勾选。

## 4. 第二阶段 · 管理能力扩展待办

以下五项按项实施和验收。第一项从独立下载与验签开始，完成安装和回滚验收后再勾选。

- [ ] **独立下载安装、升级及回滚 Codex CLI**。使用独立可写版本目录，保留随包运行时。校验来源、完整性、平台架构及协议兼容性后原子切换。验证下载中断、签名失败、Windows 文件占用、多窗口并发、运行中会话版本绑定及回滚。不得覆盖签名应用内部文件或系统全局 CLI。
- [ ] **自定义模型、隐藏模型、默认模型覆盖**。将用户规则与官方目录分开保存，明确优先级、适用范围和恢复默认行为。验证重新同步后保留用户规则，隐藏或失效的默认项不导致已有会话被静默换模。
- [ ] **账号登录、退出及套餐管理**。优先复用 Codex 官方授权流程，明确套餐信息与可管理操作的官方支持范围。验证登录取消、退出、切换账号、套餐变化和缓存失效，凭据不得进入日志、工作区广播或配对消息。
- [ ] **修改现有思考强度执行策略**。复核显式 `low` 被提升为 `medium` 及 `optionSpecs` 固定三档的行为。统一模型支持档位、官方默认、用户选择和实际提交值的规则。以 `turn/start.effort` 和历史提前结束场景回放验收，覆盖缺省与不支持的档位。
- [ ] **远程管理配对电脑的 Codex CLI**。由目标 Host 执行并返回结果，明确设备授权与操作范围。验证本机和对端版本不同、离线、断线重连、重复请求、撤销配对及旧端不支持的场景。禁止将对端操作回退到本机执行。

### 4.1 独立下载与验签

CLI 的 codex-engine 模块独占候选归档。输入是已检查的稳定版本和本机暂存父目录，平台由进程确定。每次调用独立建目录，多窗口不会共用半包。后续安装器只接收成功返回的路径，不扫描目录自动激活。此步骤不开放远程写接口，不影响已运行会话。

```text
指定版本 → 官方 npm 平台元数据 → 固定公钥验签 → 独立临时文件
    → 流式 SHA-512 校验 → 同目录改名 → 返回候选归档
    → 任一失败或取消 → 清理本次临时目录，保留当前版本
```

验收覆盖平台错配、重定向、签名无效、内容损坏、下载中断和真实平台包。后续仍须验证解包、协议兼容、原子激活与回滚。

2026-12-21 验收记录：隔离数据根下，运行时、目录、引擎和 Gateway 四组回归 49/49 通过，含真实下载并校验 macOS arm64 0.179.0。另在收到归档响应后取消，确认临时父目录为空。六个平台只核过元数据签名，除本机外未下载实包。尚未接入设置页、解包、激活或回滚。
