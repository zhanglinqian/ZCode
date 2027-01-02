# 焚诀打包工作流（fenjue-release）

## 全平台 P2P 上传约定（2027-01-01，待上线验证）

焚诀受管工作流设 `FENJUE_RELEASE_REQUIRE_P2P=1`。五类制品所有 PUT 均须经有效 descriptor 和 P2P，缺失或失效时中止。仅 Host 确认连接故障后允许在同一总截止时间内换租约，重新建链并按服务端持久 offset 续传。认证、路由、撤销和取消错误均终止。下文涉及 WireGuard 数据回退的规则仅适用于非严格调用。控制面继续沿用 mTLS。

```text
串行队列 → supervisor 管理本机 Host 和租约 → 认证 P2P → CLI PUT → 行渊持久化 offset
连接故障 → 释放旧租约 → 新建 P2P 租约 → 核验 offset → 续传
```

行渊 LAN 接收端只允许显式配置的 Linux 网桥与物理从端口组合，建立和持续核验期间要求直连路由、邻居和内核转发表一致。无法证明对端经指定物理口或发生换路时拒绝。独立服务每端只持有自己的私钥，按设备公钥、角色、产品和设备 ID 复核配对，撤销时关闭关联连接。验收覆盖断线、撤销、错误网卡、取消、全部分片来源和封存摘要。

**暂时缺口 SACK 合并预算与遥测（2027-01-02）**：行渊接收端 peer 默认开启 gap-ack，豁免窗口预算可用 `FENJUE_RELEASE_UPLOAD_SCTP_GAP_ACK_MS` / `FENJUE_RELEASE_UPLOAD_SCTP_GAP_ACK_TSNS` 调整（上限 120ms/4096 TSN，缺省见 peer 部署记录）。每条上传连接结束时 peer 输出一行 `upload-stats {…}` 摘要到 stderr（行渊走 journald；构建机同时追加 `~/.fenjue-release/p2p/upload-stats.jsonl`）：接收端带缺口合并计数（延迟/窗口内补齐/到期转原生），发送端带 cwnd 采样与下降次数——cwnd 长期低位即为乱序减窗慢流的直接证据。

> 2026-12-28｜对应保存工作流 `.zcode/workflows/fenjue-release.dwf.ts`（ZCode 项目作用域；本仓库 `.zcode/` 在 `.gitignore` 中，文件仅本机生效，跨机共享需另行同步）。Source Server 加速：Mac 应用构建成功时复用同一 pinned SHA 的 Agent bundle；未构建 Mac 时由 Source Server staging 完整构建一次。四个 OS/架构 target 在隔离的 release 与 `.components/<target>` 临时目录中并行 staging，全部通过后才收集归档并发布 descriptor。基础发布规则以 [fen-jue-product-identity.md](./fen-jue-product-identity.md) 为准，Android 见 [android-incremental-update.md](../../docs/mobile/android-incremental-update.md) 与 [apps/fenjue-mobile/README.md](../../apps/fenjue-mobile/README.md)。

## 默认执行方式

- **打包/发布默认通过 ZCode 保存工作流 `fenjue-release` 执行**：`.zcode/workflows/fenjue-release.dwf.ts`（参数 `platforms=all` 或逗号分隔 `macos,windows,linux,android`；`channel=preview|stable`；`publish=true|false`）。每次运行都会附带构建并验包 Source Server 制品；发布时还会将其封存到版本目录，不生成 current 入口。工作流按本文六阶段编排，子代理照本文各阶段执行。
- 只有工作流不可用、运行失败，或用户明确要求手工时，才按本文手工分阶段执行，并在汇报里说明原因。
- 工作流唯一不做的前置是升版本号（根 `package.json` 与 `apps/fenjue-mobile/pubspec.yaml`）。**提交、合并 `main`、推送 `origin/main` 由工作流阶段 0 完成**：有未提交改动就按 Conventional Commits 提交，不在 `main` 就切过去合并，随后抓取并合入 `origin/main`，核对发布版本后再推送；合并冲突、推送被拒、改动里出现凭据类文件时停下交还用户，不自动解决、不强推。
- 若版本变更了 npm 依赖（`package.json` / `pnpm-lock.yaml`），远程构建机（ROG-9 / WSL）构建前必须先 `pnpm install --frozen-lockfile`（见阶段 2 各平台步骤）；`pnpm bundle:desktop` 不会自动安装依赖。

## 主控设备与角色路由（2026-12-28 通用化）

工作流不再假定必须在 Mac 上运行：**在哪台设备上执行，哪台就是控制面**。支持的主控只有 Mac 与 ROG-9 Windows；WSL 只作为 Linux/Android 构建机，不作主控（WSL 到 Windows SSH 2222 不通，且桌面工作流运行时不在 WSL）。

| 角色 | Mac | ROG-9 Windows | Ubuntu WSL |
| --- | --- | --- | --- |
| 源码检出 | `/Volumes/data/GitHub/ZCode` | `E:\GitHub\ZCode` | `/home/zhang/project/github/ZCode` |
| 构建 | macOS、Source Server | Windows | Linux、Android |
| 上传 | macOS、Source Server（`mac-upload`/`rog9-upload`） | Windows（`rog9-upload`） | Linux、Android（`rog9-upload`） |
| operator promote | **有** | 无 | 无 |

- 主设备是目标构建机时本地执行；否则通过 SSH 远程执行：Mac 主控用 `ssh rog9` / `ssh rog9-wsl`，Windows 主控用 `ssh mac` / `ssh rog9-wsl`。WSL 内的 git 检查必须在 WSL 内执行，不能从 Windows UNC 路径判断 dirty。
- **Mac 是发布锚点**：macOS/Source Server 上传使用 Mac 的 `mac-upload`，所有 promote 使用 Mac 的 operator 证书。主设备不是 Mac 时通过 `ssh mac` 执行；不得把 operator/mac-upload 证书复制到 Windows/WSL。
- Android 在 WSL 构建、验包、生成 candidate，并以 WSL 的 `rog9-upload` 上传封存，不回传 Mac；Windows/Linux/Android 的 sealed state 先汇聚到主设备，再推送到 Mac 供 promote 使用。
- 工作流文件在 `.zcode/workflows/`（`.gitignore` 忽略），跨设备使用需同步同一份文件；Mac 与 Windows 主控的 SSH 别名各自在 `~/.ssh/config` 维护。

## 做什么

把一次焚诀打包/发布拆成六个阶段；**源码对齐与包上传保持顺序，其余互相独立的预检、四端应用构建、Source Server 制品构建、promote 和远端复核并行**：

```text
提交并合并 main 推送 → 对齐 Mac/ROG-9 Windows/ROG-9 WSL → 并行预检、四端应用构建与 Source Server 构建 → 单通道上传队列（先到先传，Source Server 最后）→ 应用平台并行 promote → 应用平台与 Source Server 远端复核
```

- 四个平台共用三份源码 checkout：Mac 本机（macOS 与 Source Server）、ROG-9 原生 Windows checkout（Windows）、ROG-9 WSL checkout（Linux 与 Android）。即使只选部分应用平台，也先按安全规则把这三个 checkout 对齐到同一个完整 commit SHA；检查全部 checkout 后才允许快进落后端。
- 应用平台由用户每次指定（`platforms` 参数），只对所选应用平台构建、上传、切换、复核；Source Server 作为每次版本发布的必需制品自动构建并封存。`publish=false` 时它只在本地构建验包，不上传。
- 依赖与工具链检查、发布版本检查等互相独立的预检并行；依赖安装仅在各 checkout 对齐后按需进行。四端应用构建并行，Mac 上的 Source Server 构建与 macOS 应用构建串行以避免争用构建缓存，并与 Windows / Linux / Android 构建并行。每个成功产物都先本地验包，再进入单通道上传队列。
- **上传是单通道队列**：按入队先后上传，同时入队时按 `macos → windows → linux → android → source-server` 定序。同一时刻只允许一个平台在 stage/upload/seal；Windows/Linux sealed state 回到 Mac 后才启动下一个——行渊发布器由同一上传队列调度。先打完的端不必等其余端构建结束。
- `source-server` 只封存到 `<ver>/source-server/`，不进入 `current/` 或 `current-preview/`，也不执行 promote。四个平台应用入口成功封存后，再 seal Source Server；全部完成后仅对已封存的应用平台独立 CAS promote 并远端复核。
- 任一应用平台构建失败仍按 `partial` 处理；Source Server 构建失败则不 promote 本轮任何应用平台，避免新桌面包上线后缺少同版远端运行时。任一上传失败则停止队列、不 promote 任何应用平台；已封存目录保留，后续重跑按 sealed state 复用。

