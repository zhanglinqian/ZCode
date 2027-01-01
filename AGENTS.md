## 核心原则

- 新增或修改行为前，先更新对应 spec；目录不存在时按需创建。先明确产品规则、状态所有者、接口和验收场景，再实现代码。
- 以当前检出的源码、`package.json` 和架构策略为准。说明中只保留当前仓库提供的功能、命令和文件；删除功能时同步清理指令和技能中的引用。
- 定位问题时，未明确要求修改代码就先调查原因。结合源码、日志和运行时证据，区分已确认原因与待验证假设。
- 保留与任务无关的本地改动，不自行恢复已移除的模块或内部依赖。

## 提交与推送

- 每次改好的功能，在审查/验证确认没问题后直接提交代码并推送，不需要再单独询问。
- 只有需要合并主分支（main/master）时才找用户确认。
- 只提交本次相关改动；工作区里其他会话的未提交改动保持原样，不混入提交。

## 新功能架构与上游合并

- 本仓库定期合并 ZCode 上游。新增功能默认采用**独立功能模块 + 薄适配层**，把持续合并上游作为设计和验收条件。优先复用现有模块、公开接口和扩展点，按现有分层组织代码，无需为每个功能新建包。
- 在对应 spec 中标明功能自有状态、复用的上游能力、必须改动的上游文件及接入原因。功能规则和新增状态归所属模块，适配层只做接口转换、依赖注入、事件转发和生命周期衔接。共享入口只保留必要的注册、挂载与释放，避免散布产品分支、复制上游实现或引入第二条写入路径。
- 现有接口不足时，先评估最小、向后兼容的扩展。**只有独立模块、薄适配和最小扩展均无法满足需求时，才考虑大改 ZCode 源码。** 动手前在方案中列出已核实的限制、替代方案不可行的依据、最小改动范围、后续合并风险、回归与回滚办法，先与用户确认。
- 验收时复核共享文件的差异和原有行为。后续合并上游时，即使 Git 自动合并成功，也要核对受影响的接入点、接口语义、状态归属和生命周期，重跑对应场景。上游提供同类能力时先评估复用与迁移，避免两套实现同时接管同一职责。

## 命令与仓库结构

开工前运行 `node scripts/check-workspace-freshness.mjs` 检查基线。Node 版本以 `mise.toml` 为准。

以下命令从仓库根目录执行：

| 用途             | 命令                                                      |
| ---------------- | --------------------------------------------------------- |
| 类型检查         | `pnpm typecheck`                                          |
| Lint             | `pnpm lint` / `pnpm lint:fix`                             |
| 格式检查         | `pnpm fmt:check`                                          |
| 桌面开发         | `pnpm dev:desktop`                                        |
| Web 开发         | `pnpm dev:web`                                            |
| 提交前检查       | `pnpm verify:pre-push`（工作区、Lint、schema 与架构检查） |
| 架构检查         | `pnpm architecture:check --changed`                       |
| 模块阅读包       | `pnpm architecture:context <module-id>`                   |
| 未使用依赖与导出 | `pnpm knip`                                               |
| 导出引用查询     | `pnpm dep:refs --list-exports <file>`                     |

App 业务单测已退役，不新增或恢复 App 业务单测 test/spec 或 `contract.test.ts`；保留 CLI、CUA、E2E、浏览器验收和工程门禁测试。工程 Vitest 使用 `pnpm test:engineering <文件>`，push 自动运行 `pnpm test:engineering:affected --scope push`，CLI/CUA 使用各包独立入口，不默认全量。范围见 [测试规格](docs/testing/unit-test-quality.md)，推送合同见 [pre-push 说明](docs/testing/pre-push-hook.md)。

测试入口以目标包当前的 `package.json` 和实际测试文件为准，不假定存在统一的单测或 E2E 命令。

