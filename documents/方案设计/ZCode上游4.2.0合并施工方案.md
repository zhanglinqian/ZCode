# ZCode 上游 4.2.0 合并施工方案

> 状态：待实施。本文记录 2026-12-09 的远端核对和三方试合并结果。已完成源码勘察，实际合并、构建和运行时验收待执行。

## 1. 施工基线与范围

建议从焚诀私有主线 `origin/main@8db8bda0` 建立集成分支，对官方 `upstream/main@82a618d4` 做一次保留双亲的合并。共同祖先为 `a4b44451`。开工时重新核对远端和本地引用，若 SHA 变化，重新计算冲突、提交范围和受影响的验收项。

功能分支 `feat/20261207-paired-model-facts@a442956f` 比该主线多 3 个提交，分别涉及分组失败提示、仅控制端设备状态、桌面版本升至 4.0.41。建议按独立交付处理。盘点时主工作区另有 14 个已跟踪文件有未提交改动和 3 个未跟踪目录。源码合并使用独立工作区保护现场，出包时使用各平台规定的主源码目录，保留原有文件和改动。若原目录的并行改动会混入候选包，先排出构建窗口并核对实际构建输入。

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

两次使用 `git merge-tree --write-tree` 模拟，冲突路径相同。未提交的 `docs/settings-mcp-list.md`、`package-lock.json` 也与上游重叠，留在原工作区单独处理。

- **CLI 5 处**。`00-tool-change-chain.md`、会话库 `migrations.ts`、`session-store.test.ts`、`attachment-media-resolver.ts`、`media-attachment-path.ts`。
- **Desktop 5 处**。`electron-builder.config.js`、`src/host/index.ts`、`src/main/autoUpdater.ts`、`src/main/index.ts`、`e2eSpecAdmission.test.ts`。
- **服务与协议 2 处**。`settingService.ts`、`channels.ts`。
- **UI 7 处**。`SettingsPage.tsx`、`ComposerModelMenu.tsx`、`useUsageEntitlement.ts`、`en-US.ts`、`zh-CN.ts`、`SessionPane.tsx`、`useV4SessionQuotaBanner.ts`。
- **工程与文档 4 处**。`architecture-policy.yaml`、根 `package.json`、`conversation-session-case-catalog.md`、`conversation-session-e2e-coverage-matrix.md`。

## 3. 施工与阶段验收

### 3.1 固定引用并恢复工程基线

1. 核对官方与私有远端 SHA、目标分支祖先关系及待合提交。记录焚诀现有行为、当前工作区状态和拟验收场景。
2. 在独立集成分支做三方合并。按实际 `package.json` 同步包清单、`pnpm-lock.yaml` 和上游 `chokidar@4.0.3` patch。逐项复核架构准入和 E2E 登记，保留仍有效的焚诀例外。
3. 验证依赖可按锁文件安装，执行 `pnpm typecheck`、`pnpm lint`、`pnpm architecture:check --changed`，复核 React Hooks 诊断。最终候选按仓库合同跑 `pnpm verify:pre-push`。先按当前包脚本确认测试入口，再跑受影响的 CLI、工程和 E2E 用例，使用临时 `ZCODE_DATA_BASE_DIR`。

### 3.2 优先处理数据迁移与冷重启

- 在 [会话库迁移](../../apps/zcode-cli/packages/adapters/src/storage/session-store/migrations.ts) 同时保留 `0027_goal_continuation_allowance` 和 `0027_session_owner_project_path` 的完整 ID 与原 SQL。迁移账本按完整 ID 和 SQL 校验和记录。自动合并的 schema 基线已含续跑和项目归属两组字段，施工时以实际迁移后的库结构核对，执行 `pnpm db:schema:check` 和受影响的 CLI 存储测试。
- 用空数据目录、共同基点旧库和已应用焚诀续跑迁移的现行旧库副本验证升级。核对已应用迁移的账本、旧会话历史、项目归属及续跑字段。用隔离目录验证迁移中断、重试、冷重启和旧任务继续执行。
- 将上游迁移入口接到焚诀 [共享数据根解析器](../../packages/shared/src/node/dataRootPaths.ts)。联合核对 `paths.ts`、启动设置、Main、Host、CLI 和用户级 MCP 配置，验证焚诀与官方实例各自读写自己的数据目录。