- **不自动改版本号、不安装或替换应用、不删除历史版本目录/blockmap、不绕过 360 等安全软件、不把密钥口令写进日志或文档**。

## 按端任务行（构建 / 上传阶段卡）

- 工作流用脚本 `task(name, status, detail?)` 在运行面板的阶段卡上按端展示统一状态行：**构建阶段**对每个选中端与 Source Server 发一行（`macOS 构建` / `Windows 构建` / `Linux 构建` / `Android 构建` / `Source Server 构建`），阶段一开始就全部 `queued`（Windows 与 Source Server 同样可见）；**上传阶段**在 `publish=true` 时对每端与 Source Server 发一行（`<端> 上传`），同样先全部 `queued`。
- 状态是闭集 `queued → running → done / failed / skipped`，`detail` 为一行短文本（≤200 字符；错误只取首行）。构建行 detail 写构建机（macOS / Source Server → Mac、Windows → ROG-9 Windows、Linux / Android → ROG-9 WSL）与阶段；Windows 轮询通过后先更新为「验包中」。上传行的 detail 写队列位置与进度（阶段、百分比、速度、剩余），复用已封存写「复用已封存」，队列被前序失败中断或构建失败未入队的端写 `skipped` 并注明原因。
- 任务行与子代理药丸同卡展示：子代理药丸说「谁在做」，任务行说「这一端做到哪」，不替代也不重复子代理的会话记录。`uploadProgress` 表格保留为字节级明细（二者同源、定位不同）。
- 任务行的阶段归属是词法出生阶段（调用点所在的 `phase(...)` 区域；helper 内联到调用点），并发 future 里不受当前阶段时序影响。
- 已知限制：resume 重臂时归约剥掉非终态行（`queued`/`running`），保留终态行；amend 产生新 runId，旧 run 的任务行不导入新 run。
- **运行前置**：主控设备上运行该工作流的应用必须已包含 `task()` facade（本轮改动之后的构建）；旧应用编译该工作流会报 `Cannot find name 'task'`。

## 参数

| 参数        | 类型    | 必填 | 默认      | 说明                                                                           |
| ----------- | ------- | ---- | --------- | ------------------------------------------------------------------------------ |
| `platforms` | string  | 是   | —         | 要打包的平台，逗号分隔：`macos`、`windows`、`linux`、`android`；`all` = 四端。 |
| `channel`   | string  | 否   | `preview` | 发布通道：`preview` 或 `stable`。                                              |
| `publish`   | boolean | 否   | `true`    | `false` = 只构建与本地验包，不上传、不 promote、不复核线上。                   |

平台与版本/目录对应：

| 平台            | 构建机                                                                                                    | 版本来源                                                                             | 归档目录（仓库根相对）                                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `macos`         | 本机（macOS arm64）                                                                                       | 根 `package.json` `version`                                                          | `build/fenjue-releases/<ver>/macos-arm64/`                                                                                               |
| `windows`       | ROG-9 `E:\GitHub\ZCode`                                                                                   | 同上                                                                                 | ROG-9 `build/fenjue-releases/<ver>/windows-x64/`；Mac 留 state 与元数据                                                                  |
| `linux`         | WSL `/home/zhang/project/github/ZCode`                                                                    | 同上                                                                                 | WSL `build/fenjue-releases/<ver>/linux-x64/`；Mac 留 state 与元数据                                                                      |
| `android`       | ROG-9 Ubuntu WSL `/home/zhang/project/github/ZCode`（与 Linux 共用 checkout，两者同时构建，写入面不相交） | `apps/fenjue-mobile/pubspec.yaml` 的 `version: <name>+<code>` → 目录 `<name>-<code>` | APK、candidate 与 release state 均留在 WSL，归档 `build/fenjue-releases/<name>-<code>/android-arm64/` |
| `source-server` | Mac 本机 `/Volumes/data/GitHub/ZCode`（与 macOS 应用构建串行）                                            | 根 `package.json` `version`                                                          | 四种目标归档与描述符放在 `build/fenjue-releases/<ver>/source-server/release/`；state 放在同目录的 `state/`                               |

入口清单（目标通道 `preview` 用 `current-preview/`，`stable` 用 `current/`）：

| 平台    | 入口 URL                                                 | promote 平台名                                |
| ------- | -------------------------------------------------------- | --------------------------------------------- |
| macos   | `http://47.93.185.158/<通道>/macos-arm64/latest-mac.yml` | `macos-arm64`                                 |
| windows | `http://47.93.185.158/<通道>/windows-x64/latest.yml`     | `windows-x64`                                 |
| linux   | `http://47.93.185.158/<通道>/linux-x64/latest-linux.yml` | `linux-x64`                                   |
| android | `http://47.93.185.158/<通道>/android-arm64/latest.json`  | `android-arm64`（版本参数用 `<name>-<code>`） |

## 子代理统一纪律

- 只做 prompt 指定阶段与指定平台的事；结论必须来自**实际执行的命令/文件**，不能凭印象或叙述。
- **不要 `escalate`** 请求人工确认：工作流没有第二层人工关口，需要用户决定的事直接返回 `ok=false` 并在 `error` 说明。
- 所有需要在远端执行、含引号/变量的复杂命令，写成脚本 scp 过去再执行（ROG-9：`pwsh -File`；WSL：`bash`）；不要在 `ssh rog9 '...'` 里拼 `&`（远端默认 shell 是 pwsh 7）。
- 不修改源码/版本号、不提交推送、不安装应用；临时脚本放 `/tmp` 或 `build/`，用完删掉自己创建的临时文件。
- ROG-9 / rog9-wsl 的 SSH 单命令可能 2–4 分钟；`sftp`（scp 多文件/单文件偶发）会挂住——挂起 2–3 分钟就到时停掉该进程换直接 scp 重试，不要并发开多条连接。

## 阶段 0：提交本地改动、合并 main、推送

四端统一从已推送的 `main` 构建。本阶段由工作流以 `git` 确定性执行（按 exit code 判定），不交给子代理，避免子代理自行决定提交内容。

1. 读取主设备工作区状态。若已有未完成的合并，先由用户处理。改动里若有凭据类文件（`.env*`、`*.p12/pfx/jks/keystore`、`*.pem`、`*.key`、`secrets/`、`credentials/`、`local.properties`、`.fenjue-release`、文件名含 password/secret）→ 立即停下列出清单，**不提交**。
2. 有其余改动则提交：`git add -A` → `git commit -F build/fenjue-releases/commit-message.txt`。提交说明按改动内容生成 Conventional Commits 前缀与中文描述（首行 ≤ 50 字符），正文列出改动文件；不跳过 git 钩子，不加 co-author footer。
3. 当前不在 `main`：`git switch main` → `git merge --no-ff --no-edit <原分支>`。合并冲突 → 停在冲突现场交还用户，不 abort、不自动解决。
4. 在主控执行 `git fetch origin main`，把本次抓取的 `FETCH_HEAD` 以 `git merge --ff --no-edit` 合入本地 `main`。本地仅落后时快进，双方各有提交时合并，已包含远端时继续。合并冲突停在现场，其他抓取或合并失败也停止。
5. 核对合并提交上的桌面版本及所选 Android 版本与启动时一致，再执行 `git push origin main`。推送失败时保留 Git 报错及本地提交。
6. 复核本地 `main` 干净，且推送后的远端 `refs/heads/main` 仍等于本轮推送提交的完整 SHA。此 SHA 是四端 pinned SHA。构建机按阶段 1 只做快进。
7. 工作流不改版本号。升版本号仍在开跑前由用户完成。

## 阶段 1：对齐四端源码并预检

四个平台对应三个源码检出：Mac 主仓构建 macOS；ROG-9 原生 Windows 主仓构建 Windows；ROG-9 WSL 主仓同时构建 Linux 与 Android。**无论本次 `platforms` 选什么子集，都先确认三个 checkout 对齐；任一不满足就不启动任何构建。**