- `packages/desktop`：Electron main、host、renderer。
- `packages/web`、`packages/server`：Web 客户端与服务端。
- `packages/ui`：共享 React 组件、hooks 与 Zustand store。
- `packages/services`：业务服务；`packages/rpc`：RPC 框架。
- `packages/shared`：共享协议与类型；`packages/client`：Agent 客户端 SDK。
- `apps/zcode-cli`：Agent CLI 与运行时。
- `packages/session-control`：会话控制核心（contract/domain/app 分层，CLI 与 App 用例隔离）；`packages/services/src/app-control`：App 控制面。
- `packages/plugin-api`：对外发布的插件扩展类型 SDK（`@zcode-dev/plugin-api`，非 private）；`packages/services/src/extensions`：扩展宿主。
- `packages/web-share`：Share 静态落地页独立入口；`packages/share-ui`：Share 只读 presentation 层。二者都不依赖 `@zcode/web`/`@zcode/ui` 包，靠源码级引用与构建别名隔离依赖闭包。
- `packages/design-runtime`：浏览器设计模式运行时；与本文件提到的 `DESIGN.md`（ZCode 自身 UI 规范）无关，勿混淆。
- `packages/android`：Android 手机远控客户端（Kotlin/Compose，独立 Gradle 工程，**不在 pnpm workspace 内**，不参与 `pnpm typecheck`/`pnpm lint`/`pnpm knip`）。
- `packages/e2e-report`：E2E 报告站；`apps/dev-docs`：开发者文档站。
- `CONTEXT.md`：插件商店领域词汇；修改相关 UI 前阅读。
- `DESIGN.md`：UI 设计规范；修改 UI 前阅读。
- `documents/`：项目文档索引（`documents/索引.md`），模块级专题与代码覆盖矩阵；改代码前先查对应模块专题。

## 实现与验证

- 代码改动使用 `.agents/skills/architecture-governance/SKILL.md`，先运行架构检查，再读取目标模块的受控上下文。
- 避免重复状态和多条写入路径。明确唯一所有者、接口、依赖方向、事件顺序与幂等边界，不能用超时掩盖同步问题。
- App 行为改动先更新 spec，确定 E2E、浏览器验收或可重复运行时场景；交互改动先维护 E2E 再改实现。工程工具、CLI/CUA 先补其回归测试。实际执行必要验证，未执行或环境受限时如实说明。
- 修复 bug 时用中文注释说明原因和修复依据。发现设计缺陷时先与用户对齐，不不断增加兜底分支。
- PR 描述须说明背景、设计意图与修改前后行为；包含 bugfix 时逐项说明触发场景、根因证据、修复机制及回归验证，并尽量关联已有工单链接。未确认的根因或引入提交如实标注，不根据模块或时间接近推断归因。
- 涉及状态、时序、远端或异步同步的方案，用图展示所有者及事件顺序。
- 必须执行 `pnpm typecheck` 和 `pnpm lint`，报告真实结果，不将已有失败写成通过。
- 修改 React 组件或 hooks 后，必须运行 `pnpm lint`（Oxlint），检查 `react/exhaustive-deps` 和 `react/rules-of-hooks`。复核本次改动新增及相关的缺失、多余、不稳定依赖与调用位置诊断，不能因仅告警或退出码为 0 就忽略，也不机械补齐整个对象依赖或禁用规则。被根配置忽略的文件须按 [React Hooks 检查](docs/testing/react-hooks-lint.md) 补做专项扫描；渲染问题仍须运行时验证。
- 使用异步文件和网络 IO；跨包导入使用公开入口，遵守现有路径别名。
- 禁止 UI 直接调用 Repo、Service 引用 Runtime 具体实现、跨域导入实现细节及循环依赖。

## UI 与平台边界

- 遵守 `DESIGN.md`，复用已有组件，兼顾桌面与手机 Web 的布局、交互、主题和国际化。
- 组件通过 `packages/ui/src/hooks/` 访问服务；平台操作通过 `IPlatformService`（`packages/shared/src/platform.ts`），不直接调用 `window.zcode`。
- 通过依赖注入处理 Desktop、Web、本地和远程环境的差异，并兼顾 Windows、macOS 和 Linux。
- Zustand 状态位于 `packages/ui/src/store/`。广播同步的主题、语言等字段需要防止回环；UI 局部状态不应被误当作服务端事实。
- hooks 中含 JSX 的文件使用 `.tsx`。