### 3.3 合并会话、配对、附件与模型

```mermaid
flowchart LR
    D[桌面 Renderer] -->|desktop-continuous| H[窗口 Host / 对端 Host]
    M[手机远控] -->|web-remote-replayable，经现有 attachment| H
    H -->|owner / lease 路由| R[CLI Runtime / CommandInbox]
    R -->|会话快照与事件| H
```

- 从 Main handler、preload 到 Renderer 的 `IPlatformService` 逐层核对配对和附件入口。Main 管窗口和转发，Host 按 `workspaceIdentity` 与 `remoteSessionId` 路由，Runtime 持有会话和输入 admission。验收同路径不同身份、对端套餐、仅影响目标设备的断线重连、桌面连续流和手机断线重放。校验忙时已接收的输入只执行一次，旧 run 的事件无法更新新 run。
- 验收 Worktree 创建、删除、关闭窗口及远端服务重启守卫。用隔离仓库验证操作前后的会话归属和任务 cwd。附件覆盖应用冷启动、运行中、多窗口和远程工作区。
- [内置供应商 JSON](../../config/provider/zcode-builtin.json) 在两次试合并中均自动得到 revision 53，官方 `providerConfigRules`、`modelConfigRules` 与上游一致，两份焚诀专项层逐项保留。通过现有解析器和真实包验证 Bundled → Active → CDN 刷新，核对 GPT-6.2、最低开启思考档及一次性迁移。现有规格引用的独立声明文件和生成脚本未出现在此次提交树中，施工时以实际代码和产物为验收依据。
- 合并设置页、模型菜单、额度提示与五种语言文案。覆盖 5 小时额度、加油包余额和购买资格的独立口径，以及模型接力候选、排序和保存。 [焚诀行为差异](../../docs/fen-jue/behavior-deltas.md) · [模型接力规格](../../docs/fen-jue/model-relay.md)

### 3.4 三端打包与实际升级

macOS 使用主源码目录构建 arm64 包，Windows 在 ROG-9 构建 x64 包，Linux 在 rog9-wsl 构建并在 550w 或行渊验证。实际安装包归档至 `build/fenjue-releases/<ver>/<platform-arch>/`。检查包内身份、候选提交、版本、更新入口、签名和摘要。

| 验收项 | 通过条件 |
| --- | --- |
| macOS 与 Windows OTA | 以已发布旧包为来源，具备匹配缓存时验证差分，随后完成验签、安装、重启和版本核验。Windows 验证安装位置及需要提权时的交接 |
| Linux OTA | 验证 deb 下载、实际条目验签、提权安装和启动，检查旧客户端兼容性 |
| 验签拒绝 | 缺签名、签名损坏或包内容不符时无法进入可安装状态。核对实际下载条目的 `fenjueSigUrl`、Ed25519 和 `sha512`，并复核官方 Windows 校验与焚诀分支各自可达 |
| 升级后的会话 | 旧任务可打开和续跑，手机断线重连可恢复同一会话，桌面与手机分别记录验收结果 |

候选验证顺序为旧版焚诀携带隔离数据副本启动 → 下载并验签 → 安装后冷启动 → 打开旧任务并继续 → 手机断线重连并恢复同一会话。 [发布与验签合同](../../docs/desktop/fen-jue-product-identity.md) · [配对设备规格](../../docs/paired-devices/README.md) · [Worktree 规格](../../docs/git/worktree.md)

### 3.5 放行与回退

完成源码门禁和三端安装验收后，再按授权推进分支合入和预览发布。先封存版本目录，再更新对应的已签名预览清单，切换后复核入口，历史包与 blockmap 保留。记录候选 SHA、各端包摘要、验收证据和上一版清单摘要。升级验收失败时停止晋级，已迁移的验收设备需要验证旧应用与旧版可读数据副本一同恢复。OTA 指针回退只影响后续更新检查。

排期预留 3–5 个工作日。源码整合和工程门禁约 1–2 天，旧库迁移、三端实装和手机联验约 2–3 天。正式放行以候选包实测结果为准。