1. 读取目标版本：主设备根 `package.json` 的 `version`；Android 的 `apps/fenjue-mobile/pubspec.yaml` 的 `version: <name>+<code>`。
2. 以阶段 0 推送后主设备仓库根的 `HEAD` 为 pinned SHA；要求主设备 branch 为 `main`、工作区干净、`HEAD == origin/main`（阶段 0 已保证）。工作区或版本不符只报告 blocker，预检子代理不自动改版本、提交或推送。
3. **先检查全部远端，再决定是否同步**，避免同步完一台才发现另一台存在本地改动：
   - Mac：主设备是 Mac 时本地检查；否则 `ssh mac`，Git 根必须是 `/Volumes/data/GitHub/ZCode`。
   - Windows：主设备是 Windows 时本地检查；否则 `ssh rog9`，Git 根必须是 `E:\GitHub\ZCode`。
   - WSL：`ssh rog9-wsl`，Git 根必须是 `/home/zhang/project/github/ZCode`；WSL 内的 git 检查必须在 WSL 内执行，不能从 Windows UNC 路径判断 dirty。该 checkout 同时作为 Linux 与 Android 源码。
   - 如果任一远端 dirty、ahead/diverged、路径不是上述主检出、`origin/main` 与 pinned SHA 不同，停止，**不要对任何远端执行 pull**。仅当全部 clean，且 HEAD 落后但可快进至 pinned SHA 时，按 Windows → WSL 顺序执行 `git pull --ff-only origin main`；之后复核完整 SHA 都等于 pinned SHA 且工作区 clean。禁止 reset/stash/clean/建副本。
4. 三处代码都对齐后，**按需**安装依赖（锁文件没变就跳过，不要每次无条件重装——2026-12-26 实测无条件重装让预检耗时 27 分钟）：分别在 Mac、ROG-9 Windows、WSL checkout 检查 `node_modules` 存在且 `git hash-object node_modules/.pnpm/lock.yaml` 等于 `git rev-parse HEAD:pnpm-lock.yaml`（pnpm 安装后会把锁文件副本放在这里；三台机器实测均为 `98a0e50cb08948c63611666057f93bdcca7c8a6b`），满足则跳过，不等或 `node_modules` 缺失才跑 `pnpm install --frozen-lockfile`（Windows 使用 `fj-install-aNN.cmd` 同款 PATH/Node/pnpm 环境；WSL 用 mise Node/pnpm PATH）。**不要用 `cmp`/`fc /b` 逐字节比对工作区的 `pnpm-lock.yaml`**：ROG-9 开着 `core.autocrlf=true`，检出是 CRLF（930409 字节）、安装副本是 LF（903797 字节），永远比不相等。任何 install 失败都在构建前停止。
5. 若选 Android，确认 WSL 工具链可用——**三台构建机的工具链一致，均由 mise 管理**（Node/pnpm/Flutter/Android SDK/JDK 同源），预检只需在 mise 环境下确认 `flutter --version`、Java 17、Android SDK 的 `aapt` / `apksigner` 可用且版本符合，并核对仓库忽略的 `apps/fenjue-mobile/android/local.properties` 指向 WSL 的 SDK 路径；Flutter 依赖同样按需：仅当 `apps/fenjue-mobile/.dart_tool/package_config.json` 缺失或 `pubspec.lock` 比它新时才跑 `flutter pub get --enforce-lockfile`，否则跳过。确认 ROG-9 用户已有 `/mnt/c/Users/zhang/.fenjue-release/secrets/fenjue-android-release.p12` 与 `.fenjue-android-release-password` 可读。只检查版本/路径与文件存在，**不读、不输出口令或 keystore 内容，不自行安装或升级工具，也不从 Mac 复制签名材料**；版本或路径异常才 blocker。WSL 直接只读使用既有更新私钥（`/mnt/c/Users/zhang/.fenjue-release/secrets/fenjue-update-ed25519.md`）生成 candidate，不复制私钥。
6. 目标通道入口须低于目标版本（桌面按 semver，Android 按 `versionCode`），目标不可变版本目录尚未封存。现取线上入口清单判定；版本相等/更高或目标已封存即 blocker。发布时还须确认 `/<ver>/source-server/source-server-release.json` 尚不存在，避免覆盖已封存的同版本远端运行时。
7. 返回目标 pinned SHA、三个 checkout 的完整 HEAD/clean 结果、依赖安装结果、Android WSL readiness（若选择 Android）和实际读到的线上版本。任何 blocker → `ok=false`，不进入构建阶段。

## 阶段 2：构建与本地验包（严禁上传）

Mac、ROG-9 Windows、ROG-9 WSL 的 Linux 构建，以及 WSL 的 Android 构建，**四端同时进行**；Mac 上的 Source Server 制品与 macOS 应用构建串行，以免两条 prepare 流程同时写入 agent bundle 和 server-cli 构建缓存。构建机由主控设备路由：主设备是 Mac 时，macOS/Source Server 本地执行，Windows 与 WSL 远程执行；主设备是 Windows 时，Windows 本地执行，Mac 与 WSL 远程执行。Linux 与 Android 虽共用 WSL 同一个 checkout，但写入面不相交：桌面打包脚本 `packages/desktop/scripts/bundle.mjs` 不涉及 `apps/fenjue-mobile`，`packages/desktop` 也不依赖 `packages/web`；两边唯一的共同点是 `packages/web/node_modules/.vite`，而 vite 8 的 `cacheDir` 读写只发生在 dev server 与依赖预打包路径上，一次性 `vite build` 不写它（依据：vite 8.0.8 `dist/node/chunks/node.js` 中全部 16 处 `cacheDir` 用法）。两个构建子代理**不得清理、改名或删除对方的构建目录与日志**，不得 kill 不是自己启动的进程；构建后仍须复核 checkout 干净。构建子代理**禁止**执行任何上传动作：不运行 `fenjue-release` 的 `stage/upload/seal`、不运行 `fenjue-release-nix.sh`、不运行 `release-win.ps1`、不 promote、不动线上清单。所有构建子代理开始和结束都必须复核其 checkout 仍是 pinned SHA 且 clean。Windows 构建由工作流主脚本使用 WMI 启动并轮询；不得交给子代理管理会被 SSH 会话清理的后台进程。构建阶段按端发 `task()` 任务行（见「按端任务行」）：阶段开头全部 `queued`，开始构建 `running`、Windows 验包前再更一次 `running`，收尾 `done` / `failed`。

### Source Server

每次都为根 `package.json` 的桌面版本生成四种 Source Server 目标。Mac 与 macOS 应用使用同一 pinned checkout；若本轮 macOS 应用构建成功，复用它刚准备并通过构建校验的 `apps/zcode-cli/packages/cli/dist/zcode.cjs`，不要再完整构建 Agent bundle。若本轮未选择 macOS 或 macOS 构建失败，则 Source Server staging 自行完整构建一次 Agent bundle；不复用来源/commit 未确认的旧文件。

在 Mac 仓库根（主设备是 Mac 时本机，否则 `ssh mac`）、使用 `mise.toml` 固定的 Node/pnpm 运行；两个环境变量不可省略：

```bash
# macosBuildOk 由工作流按本轮 macOS 构建与验包结果设置；只在同一 pinned SHA 的桌面构建成功后复用。
if [ "$macosBuildOk" = "true" ]; then
  mise exec -- env ZCODE_ENV=production ZCODE_FENJUE_IDENTITY=1 \
    pnpm --filter @zcode/server-cli exec tsx src/packaging/stageRemoteAssetsCli.ts --skip-agent-build \
    >> build/fenjue-releases/<ver>/source-server/build.log 2>&1
else
  mise exec -- env ZCODE_ENV=production ZCODE_FENJUE_IDENTITY=1 pnpm prepare:remote-assets \
    >> build/fenjue-releases/<ver>/source-server/build.log 2>&1
fi
```

该 staging CLI 先构建一次 `@zcode/server-cli`，然后对四个 target 并行执行 `stageCli --skip-agent-build`。各 target 的 releaseDir、native-tool cache、`components/<target>` 与 `.components/<target>` 临时目录隔离；不得再清理共享 `.components` 父目录。所有 target 均成功后才收集归档并原子写入 descriptor；任一 target 失败时 descriptor 不发布。计时分别记录 server-cli tsup、Agent bundle、每个 target stage 和 descriptor/archive 收集。生成 `packages/desktop/mock-cdn/releases/<ver>/source-server-release.json` 与对应 `zcode-server-*.tar.gz`。本地验包必须核对描述符版本、四个 target 全集、每份归档字节数与 SHA-256；并逐个从归档读取 `manifest.json`，确认 `productId` 为 `fenjue`、存在 `bin/fenjue` 且不存在 `bin/zcode`。身份不符不得 stage/upload/seal。随后复制通过验包的描述符和归档到 `build/fenjue-releases/<ver>/source-server/release/`，作为上传器输入。构建只写 ignored 产物，结束时 pinned checkout 必须仍 clean。已 seal 的版本不可由标准发布器重封；修复已封存版本须经单独授权并通过存储侧修复流程，不能放宽常规预检。