## 进程、协议与远程控制

- Desktop app 通过 stdio 与 Agent 通信。协议改动同步更新 `packages/shared/src/zcode-protocol/index.ts`，提供严格类型与运行时校验。
- Main 负责窗口、原生操作、进程调度和消息转发，不承载 task/session 业务状态。
- 每个窗口使用一个 window-scoped Local Host；本地 workspace 共享该 Host。远程 workspace 由窗口内的连接注册表管理，不另建 Desktop Remote Host。
- 手机远控连接桌面已有 Host attachment，复用会话运行时；不为手机另起 Agent、Local Host 或远程会话。
- Desktop 的 `desktop-continuous` 实时链路与手机的 `web-remote-replayable` 恢复链路必须明确区分。修改 stream、snapshot、queue 或重连时，同时验证两种语义。
- 外部 relay 与 Main 只做鉴权、配对、心跳、转发及 attachment 调度，不保存任务队列、快照等业务状态。
- 已接受的 busy/running 输入由 CLI/runtime `CommandInbox` 串行 admission；Renderer 只保留未提交草稿与 pending optimistic overlay，Host owner/lease 负责路由。
- 保留 owner/lease、跨 Host 路由和 stale run 防护，不能仅根据单一路径删除边界判断。

## Workspace Identity

- `workspaceIdentity` 用于身份隔离，`workspacePath` 用于文件操作、命令 cwd、Git 和路径展示。
- 身份 key 统一为 `workspaceIdentity?.trim() || workspacePath`，适用于去重、绑定、缓存、队列、持久化和请求关联。
- 远程链路贯穿传递 `workspaceIdentity` 与 `remoteSessionId`，不得仅按路径匹配。
- 新接口保留本地路径 fallback；远程 identity 复用现有构造和解析工具，不在业务代码中手写格式。

## Fen Jue 发布（增量更新）