### macos

在 Mac `/Volumes/data/GitHub/ZCode` 仓库根（主设备是 Mac 时本机，否则 `ssh mac`；若本版变更了 npm 依赖 `package.json` / `pnpm-lock.yaml`，先确认 Mac 已 `pnpm install --frozen-lockfile`；`pnpm bundle:desktop` 不会自动装依赖）：

```bash
channelRoot=current-preview # stable 发布改为 current
mkdir -p build/fenjue-releases/<ver>
set -o pipefail
ZCODE_ENV=production ZCODE_FENJUE_IDENTITY=1 ZCODE_DESKTOP_DIST_DIR=dist-fenjue \
  ZCODE_FENJUE_UPDATE_MANIFEST_URL=http://47.93.185.158/$channelRoot/macos-arm64/latest-mac.yml \
  CDN_DOMAIN=http://47.93.185.158 \
  pnpm bundle:desktop 2>&1 | tee build/fenjue-releases/<ver>/macos-build.log
code=$pipestatus[1]   # zsh；bash 用 ${PIPESTATUS[0]}
echo "build_exit=$code" >> build/fenjue-releases/<ver>/macos-build.log
```

- 完整构建，**不要 `--skip-build`**（会沿用旧版号/旧代码）。发布流程不传 `--skip-prepare`；`prepare:agent-bundle` 只有在上次成功准备的 commit 是当前 commit 祖先、差异仅文档或 Android `pubspec.yaml` 版本号、目标环境与依赖锁/CUA producer/staged 目录逐文件哈希都一致时，才自动复用整份 staged bundle；其他 prepare 步骤运行各自的内置完整性检查。任何标记缺失、产物校验失败、源码/依赖/目标环境变化或工作区不干净都走完整准备。焚诀 mac 只构建 `zip`（4.2.8-a.1 实测未发布的 dmg 额外占约 3 分钟），不再生成 dmg；official/preview 仍保持 dmg + zip。
- 验包：`packages/desktop/dist-fenjue/Fen Jue-<ver>-mac-arm64.zip` 存在且大小合理；zip 内 `Fen Jue.app/Contents/Resources/app.asar` 的 `package.json` version == `<ver>`；asar 内能搜到 `current/macos-arm64/latest-mac.yml` 注入（在 `out/main/chunk-*.js`）；`packages/desktop/out/metadata/build-meta.json` 的 `appVersion == <ver>`、`buildCommitId` 前缀等于 HEAD 短提交、`buildTime` 晚于修复提交时间。

### windows

在 ROG-9 `E:\GitHub\ZCode` 主检出构建：

1. **依赖安装（仅当本版变更了 npm 依赖时）**：`pnpm bundle:desktop` 不会自动装依赖。若 `package.json` / `pnpm-lock.yaml` 相对构建机已装依赖有新增或变更，先写并运行 `E:\GitHub\ZCode\build\fj-install-aNN.cmd`（与构建脚本同一 `PATH` 与 `node ...\pnpm.cjs` 写法）：
   - `set "PATH=E:\GitHub\ZCode\build\release-pnpm-4040;C:\Users\zhang\AppData\Local\mise\installs\node\24.14.0;E:\GitHub\ZCode\packages\desktop\dist-fenjue\release-tools\bin;%PATH%"`
   - `cd /d E:\GitHub\ZCode`
   - `node C:\Users\zhang\AppData\Local\node\corepack\v1\pnpm\10.33.2\bin\pnpm.cjs install --frozen-lockfile > build\install-aNN.log 2>&1`
   - 日志末尾出现 `Done in ... using pnpm` 即成功；失败停在构建前并报告日志尾部。
2. 工作流主脚本为本轮生成唯一的 PowerShell build runner、WMI launcher、状态轮询与验包脚本，均放在仓库 `build/` 临时目录。runner 设定本节列出的环境变量后，直接调用固定 Node 与 pnpm.cjs 路径；日志写入 `build/fenjue-releases/<ver>/windows-build-<attempt>.log`，不复用或覆盖旧日志。

```powershell
$ErrorActionPreference = 'Stop'
Set-Location 'E:\GitHub\ZCode'
$env:PATH = 'E:\GitHub\ZCode\build\release-pnpm-4040;C:\Users\zhang\AppData\Local\mise\installs\node\24.14.0;E:\GitHub\ZCode\packages\desktop\dist-fenjue\release-tools\bin;' + $env:PATH
$env:ZCODE_ENV = 'production'
$env:ZCODE_FENJUE_IDENTITY = '1'
$env:ZCODE_WINDOWS_VS_GENERATOR = 'Visual Studio 18 2026'
$env:ZCODE_DESKTOP_DIST_DIR = 'E:/GitHub/ZCode/build/fenjue-releases/<ver>/windows-build'
$env:ZCODE_FENJUE_UPDATE_MANIFEST_URL = 'http://47.93.185.158/<channel-root>/windows-x64/latest.yml'
$env:CDN_DOMAIN = 'http://47.93.185.158'
$env:PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN = 'false'
$env:ELECTRON_RUN_AS_NODE = ''
$env:ELECTRON_RENDERER_URL = ''
$env:ZCODE_CODEX_BIN = ''
$env:ZCODE_CODEX_BUNDLE_ROOT = ''
$env:FENJUE_CODEX_BIN = ''
$logPath = 'E:\GitHub\ZCode\build\fenjue-releases\<ver>\windows-build-<attempt>.log'
# 修复原因（2026-12-30）：Windows PowerShell 5.1 在 Stop 下会把原生进程写入 stderr 的 Node 警告（DEP0190）当成 NativeCommandError 终止脚本；调用原生构建期间改 Continue，以 LASTEXITCODE 判定。
$ErrorActionPreference = 'Continue'
& 'C:\Users\zhang\AppData\Local\mise\installs\node\24.14.0\node.exe' 'C:\Users\zhang\AppData\Local\node\corepack\v1\pnpm\10.33.2\bin\pnpm.cjs' bundle:desktop -- win x64 *>> $logPath
$buildExit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
Add-Content -LiteralPath $logPath -Value ('===fenjue-build-exit=' + $buildExit + '===')
exit $buildExit
```

- 修复原因（2026-12-30，a.7 首发命中）：Windows PowerShell 5.1 在 `$ErrorActionPreference = 'Stop'` 下用 `*>>` 重定向原生进程的 stderr 时，会把 Node 的 `DEP0190 DeprecationWarning` 当成 `NativeCommandError` 终止 runner，日志提前写入 `===fenjue-build-exit=1===`，而 node 子进程实际继续运行并产出完整产物，导致工作流误判 Windows 构建失败。runner 在调用固定 Node + pnpm.cjs 前改 `$ErrorActionPreference = 'Continue'`，以 `$LASTEXITCODE` 判定后恢复 `Stop`；stderr 仅进入日志，不再当作构建失败。

3. 上传到 `E:\GitHub\ZCode\build\`（**不是**用户目录）并回读确认字节一致。构建工作流不得在 SSH 会话里用 `Start-Process`、`start /b` 或 `ssh ... 'cmd /c <build.cmd>'` 脱离等待：ROG-9 的 OpenSSH 会话结束会清理该会话创建的进程树。实测 WMI 启动 `cmd.exe` 返回 2，直接启动 PowerShell runner 返回 0；因此工作流使用 `Invoke-CimMethod -ClassName Win32_Process -MethodName Create` 启动 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <runner.ps1>` 并记录返回 PID。WMI 返回成功只代表已启动，不代表构建成功。
4. 工作流以短 SSH 调用轮询唯一日志文件及 PID，每 10–15 秒查询一次，直到日志出现唯一终止行 `===fenjue-build-exit=<code>===`。runner 须先保存 Node 进程的 `$LASTEXITCODE` 再追加该行。退出码非 0、进程已退出却没有终止行、轮询超时都判失败，并保留最后日志片段供定位；禁止只凭产物出现、日志暂时不增长或 WMI 返回 PID 判成功。日志使用本轮唯一文件名，不覆盖或清空旧日志。
5. **判完成还要核对构建日志与产物**：日志包含 `bundle:electron-builder end`、`bundle:audit-bundle-size end`、`Artifact ... Size ...`；产物齐全。**不要依赖 `.exit` 文件**：`echo bundle exit: %BUILD_RESULT%> build\...exit` 在 cmd 里会被当句柄重定向，文件为空（a.27/a.28 均如此）。构建中出现一次 `win-unpacked` 目录重命名 `EPERM` 重试后成功属正常。
6. 产物 `E:\GitHub\ZCode\build\fenjue-releases\<ver>\windows-build\`：`Fen Jue-<ver>-win-x64.exe`、`.blockmap`、`latest.yml`、`win-unpacked/`。
7. 验包：`win-unpacked\Fen Jue.exe` 的 `FileVersion == <ver>`、ProductName `Fen Jue`；`latest.yml` 首行 `version: <ver>`；`win-unpacked\resources\app.asar` 中 `windows-x64/latest.yml` 出现 1 次。

### linux

在 WSL `/home/zhang/project/github/ZCode` 主检出。发布只构建 AppImage，直接指定 electron-builder target，不再先尝试 deb/rpm/pacman：

```bash
export PATH="$HOME/.local/share/mise/installs/node/24.14.0/bin:$HOME/.local/share/mise/installs/pnpm/10.33.2:$PATH"
cd /home/zhang/project/github/ZCode
# 若 git config core.autocrlf 为 true，先修复 Codex license 行尾：
#   git checkout -- scripts/licenses/codex-LICENSE
# 依赖只在阶段 1 的 lock hash 判据不匹配时安装。
mkdir -p build/fenjue-releases/<ver>
export ZCODE_ENV=production ZCODE_FENJUE_IDENTITY=1 \
  ZCODE_DESKTOP_DIST_DIR="$PWD/build/fenjue-releases/<ver>/linux-build" \
  ZCODE_FENJUE_UPDATE_MANIFEST_URL=http://47.93.185.158/<channel-root>/linux-x64/latest-linux.yml \
  CDN_DOMAIN=http://47.93.185.158
pnpm bundle:desktop -- linux x64 --linux-target AppImage \
  > build/fenjue-releases/<ver>/linux-build.log 2>&1
```

- 验包：`build/fenjue-releases/<ver>/linux-build/` 下 `Fen Jue-<ver>-linux-x86_64.AppImage` 存在；`latest-linux.yml` 首行 `version: <ver>` 且**只含 AppImage 一个条目**。不应要求外置 `.AppImage.blockmap`：electron-builder 的 AppImage blockmap 内嵌在 AppImage 文件中。
- 从 AppImage 本体验证最终交付内容：在 `linux-build/` 下运行 `./Fen Jue-<ver>-linux-x86_64.AppImage --appimage-extract resources/app.asar`（只提取目标文件；若当前 AppImage 提取器不支持选择路径，可用 `--appimage-extract` 提取全部）。将 `squashfs-root/resources/app.asar` 与 `linux-unpacked/resources/app.asar` 做字节比较，并从该 ASAR 检查 `package.json.version == <ver>`、当前通道更新清单 URL 恰好出现 1 次、另一通道 URL 为 0 次。**禁止手工按偏移提取 SquashFS，禁止用 `dd` 逐字节复制（`bs=1`）。** AppImage 提取器会按块读取镜像；按字节复制 400MB 镜像会产生不必要的构建等待。

### android

**构建机是 ROG-9 Ubuntu WSL 主仓库** `/home/zhang/project/github/ZCode`，与 Linux 共用 checkout，工具链与 Mac / ROG-9 Windows 一致、均由 mise 管理。阶段 1 已确认 mise 环境下 Flutter/Android SDK/JDK、`android/local.properties` 和发行 keystore 可用，且依赖已锁定安装；不要在 Mac 构建 Android。

1. WSL 仓库根确认 Git 根、HEAD 仍是 pinned SHA，工作区 clean。Web 缓存输出显式放 WSL `build/`，避免 Mac 路径：

```bash
cd /home/zhang/project/github/ZCode
name=<name>; code=<code>; dir="$name-$code"
mkdir -p "build/fenjue-releases/$dir/android-arm64"
FENJUE_MOBILE_WEB_OUTPUT="$PWD/build/fenjue-releases/$dir/android-web-cache" \
  node apps/fenjue-mobile/tool/bundle_web.mjs
```

`scripts` 不应输出生成依赖清单的秘密；`bundle_web.mjs` 在 generated asset block 已相同的情况下不写 `pubspec.yaml`。若目录清单发生变化而导致 tracked 文件 diff，停止构建并报告，需要把生成结果纳入新的源码提交后重新对齐。

2. 在 WSL 用 ROG-9 Windows 用户已存在的发行 keystore 构建正式签名 APK。路径从 `/mnt/c/Users/zhang/.fenjue-release/secrets/` 读取，**不复制密钥，不打印口令，不开 shell trace**：

```bash
cd /home/zhang/project/github/ZCode/apps/fenjue-mobile
export FENJUE_ANDROID_KEYSTORE=/mnt/c/Users/zhang/.fenjue-release/secrets/fenjue-android-release.p12
export FENJUE_ANDROID_KEY_ALIAS=fenjue-release
export FENJUE_ANDROID_STORE_PASSWORD="$(< /mnt/c/Users/zhang/.fenjue-release/secrets/.fenjue-android-release-password)"
export FENJUE_ANDROID_KEY_PASSWORD="$FENJUE_ANDROID_STORE_PASSWORD"
# 仅当 .dart_tool/package_config.json 缺失或 pubspec.lock 比它新时才运行 flutter pub get --enforce-lockfile（见阶段 1 第 5 条）
flutter build apk --release --target-platform android-arm64
```

3. 用 `android/local.properties` 指向的 WSL SDK 里的 `aapt` 与 `apksigner` 验包：
   - packageName=`dev.fenjue.fenjue_mobile`，versionName=`<name>`，versionCode=`<code>`。
   - 发行证书 SHA-256=`a0d8c3b03ca5d2cab192e07ab35f9efeeada34c4f5e92ce8bde580542e7211dc`。
   - 记录 APK SHA-256 和字节数；构建后再确认 WSL `HEAD` 仍为 pinned SHA、工作区 clean。

4. **在 WSL 留存签名 APK 产物**（不复制源码，不回传 Mac）：

```bash
cd /home/zhang/project/github/ZCode
name=<name>; code=<code>; dir="$name-$code"
base="build/fenjue-releases/$dir/android-arm64"
mkdir -p "$base"
cp apps/fenjue-mobile/build/app/outputs/flutter-apk/app-release.apk \
  "$base/fenjue-mobile-$dir.apk"
```

工作流里这一步由主脚本在 Android 构建子代理留存 APK 后确定性执行（子代理只做到留存 APK 为止，不碰更新签名私钥）。手工流程：WSL 复核本地 APK 的 sha256/size 后，用既有更新私钥生成 candidate（私钥内容不读、不复制、不打印）：

```bash
cd /home/zhang/project/github/ZCode
name=<name>; code=<code>; dir="$name-$code"
base="build/fenjue-releases/$dir/android-arm64"
FENJUE_UPDATE_SIGNING_KEY="/mnt/c/Users/zhang/.fenjue-release/secrets/fenjue-update-ed25519.md" \
node apps/fenjue-mobile/tool/mobile_update_release.mjs \
  "$base/fenjue-mobile-$dir.apk" \
  "http://47.93.185.158/$dir/android-arm64/" "$base/candidate"