- **打包发布默认用保存工作流执行**：用户要求打包/发布焚诀（1 端或多端）时，默认运行项目保存工作流 `fenjue-release`（`.zcode/workflows/fenjue-release.dwf.ts`；参数 `platforms`、`channel`、`publish`；执行依据见 `docs/desktop/fenjue-release-workflow.md`）。只有工作流不可用、运行失败，或用户明确要求手工时，才按手册手工分阶段执行，并在汇报里说明原因。工作流唯一不做的前置是升版本号；**提交、合并 `main`、推送 `origin/main` 由工作流阶段 0 完成**：有未提交改动就按 Conventional Commits 提交（中文描述、首行 ≤ 50 字符、不跳过钩子、不加 co-author），不在 `main` 就切过去 `--no-ff` 合并。主控抓取并合入远端 `main` 后核对本轮版本，再推送并复核完整 SHA。改动里出现凭据类文件、合并冲突或推送失败时停下交还用户，不自动解决、不强推、不自动 rebase。
- **工作流支持 Mac 或 ROG-9 Windows 作为主控**：当前设备负责阶段 0、源码对齐、构建编排与上传；构建/签名/promote 按角色固定——macOS/Source Server 上传与 operator promote 归 Mac，Windows 归 ROG-9，Linux/Android 构建、Android candidate 生成与上传归 WSL（使用 rog9-upload）；WSL 不作主控。Mac 是发布锚点，不得把 operator/mac-upload 证书复制到 Windows/WSL。工作流文件在 `.zcode/workflows/`（`.gitignore` 忽略），跨设备需同步同一份脚本。
- **新增依赖要先在构建机安装**：`pnpm bundle:desktop` 不会自动安装依赖。当版本变更了 `package.json` / `pnpm-lock.yaml`（新增或升级 npm 依赖）时，远程构建机（ROG-9 / WSL）构建前必须先 `pnpm install --frozen-lockfile`。
- **四端默认构建机固定**：macOS 在本机 `/Volumes/data/GitHub/ZCode`；Windows 在 ROG-9 `E:\GitHub\ZCode`；Linux 与 Android 都在 ROG-9 Ubuntu WSL 主仓库 `/home/zhang/project/github/ZCode`（Android 工程为该仓库内 `apps/fenjue-mobile`）。不得复制源码到其他目录构建。
- **开包前先把代码落到已推送的 main，再对齐源码**：以阶段 0 推送后主设备主仓的 `origin/main` 完整 commit SHA 为唯一目标。检查 Mac、ROG-9 Windows、ROG-9 WSL 三个 checkout 的 Git 根路径、HEAD 与工作区；全部干净且确认不 ahead/diverged 后，才允许对落后的远端执行 `pull --ff-only origin main`。必须再次确认三个 checkout 完整 SHA 相同，Android 复用 WSL 这份 SHA；所有对齐完成前不得启动任何一端构建。任一 checkout dirty、ahead、分叉、路径错误或无法快进就停止并报告，禁止 reset/stash/clean。WSL 内的 git 检查必须在 WSL 内执行，不能从 Windows UNC 路径判断 dirty。
- **四端应用与 Source Server 构建，上传走单通道队列**：Linux 与 Android 共用 WSL 检出但写入面不相交（桌面打包不涉及 `apps/fenjue-mobile`、不依赖 `packages/web`；vite 8 的一次性 `vite build` 不写 `node_modules/.vite`）；四端应用并行构建，Mac 上 Source Server 制品与 macOS 应用构建串行，避免争用 agent bundle/server-cli 缓存。每次发布都构建并验包 `linux-x64`、`linux-arm64`、`darwin-x64`、`darwin-arm64` Source Server 归档与描述符。构建任务不得清理其他任务的构建目录与日志。任一成功产物进入单通道队列，同一时刻只有一个平台在 stage/upload/seal，同时入队时按 `macos → windows → linux → android → source-server` 定序。Source Server 只 seal 到版本目录，无 `current` 入口、不 promote；Source Server 构建/封存失败时不得 promote 本轮应用平台。应用平台自身构建失败不影响其他应用平台；任一上传失败则停止队列、不 promote，已封存产物保留供重跑复核。
- 若发布改动 `package.json` / `pnpm-lock.yaml`，对齐后先在 Mac、ROG-9 Windows、ROG-9 WSL 主检出分别运行 `pnpm install --frozen-lockfile`；Android 在 WSL 另运行 `flutter pub get --enforce-lockfile`。所有构建均记录并复核 pinned commit，构建中不得改变源码。
- 构建阶段不得丢弃任何改动：阶段 0 已把未提交改动提交入库，构建期间不得为构建执行清理、重置或覆盖工作区。遇到影响构建的冲突先报告，不自行丢弃改动。
- 不得为构建复制整份源码、另行 clone、创建 worktree 或使用独立源码副本。构建缓存与临时文件允许输出到独立目录，但构建输入始终来自上述主源码目录。
- **打包文件统一放在项目根目录的 `build/` 下**（不入库）：本机留档按服务器同样的结构归拢到 `build/fenjue-releases/<ver>/<platform-arch>/`（Android 为 `build/fenjue-releases/<ver>/android-arm64/`，含 APK、`latest.json` 与 `signatures/`），安装包、blockmap、`.sig`、清单与校验和一并放入。不放到桌面或其它目录；Mac 构建机上的产物在发布完成后同步一份到该目录。
- 发布流程以 `docs/desktop/fen-jue-product-identity.md` 的「发布流程」为准：先传版本目录 `fenjue-releases/<ver>/<platform-arch>/`，**最后**才切 `current/<platform-arch>/` 的清单；历史版本目录与 blockmap 不得删除。
- **源站是 NAS RustFS 对象存储（2026-12-16 切换）**：四端产物经发布器写桶 `fenjue-dist`（`services/release-publisher/production/`，配置见 `deploy/object-store.md`）；公网下载由中枢殿 nginx `proxy_pass` 到桶（客户端清单 URL 不变）。中枢殿 `/var/www/fenjue-releases` 保留只读作为回退，不再作为源站更新。运维/网络路径（WG + 行渊 SNAT）与切换记录见并存方案 §9.7。
- **Windows 包由 ROG-9 直接上传发布器**（`fenjue-release` 走行渊 WireGuard 入口 `https://10.9.0.6:8443`），不要先取回 mac 再从 mac 上传。mac 只负责签 Windows 包：需要签名时把 `.exe` 取回、签完把 `.sig` 传到 ROG-9，随包一起从 ROG-9 上传。
- mac 包由 mac 构建机直接上传发布器；Source Server 四种归档也在 Mac 构建并上传，构建命令必须显式设置 `ZCODE_ENV=production ZCODE_FENJUE_IDENTITY=1`，避免 tsx 身份回落生成官方制品；必须使用线上已授权 `source-server` 的 `rog9-upload` 身份，按版本封存且不 promote。已封存版本不可重封；修复既有版本需单独确认存储侧修复路径，不得在标准工作流中绕过保护。
- 上传前核对应用产物 sha512 与清单一致；Source Server 每个归档除核对 sha256/size 与描述符一致，还要确认 `manifest.json.productId=fenjue`、含 `bin/fenjue` 且不含 `bin/zcode`；清单内的相对 url 必须改写为绝对 URL。
- **预览通道（验证版 OTA，2026-12-08）**：发布器支持 `stable`（落 `current/<platform>/`，兼容旧客户端）与 `preview`（落 `current-preview/<platform>/`）两个通道；通道写在**已签名的发布清单**里（`stage -channel preview`），`promote -expected <旧摘要> <platform> <version>` 自动按清单通道落目录，stable 流程不变。客户端设置「接受提前收到预览版更新」（`receivePreviewUpdates`）打开后更新检查指向 `current-preview/`，关闭指向 `current/`。
- **验证版版本号策略**：preview 包版本号 = **stable 基线 + 1 的 `-a` 预发布号**（stable 在 4.0.32 时验证版用 `4.0.33-a`）——electron-updater 的 semver 比较要求预发布基线高于正式版才会被识别为更新；验证版转正 = 同一改动升正式号（`4.0.33`）重发 stable 通道，stable 用户不会收到预发布包。
- **Linux 与 Android 都在 ROG-9 的 Ubuntu WSL 主仓库 `/home/zhang/project/github/ZCode` 构建**（Windows 访问路径 `\\wsl.localhost\Ubuntu\home\zhang\project\github\ZCode`）；Linux AppImage-only 构建与 Android arm64 release APK 共用这一个 checkout，两者同时构建、各写各的输出目录，互不清理。Windows 包仍在 ROG-9 原生主检出构建。**三台构建机的工具链一致，均由 mise 管理**：WSL 的 Node/pnpm/Flutter/Android SDK/JDK 与 Mac、ROG-9 Windows 同源，预检只需确认 `flutter`、Java 17、`aapt`、`apksigner` 在 mise 环境下可用、版本符合，并核对仓库忽略的 `apps/fenjue-mobile/android/local.properties` 指向 WSL 的 SDK 路径；发现版本/路径异常才 blocker，不自行安装或升级工具。发行 keystore 与密码文件只读使用 ROG-9 用户已有的 `/mnt/c/Users/zhang/.fenjue-release/secrets/`，不复制密钥。Web bundle 输出缓存指向 WSL `build/` 下，构建后 pinned source checkout 必须仍干净；APK 验包后留在 WSL，candidate 清单在 WSL 用现有更新签名私钥生成，随后经 WSL 的 rog9-upload 身份 stage/upload/seal；不回传 Mac。禁止回退到 `/mnt/e/GitHub/ZCode` 或在 Windows 原生仓库构建 Linux/Android。

## 日志

- UI 使用 `packages/ui/src/logger.ts`，不直接使用 `console.log` 或 `window.zcode?.log`。
- Agent/session/runtime 相关服务日志使用 `createServiceLogger(scope)`（`packages/services/src/logger/serviceLogger.ts`）。
- `debug` 用于协议原始数据、流式 chunk 和逐条工具更新等高频诊断，生产环境不落盘。
- `info` 用于进程和会话生命周期、权限结果、一次性初始化等生产可用事件。
- `warn` 用于可恢复异常；`error` 用于崩溃、握手失败、鉴权丢失等不可恢复错误。
- 不在日志、示例或提交中写入凭据、真实用户数据和内部服务地址。