```

candidate 应含 `fenjue-mobile-<name>-<code>.apk`、`.apk.sha256`、`latest.json`、`latest.json.sig`、`signatures/<latest.json sha256>.sig`；清单 `version/versionCode/size/sha256/url` 均须与 WSL 验过的 APK 一致。publisher 的 Android stage/upload/seal 在 WSL 以 `rog9-upload` 执行，promote 继续在 Mac 使用 operator 证书。

## 阶段 3：上传队列并封存（单通道，先到先传）

**同一时刻只有一个平台在 stage/upload/seal**——当前上传经 WireGuard 进入行渊发布器，使用同一队列。但不必等四端全部构建完：某端构建并验包成功即入队，第一端入队就开始上传，仍在构建的端完成后排在后面。

- 入队顺序 = 构建完成先后；同时入队时按 `macos → windows → linux → android` 定序。
- 上一端 `seal` 返回 0（且 state 已汇聚到 Mac）后才能开始下一端。上传前 `expected` 现取对应通道当前入口清单的 sha256：`curl -s <入口 URL> | openssl dgst -sha256`（仅记入 state/EXPECTED 与日志）。
- 构建失败的平台不入队，不影响其余平台上传。
- 某端上传失败：停止队列，不 promote 任何平台；已封存的端保留，重跑时经 sealed-state 探针直接复用、不重传。
- 上传阶段按端发 `task()` 任务行（见「按端任务行」）：阶段开头全部 `queued`，出队 `running`，采样更新队列位置/进度，封存或复用落 `done`、失败落 `failed`，未进入上传的端落 `skipped`。

### 执行端 supervisor 与 Windows runner 合同

一个平台入队后，工作流启动 `scripts/fenjue-release-supervisor.mjs`。Mac 在子进程组内运行既有 Unix wrapper；Windows 通过 `scripts/fenjue-release-windows-runner.ps1` 在 Job Object 内运行既有 `release-win.ps1`。Android 和 Source Server 各用一次受管 shell 串行执行 `mkdir`、`stage`、`upload`、`seal`，首个失败码终止后续步骤。WSL Linux AppImage 的 SSH 恢复使用下述独立合同。

```text
DWF world.run（70 分钟） → Node launcher ─┬─ 本机控制管道 ─┐
                                        └─ SSH stdin ───────┤
                                                           ↓
执行端 supervisor（60 分钟、取消状态） → 进程组 / Windows Job → wrapper / publisher CLI
                  └─ 显式配置时 prepare / renew / stop → Host（15 秒租约、descriptor、CONNECT）
```

- `world.run` 不提供可保持打开的 stdin。`scripts/fenjue-release-launcher.mjs` 持有本机 supervisor 或 `ssh -T` 的独立输入管道，执行端用 `--watch-stdin` 监视该管道。取消 launcher 或断开 SSH 会关闭管道，由执行端 supervisor 清理。远程 supervisor 留在 SSH 会话内。本机 POSIX supervisor 使用独立进程组，以便在 DWF 强杀 launcher 后完成清理。Windows runner 另用父进程持有的本地管道侦测 supervisor 退出。真正的发布命令不消费控制管道。ROG-9 的 SSH 默认 shell 会把非零退出码归一为 1，launcher 用一次性标记回收 supervisor 已清理完成后的实际退出码。传输中断或缺少确认时按失败处理。
- 调用形式为 `node scripts/fenjue-release-supervisor.mjs [--watch-stdin] [--publisher-head SHA --publisher-go PATH [--publisher-wrapper PATH]] [--bridge-helper PATH --run-id ID --peer-device-id ID] -- COMMAND [ARG ...]`。从执行端仓库根启动。supervisor 取启动时刻加 60 分钟与继承的 RFC3339 `FENJUE_RELEASE_DEADLINE_AT` 中较早者，把同一绝对时间传给 wrapper、全部 CLI 和 helper。DWF 每个受管平台调用至少预留 70 分钟，含清理余量。应用构建、进度查询和 promote 的预算独立。
- DWF 传入本轮 pinned SHA。在执行端核对 HEAD，使用现有 Go 工具链将同一检出的 publisher 编译到本次调用的独立临时目录，再复核 HEAD。supervisor 只通过 `FENJUE_RELEASE_PUBLISHER_BIN` 给受管 wrapper 注入绝对路径，避免旧装机 CLI 忽略 deadline。Unix、Windows wrapper 仅在该变量显式设置时使用注入路径，原手工入口仍可使用装机 CLI。无法构建或校验新版 CLI 时本轮直接失败。
- 现有生产 wrapper、publisher 路由及证书身份沿用直连。保存工作流本轮只接入直连监督，没有 P2P 参数，也不会自动提供 descriptor。supervisor 清除继承的 descriptor。兼容受管端点的手工或隔离调用可以在执行端直接运行 supervisor，显式给出 `--bridge-helper PATH --run-id ID --peer-device-id ID` 和执行端 `FENJUE_RELEASE_UPLOAD_CONTROL_DIR` 后才会启动 helper。先 `prepare`，成功后每 5 秒 `renew`，结束时有界 `stop`。prepare 的 stdout 只返回绝对 descriptor 路径，supervisor 用 `FENJUE_RELEASE_UPLOAD_DESCRIPTOR_PATH` 交给 wrapper，发布 CLI 仅在 `upload` 时使用。独立 Linux/WSL Host 可在执行端提供 POSIX 私有 descriptor。WSL 使用 Windows Host 时还须验证 Windows 私有 ACL、映射路径和 mirrored loopback 来源地址。当前 DrvFs 挂载无 `metadata`，隔离 fixture 只有当前 Windows 用户一条 ACL，映射文件却显示 `0777`。Unix CLI 会拒绝读取，因此该路径继续直连。bridge 部分配置、prepare 或 renew 失败终止整轮。
- deadline、SSH EOF 或读取错误、信号和续租失败触发进程树清理。macOS/WSL 发 TERM、升级 KILL 并复核组内存活成员；Windows 在 Job 准入完成前拦住真正 wrapper，取消时终止 Job 并确认活动进程数归零，最后关闭句柄。正常退出也清理残余后代。保留 wrapper 的退出码；deadline 为 `124`，EOF/HUP 为 `129`，INT 为 `130`，TERM 为 `143`，supervisor/bridge 或清理失败为 `1`。`stop` 失败时由 Host 租约过期兜底。硬杀时 Host 不依赖 `stop` 撤销 CONNECT，受管 CLI 感知租约失效即退出。
- 用隔离 fixture 验证各平台单次调用、阶段共用 deadline、非零码短路、桥接开关、真实 SSH stdin 保持与 EOF、Windows Job 和 POSIX 进程组清理。fixture 仅运行假 wrapper 和假 helper，无需发布凭据或制品。

```bash
node scripts/fenjue-release-supervisor.mjs -- node -p 'process.env.FENJUE_RELEASE_DEADLINE_AT'
sleep 1 | node scripts/fenjue-release-supervisor.mjs --watch-stdin -- node -e 'setInterval(() => {}, 1000)'
# 第二条命令应在 stdin 关闭后退出 129。
```

### WSL Linux AppImage 的 SSH 恢复

仅保存工作流的 `linux-x64` 使用此路径。按版本在 WSL 的 `build/fenjue-releases/<ver>/linux-x64/` 下保留私有执行记录，stable 和 preview 共用同一个准入目录。WSL supervisor 在执行任一发布副作用前原子占用首次执行或唯一一次恢复的槽位。记录包含执行 ID、pinned SHA、通道、原始绝对 deadline 和 WSL boot ID。只读查询只读取对应版本和执行 ID 的记录。记录及日志均不得保存私钥、证书私钥或桥接 capability。

```text
DWF → launcher → WSL supervisor 准入 → AppImage 门禁 → stage → upload → seal
          └── SSH 结果不明 → 查原执行 → 清理确认或 WSL boot ID 已改变
                                          ├── stage 已确认、seal 未开始 → 同 deadline 内原子准入一次恢复
                                          └── seal 已开始 → 只读复核 marker 与对象 → 汇聚已封存 state
```

- supervisor 只有在命令、Go CLI、helper 和独立 P2P Host 所属进程组全部退出、上传 hook 关闭且本次临时资源清理结束后才能写清理确认。原执行的 SSH 退出码、PID 消失、时间经过、租约过期以及查询失败均不能充当确认。读到不同的内核 boot ID 可判定原进程和连接已失效。记录缺失、损坏或无法排除旧执行写入时停止。用户取消、外层超时和确定的上传错误均不触发自动恢复。
- 首次执行沿用已有 AppImage 签名、清单改写和门禁。只在 stage 返回并核对候选 ID 后才记录可续传点，绑定原始 publisher JSON 与 `.sig` 的字节摘要。恢复前再次核对 WSL 目标 SHA、通道、原始 JSON 与签名、候选完整文件集合及大小/SHA-256，再用 pinned Go CLI 的只读 `progress` 由服务端认证同一份签名和候选。严格 P2P Host 和新租约须就绪，Go `upload` 自行查询持久 offset；恢复不重新生成清单、签名或发送 stage。首次 stage 结果不可证时保留现场并停止。
- 发出 seal 前先记入 `sealing`。响应丢失或 seal 失败时禁止重发 seal、upload 或 stage。以现有版本目录的 `.sealed.json` 核对候选 ID、Go canonical inventory 摘要 `filesDigest`、版本、平台与通道，并沿用现有签名 state 和逐文件 Range/size 探针。仅当两项均通过时进入 state 汇聚与复用；marker 缺失、无法读取或对象不符时停止队列并保留现场。只读复核也用于后续重跑的 Linux sealed-state 复用。
- 隔离回归覆盖 SSH 断开、旧进程未清理、重复准入、原 deadline 和一次恢复上限、签名清单/文件被改动、候选不可用、seal 结果不明保留现场与已封存复用。工作流只传入目标并消费结果，执行记录、续传和互斥由发布脚本与 supervisor 管理。

### 实时上传进度与等待估算

- 工作流在运行面板声明「上传进度」表格，逐平台更新当前阶段、队列位置、已落盘字节/总字节、百分比、实际传输速度、当前平台 ETA 与总耗时。`log` 同步报告开始上传、进入封存、失败或完成等阶段变化。
- 进度只统计发布器服务端 `/status?file=N` 返回的已持久化 offset；总字节来自已签发布清单。断点续传时，已在服务端的字节计入已完成量；未收到成功响应的分片不会提前计入。
- 工作流每 10 秒采样一次 offset。速度用最近 3 个有效样本的已确认字节增量计算；至少有两个不同时间且字节增加的样本后才显示 ETA。样本不足、offset 不变或请求失败时显示「计算中/进度查询暂不可用」，不得用阶段耗时伪装字节百分比。
- publisher 的 `progress` 子命令只读已签 manifest 并经 mTLS 查询现有状态接口；它不写候选、不改变上传/封存流程。进度查询不可用时上传仍按原 exit code、seal state 与 Range 门禁继续；进度缺失不代表上传失败。
- 工作流通过 `world.run` 启动并轮询发布器，所以命令 stdout 本身仍在退出后一次返回；实时表格由独立的只读 offset 轮询更新。Mac 仓库的 ignored `build/` 下按本次 run id 构建临时 progress CLI，不覆盖已安装发布器；Windows 仍走既有 `release-win.ps1`，轮询时将其签名 state 快照汇总到 Mac 查询。

### macos

```bash
node scripts/fenjue-release-supervisor.mjs -- /opt/homebrew/bin/bash \
  build/release/fenjue-release-nix.sh <ver> macos-arm64 mac-upload <channel> <expectedSha> packages/desktop/dist-fenjue
```

该脚本完成签名 → 清单绝对化 + `fenjueSigUrl` → 本地门禁 → stage/upload/seal，归档到 `build/fenjue-releases/<ver>/macos-arm64/{release,dist,state}`。判成功：输出 `[gate] ok`、`[release] sealed macos-arm64 <ver>`、退出码 0。

### windows

在 ROG-9 仓库根本机运行（使用 **pwsh 7**）。从主控远程运行时使用前述 SSH launcher，并向 supervisor 传 `--watch-stdin`。

```powershell
node scripts/fenjue-release-supervisor.mjs -- pwsh -NoProfile -ExecutionPolicy Bypass `
  -File C:/Users/zhang/.fenjue-release/release-win.ps1 -Version <ver> -Channel <channel>
```

- 脚本在 ROG-9 本机自签（更新私钥 `%USERPROFILE%\.fenjue-release\secrets\fenjue-update-ed25519.md`）、写清单、本地门禁、stage/upload/seal；输出 `stage exit=0`、`upload exit=0 seconds=…`、`seal exit=0`，`[gate] ok`。上传约 10–15 分钟（上行窄）。
- seal 成功后 state 必须汇聚到 Mac 供 promote：主设备是 Windows 时把本地 state 推回 Mac；主设备是 Mac 时按以下命令拉回：

```bash
mkdir -p build/fenjue-releases/<ver>/windows-x64/state
scp 'rog9:C:/Users/zhang/.fenjue-release/state/windows-x64-<ver>.json' build/fenjue-releases/<ver>/windows-x64/state/
scp 'rog9:C:/Users/zhang/.fenjue-release/state/windows-x64-<ver>.sig'  build/fenjue-releases/<ver>/windows-x64/state/
```

### linux

保存工作流从主设备调用 WSL 受管入口，AppImage 签名仍使用 WSL 只读访问的 Windows 更新私钥路径。

```bash
node scripts/fenjue-release-launcher.mjs --wsl-linux <ssh-host> <wsl-repo> <wsl-node> \
  <pinned-sha> <ver> <channel> <expected-sha> <update-key-path> <publisher-cert-dir> \
  <publisher-endpoint> <public-release-root>
```

在 WSL 主仓库根使用 `node scripts/fenjue-release-linux.mjs status <ver> <run-id> <1|2>` 查询原执行或恢复的阶段与清理确认。launcher 退出 `76` 要求只读核验 seal，工作流拉回 state 后执行 `node scripts/fenjue-release-linux.mjs verify-seal <ver> <channel> <public-version-platform-url>`。确认后才将 state 汇聚到 Mac。主设备是 Windows 时先从 WSL 拉回主设备再推 Mac。主设备是 Mac 时按以下命令拉回供核验。

```bash
mkdir -p build/fenjue-releases/<ver>/linux-x64/state
scp 'rog9-wsl:/home/zhang/project/github/ZCode/build/fenjue-releases/<ver>/linux-x64/state/linux-x64-<ver>.json' build/fenjue-releases/<ver>/linux-x64/state/
scp 'rog9-wsl:/home/zhang/project/github/ZCode/build/fenjue-releases/<ver>/linux-x64/state/linux-x64-<ver>.sig'  build/fenjue-releases/<ver>/linux-x64/state/
```

### source-server

仅当本地四个归档均通过 `manifest.productId=fenjue`、`bin/fenjue` 存在且 `bin/zcode` 不存在的身份校验后，才可在 Mac 用发布器 CLI（线上授权的 `rog9-upload` 身份；`~/.fenjue-release/bin/fenjue-release`）上传本地 release 目录。`source-server` 没有 current 入口，只执行 stage/upload/seal，禁止 promote；已 seal 版本标准发布器拒绝重发，不得删除封存标记来绕过。

```bash
node scripts/fenjue-release-supervisor.mjs --require-p2p --publisher-head <40 位 pinned SHA> --publisher-go go -- bash -e -c '
  ver=$1 channel=$2
  CLI="${FENJUE_RELEASE_PUBLISHER_BIN:-$HOME/.fenjue-release/bin/fenjue-release}"; ca="$HOME/.fenjue-release-ca"
  release="build/fenjue-releases/$ver/source-server/release"
  state="build/fenjue-releases/$ver/source-server/state"
  mkdir -p "$state"
  p=(-endpoint https://10.9.0.6:8443 -ca "$ca/ca.pem" -cert "$ca/rog9-upload.pem" -key "$ca/rog9-upload.key" -release-key "$ca/manifest-private.pem" -state "$state")
  "$CLI" "${p[@]}" stage -channel "$channel" source-server "$ver" "$release"
  "${FENJUE_RELEASE_UPLOAD_NODE:?missing upload supervisor}" "${FENJUE_RELEASE_UPLOAD_SCRIPT:?missing upload hook}" "${p[@]}" upload source-server "$ver" "$release"
  exec "$CLI" "${p[@]}" seal source-server "$ver"
' fenjue-release <ver> <channel>
```

判成功：stage/upload/seal 均退出 0，state 内有 `source-server-<ver>.json|.sig`；再读取公网 `/<ver>/source-server/source-server-release.json` 并比对描述符字节，四个归档的 Range/总大小须与描述符一致。它们封存于 NAS 桶的 `/<ver>/source-server/`，不写入口清单。

### android

在 WSL 主仓库根用发布器 CLI（`rog9-upload` 身份；`/home/zhang/.fenjue-release/fenjue-release`），对 WSL 的 candidate 目录 `<name>-<code>` 操作：

```bash
cd /home/zhang/project/github/ZCode
node scripts/fenjue-release-supervisor.mjs --require-p2p --publisher-head <40 位 pinned SHA> --publisher-go go -- bash -e -c '
  dir=$1 channel=$2
  CLI="${FENJUE_RELEASE_PUBLISHER_BIN:-$HOME/.fenjue-release/fenjue-release}"; ca="$HOME/.fenjue-release"
  cand=build/fenjue-releases/$dir/android-arm64/candidate
  state=build/fenjue-releases/$dir/android-arm64/state
  mkdir -p "$state"
  p=(-endpoint https://10.9.0.6:8443 -ca "$ca/ca.pem" -cert "$ca/rog9-upload.pem" -key "$ca/rog9-upload.key" -release-key "$ca/manifest-private.pem" -state "$state")
  "$CLI" "${p[@]}" stage -channel "$channel" android-arm64 "$dir" "$cand"
  "${FENJUE_RELEASE_UPLOAD_NODE:?missing upload supervisor}" "${FENJUE_RELEASE_UPLOAD_SCRIPT:?missing upload hook}" "${p[@]}" upload android-arm64 "$dir" "$cand"
  exec "$CLI" "${p[@]}" seal android-arm64 "$dir"
' fenjue-release <name-code> <channel>
```

判成功：stage/upload/seal 均退出 0，`state/android-arm64-<dir>.json|.sig` 生成，再由 WSL 回传 Mac 供 promote。

## 阶段 4：切换线上入口（operator promote，Mac 发布锚点）

只对**已封存成功且有 current 入口**的应用平台执行；本轮构建失败、未上传的平台不 promote。`source-server` 没有 current 入口，只封存版本化制品，永不 promote。不同应用平台入口互相独立，可并行 promote。**promote 固定在 Mac 使用 operator 证书**：主设备是 Mac 时本机执行，否则通过 `ssh mac` 执行；operator 证书不得复制到 Windows/WSL。每端执行前**现取**当前入口清单 sha256（桌面入口 `latest*.yml` 文件字节；Android `latest.json` 字节）作为 `-expected` 做 CAS，不得沿用旧值。使用 operator 证书：

```bash
BIN="$PWD/build/fenjue-publisher-bin.NLxO2a/darwin-arm64/fenjue-release"
CA="$HOME/.fenjue-release-ca"
p=(-endpoint https://10.9.0.6:8443 -ca "$CA/ca.pem" -cert "$CA/operator.pem" -key "$CA/operator.key" -release-key "$CA/manifest-private.pem")
"$BIN" "${p[@]}" -state <state 目录> promote -expected <现取 sha256> <platform> <version>
```

- 桌面 `<platform>`：`macos-arm64` / `windows-x64` / `linux-x64`，`<version>` = `<ver>`；state 目录 `build/fenjue-releases/<ver>/<platform>/state`。
- Android：`<platform>` = `android-arm64`，`<version>` = `<name>-<code>`；state 目录 `build/fenjue-releases/<name>-<code>/android-arm64/state`。
- promote 成功输出新入口文件 sha256；失败（如 409 CAS 冲突、401、连接失败）按平台记录并汇总，不改用旧 expected 重试。其他平台不依赖该入口，可继续 promote；失败平台跳过远端复核。
- **promote 只读 Mac 本地 state 文件**（`<state>/<platform>-<version>.json|.sig`），CLI 没有从服务器取候选的回退；Windows/Linux 的 state 必须先汇聚到 Mac。

## 阶段 5：远端复核

- 三端桌面：`node packages/desktop/scripts/verify-fenjue-release.mjs --remote <入口URL> --platform <darwin|win32|linux>`，要求退出码 0 且输出 `[gate] ok`。
- Android：下载 `current-preview`（或 `current`）的 `android-arm64/latest.json`；按 App 取法验证：`signatures/<sha256(latest.json)>.sig`（88 字节 base64 Ed25519）用内置公钥 `JtjtRkvFoW3rFQkvTy1f/0mmnQteEkUN3M3DfUc4hLg=` 验签 `latest.json` 原始字节；`sha256`/`size` 与 APK 一致；`version`/`versionCode` 为目标值。**不要用入口目录的 `latest.json.sig`（127 字节边车，不是 App 校验的签名）**。
- Range 抽查：对每个更新包、blockmap（桌面有）、以及 `.sig` 发起 `Range: bytes=0-0`，要求 `206` 且 `Content-Range` 总大小与清单一致。
- Source Server：读取 `/<ver>/source-server/source-server-release.json`，核对版本与四个 target；按每条记录的 `urls` 顺序对实际下载 URL 发起 Range 请求，要求 `206` 且总大小与描述符的 `sizeBytes` 一致。上传前在 Mac 已逐个核对本地归档 SHA-256/size 与描述符，并从归档检查 `manifest.productId=fenjue`、含 `bin/fenjue` 且不含 `bin/zcode`。
- 任一复核失败：报告为上线失败，不删除历史版本目录。

## 常见坑汇总

- Windows 批处理 `.exit` 文件是空的：只看日志末尾与产物。批处理放在 `E:\GitHub\ZCode\build\` 而不是 `C:\Users\zhang\`；实际命名 `fj-build-aNN.cmd`（如 `fj-build-a28.cmd`），install 脚本 `fj-install-aNN.cmd`。
- **新增依赖不自动安装**：`pnpm bundle:desktop` 不跑 install；改过 `package.json` / `pnpm-lock.yaml` 时必须先在 ROG-9 / WSL 执行 `pnpm install --frozen-lockfile`。
- WSL 缺更新签名私钥：Linux 发布显式传 `/mnt/c/Users/zhang/.fenjue-release/secrets/fenjue-update-ed25519.md`。
- ROG-9 / WSL SSH 慢、sftp 偶发挂起：小文件 scp 2–4 分钟；挂起就停掉换直接 scp；不要并发 `&`（pwsh）。回传 state 的 scp 也可能超过 2–4 分钟，放后台等完成通知，不要立即当失败重试。
- `promote` 依赖本地 state；CLI 读不到服务器候选。
- Android 验签取 `signatures/<清单sha256>.sig`，不是 `latest.json.sig`。
- WSL `linux-build/` 与 `latest-linux.yml` 只应发布 AppImage；若输出其他包格式，Linux 验包不通过。mac 清单只应含 zip；旧版清单里未上传、无 `.sig` 的 dmg 条目会被 gate 跳过（正常）。
- 构建机 `git pull --ff-only` 前先确认远端干净；有本地提交/ahead 不要 reset、stash 或新建副本，直接报 blocker。
- 子代理 `ask<T>` 的结果必须是 plain interface；不要用 `escalate` 代替结构化返回；工作流脚本不要用 `Date.now()` / `import` / `declare` / Node API；`world.run` 的 cmd 必须是字面量。**`Date.now()` 被运行器禁用**（直接报 `Date.now() is disabled in workflows`，2026-12-26 实测）；工作流改用 `world.run("node", ["-p", "Math.floor(Date.now()/1000)"])` 记录阶段起止（跨 Mac/Windows），并通过 report 输出耗时。
- 上传阶段若前一个平台尚未结束，不要启动下一个；本工作流用顺序 `await` 保证。
- **`PUT /upload: 400 invalid body` 多半是发布器读超时，不是分片内容坏了**（2026-12-26 实测）：`cmd/publisher/main.go` 的 `http.Server{ReadTimeout: time.Minute}` 覆盖读整个请求体；一片 4 MiB 在慢链路上需要超过 60 秒就会被掐断，`handler.go` 的 `io.ReadAll` 报错后统一回 `400 invalid body`。判据：中枢殿 nginx access.log 相邻两片请求间隔 ≥60 秒。上传支持续传（`GET /status?file=N` 返回服务端已持久化 offset），买不到足够带宽时重跑同一端脚本即可从断点续传；重跑前确认 `fenjue-release-nix.sh` 的 `shasum -a 512 -- *` 已排除 `SHA512SUMS` 自身（否则重跑会在本地门禁后的 sha512 自检失败）。
- **工作流 amend 重跑不会重试失败的 `world.run`**：amend-resume 会按内容哈希重放前驱记录的 world-run 结果（包括失败/非零退出），脚本哈希不变就直接复用旧结果（`dynamic-workflow/src/engine/engine-world.ts`）。上传失败后要重试，按手册手工续传或新建 run，别指望 amend 同一脚本重跑。
