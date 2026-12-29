# 焚诀 Linux ARM64 在 Android 运行验证方案

- 日期：2026-12-29
- 状态：方案待实施；未构建 Linux ARM64 AppImage，未在 Android 设备运行
- 目标：验证能否在 ARM64 Android 手机上，通过 Linux 用户态与 Android 图形显示层运行焚诀 Linux 桌面端；本方案先验证本地运行，不接入正式发布与 OTA
- 关联：[桌面构建与打包说明](../桌面应用/构建与打包说明.md)、[焚诀 Linux 发布工作流](../../docs/desktop/fenjue-release-workflow.md)、[焚诀产品身份与发布规范](../../docs/desktop/fen-jue-product-identity.md)

## 1. 结论与推荐路线

焚诀现有 Linux 发布目标是 x86_64 AppImage。桌面打包入口和 native dependency policy 已有 Linux ARM64 目标及多项原生依赖变体，但焚诀发布命令、平台清单和发布授权仍固定 `linux-x64`。因此本方案把“是否能生成 Linux ARM64 包”与“该包是否能在 Android Linux 环境显示并工作”拆成两项验收；前者不作为后者已成立的证据。

**推荐首轮验证：Linux ARM64 AppImage + Termux/PRoot Ubuntu ARM64 + Termux:X11。**

```text
Android ARM64 手机
  ├─ Termux:X11 Android App：提供 Android 侧 X server / 窗口呈现
  └─ Termux
       └─ PRoot Ubuntu ARM64 用户态
            ├─ glibc 与 Electron 所需动态库
            ├─ 从 ARM64 AppImage 启动或解包后的 AppRun
            └─ DISPLAY → Termux:X11
                 └─ Fen Jue Electron renderer 窗口
```

选择这条路线的依据：

- Linux ARM64 原生包不需要在手机 ARM64 CPU 上翻译 x86_64 指令。
- Termux + PRoot 的发行版用户态不要求设备开放 AVF，也不要求 Root，设备覆盖面比 AVF VM 更广。
- Termux:X11 有面向 Android 的 X server 与 Linux 桌面应用接入路径；PRoot 本身不提供图形显示，因此显示层必须单独准备。
- 首轮可以只构建本地验证包，不必改正式发布器授权、OTA 清单、版本目录或稳定版入口。

**备选路线：**若 Electron 在 PRoot 下被 user namespace、sandbox 或系统调用限制挡住，可用支持 AVF 的设备试 ARM64 Linux VM；VM 仍需单独接入 X11/Wayland 显示。若 AVF 设备路径不可用，可评估 QEMU system emulation，但将性能列为主要风险。当前 x86_64 AppImage + QEMU user-mode + PRoot 作为后备实验路线，不作为首选，因为会额外引入指令翻译、x86_64 动态库和 Electron 原生模块兼容问题。

## 2. 已核实基线与未证实项

### 2.1 已核实

| 项目 | 当前事实 | 依据 |
| --- | --- | --- |
| 焚诀 Linux 发行架构 | 当前发布构建为 Linux x64 | `docs/desktop/fenjue-release-workflow.md` 的 Linux 命令显式传 `linux x64`，验包名为 `linux-x86_64.AppImage` |
| 当前发行格式 | 只发布 AppImage | `docs/desktop/fen-jue-product-identity.md` Linux 侧构建规则 |
| 通用构建入口 | 接受 `arm64`/`aarch64` 并映射 electron-builder `--arm64` | `packages/desktop/scripts/bundle.mjs` |
| 原生依赖策略 | native package policy 将 `linux-arm64` 作为目标，并为 sharp、keyring 等保留平台变体 | `packages/desktop/scripts/desktop-native-package-policy.mjs`、`packages/desktop/scripts/sharp-package-assets.mjs`、`scripts/stage-credential-keyring.mjs` |
| node-pty | 声明 Linux ARM64 预编译包，打包 staging 按目标架构选取 | `packages/desktop/package.json`、`packages/desktop/scripts/node-pty-package-assets.mjs` |
| 搜索工具 | native search target 列有 `linux-arm64` 资产计划 | `scripts/native-search-tools-config.mjs` |
| 正式发布接入 | Linux OTA platform key、发布工作流和授权目前只登记 `linux-x64` | `docs/desktop/fen-jue-product-identity.md`、`docs/desktop/fenjue-release-workflow.md` |
| Android Linux 环境 | dsh-Go 的 Ubuntu rootfs 是 Android App 私有的引擎运行环境；它没有已登记的 Linux 桌面/X server 接入路径 | dsh-Go `runtime/build-runtime.sh`、`runtime/lib/rtbuild.py`；不把该 rootfs 直接当成本方案的通用桌面环境 |

### 2.2 尚未证实

- 当前锁定的 electron-builder 26.17.0 是否能按现有焚诀配置生成完整 ARM64 AppImage，且所有 `afterPack`、运行时资产、预装资源和身份注入逻辑均满足 ARM64。
- ARM64 AppImage 实际使用的 AppImage runtime/FUSE 行为，以及在 PRoot 下直接运行是否可行；若不行，能否在 guest 内提取 AppDir 后通过 `AppRun` 启动。
- Electron 44.7.0 在目标 Ubuntu ARM64 PRoot 环境的 glibc、GTK、NSS、GBM、ALSA、X11 依赖是否闭合。
- Electron Chromium sandbox 在目标 Android 内核 + PRoot 组合能否正常启动；是否必须退回 `--no-sandbox`。后者会降低 renderer 隔离，不作为默认发布配置。
- `node-pty` ARM64、keyring、sharp、rg/bfs/ugrep、内置 Agent runtime 及其子进程在真实 guest 中的运行情况。
- Termux:X11 上的窗口、输入法、触屏滚动、剪贴板、文件选择与 Electron 多窗口交互是否足够日用。
- Android 厂商后台管理对长时间会话/终端进程的影响。

## 3. 范围与不做事项

### 本轮目标

1. 生成独立的 Linux ARM64 AppImage 验证候选。
2. 在真实 ARM64 Android 设备的 PRoot Ubuntu ARM64 + Termux:X11 环境中启动该包。
3. 验证启动、登录、聊天、远端主机连接、基础终端/PTY、文件选择与退出等最小桌面使用路径。
4. 记录设备、Android 版本、Termux/PRoot/X11 版本、包 SHA-256、运行参数、真实错误和结果，以便作出 go/no-go 决策。

### 本轮不做

- 不发布、不上传、不 promote，不变更稳定版/preview Linux OTA 清单或发布器授权。
- 不把 `linux-arm64` 加进正式平台表或自动更新 URL，不承诺焚诀正式支持 Android Linux 桌面环境。
- 不修改 App UI、增加 Android 启动器、远程连接按钮或新的用户交互。
- 不把 Android 手机作为正式 Linux 构建机；ARM64 包仍使用仓库允许的构建机与当前发布构建约束。
- 不假定 PRoot 提供独立内核、systemd、GPU、cgroup 或真正 root。
- 不以静态包分析或 Linux VM 可启动作为“焚诀可用”的结论；必须走真实 Android 显示和应用使用场景。

## 4. 状态所有者与边界

首轮验证不新增服务端或 App 状态：

| 对象 | Owner | 规则 |
| --- | --- | --- |
| AppImage 目标架构与打包内容 | `packages/desktop` 构建产物 | 构建期由 `bundle.mjs` 的目标平台参数决定；产物验明 ELF 架构及原生依赖，不根据文件名推断 |
| Linux guest 发行版和包 | Termux/PRoot 侧用户环境 | 由用户安装/更新；与 Android App 私有数据隔离；首轮只安装 Ubuntu ARM64 用户态 |
| X server 与 Android 窗口呈现 | Termux:X11 Android App | 作为独立 Android 应用启动；guest 通过 X11 display socket 连接，不由焚诀持有或管理 |
| Fen Jue 应用数据 | PRoot guest 中的普通 Linux 用户目录 | 首轮使用独立验证目录；不导入或覆盖现有 Linux 桌面用户数据 |
| 发布/OTA 状态 | 无 | 首轮不生成候选清单，不访问 publisher stage/upload/seal/promote |

数据流：

```text
用户启动 Termux:X11
  → 启动 Termux shell
  → 进入 PRoot Ubuntu ARM64
  → 导入 DISPLAY/X11 socket 环境
  → 启动 ARM64 Fen Jue AppImage（或提取后的 AppRun）
  → Electron renderer 通过 X11 画面显示到 Android
  → Fen Jue Host/Agent 子进程在同一 Linux guest 中运行
  → 网络请求走 Android 提供的普通网络能力
```

进程终止责任：关闭 Electron 主窗口按焚诀现有 Linux 行为退出；关闭 Termux:X11 或 Android 回收 Termux/guest 进程可能切断显示或终止运行。首轮不另造后台守护服务。

## 5. 阶段计划

### 阶段 0：设备与工具前置核实

在开始构建前记录一台可复现实机：

- SoC/ABI 确认为 `arm64-v8a`/AArch64，Android 版本与厂商 ROM。
- 设备可安装并启动 Termux、Termux:X11；Termux 及插件的签名来源匹配，X11 companion package 可从所选 Termux 仓库安装。
- 可用存储空间足够容纳 Ubuntu rootfs、Electron AppImage 解包目录、应用数据和缓存；不把具体大小写成固定承诺，安装后按实际 `du` 记录。
- 记录物理 RAM、剩余空间、是否接外接显示/键盘（若有）。不以模拟器测试代替手机验收。

**门槛：**若没有可用 ARM64 Android 实机或 Termux:X11 无法启动，停止应用层可行性结论；可继续做 Linux ARM64 包构建/静态验包，但标记为“未完成 Android 运行验证”。

### 阶段 1：本地 ARM64 包构建与验包

1. 运行仓库规定的 workspace freshness 检查，确认构建 checkout 路径、分支、HEAD 和工作区状态；按 `fenjue-release` 手册构建约束执行，不创建 worktree/副本。
2. 用现有 bundle 入口显式指定 `linux arm64` 与 `AppImage`，输出到独立 `build/` 验证目录；构建时注入 Fen Jue 产品身份，但**不注入线上 Linux 更新 manifest URL**，避免验证包误连正式 feed。
3. 首次执行只允许本地构建与本地验包。不要运行发布脚本，不生成 publisher candidate，不 stage/upload/seal/promote。
4. 验包项目：
   - 文件名、ELF header、Electron 可执行文件、所有 `.node` 原生 addon、node-pty helper 均为 AArch64。
   - app.asar 内产品身份为 Fen Jue；不得误打成官方 ZCode flavor。
   - 确认 native staging 中只有目标 ARM64 变体，尤其 node-pty、keyring、sharp、搜索工具及 App/Host 运行时资产。
   - 对应产物生成 SHA-256、大小、构建 commit 与锁文件信息，保存在本地验证记录中；不写凭据。
   - 检查 AppImage runtime 类型与 FUSE 需求。先尝试标准启动；若 guest 无法挂载，单独验证 AppImage 自带 `--appimage-extract`/等价提取路径，再从解包目录启动 `AppRun`。不修改正式包启动逻辑来掩盖失败。
5. 检查 AppImage ELF 的 `DT_NEEDED` / 实际 `ldd` 结果和 Electron Linux 依赖；缺库通过 guest 中 Ubuntu 官方包提供，不往 AppImage 私自塞宿主系统替身。

**门槛：**构建失败或发现 ARM64 原生包缺失时先定位并记录具体 package/目标；不先改发布流程。可在隔离构建产物下做诊断，但任何源码变更都需另行更新对应 spec 后再实施。

### 阶段 2：Android ARM64 Linux 用户态与 X11 接入

1. 在 Termux 中安装 `proot-distro`，安装 Ubuntu ARM64 rootfs；确认 guest 内 `uname -m`、`getconf LONG_BIT`、`ldd --version`，不能只看 `dpkg --print-architecture`。
2. 安装 Termux:X11 Android App 与 Termux 配套组件，依官方 Termux:X11 指南启动 X server；记录实际 display 名称和 socket 路径。
3. 从 Termux 启动 PRoot guest 时显式传入 display 环境，并把 X11 socket 以 guest 可见方式提供。按官方 PRoot-Distro/Termux:X11 方式配置共享临时目录；不假设 guest 内 `localhost` 等于 Android UI 的 localhost。
4. 在 guest 安装阶段 1 实际依赖检查列出的 Ubuntu ARM64 运行库；每次只按真实 `ldd`/错误补缺，不预先无差别安装整套桌面。
5. 将本地 AppImage 通过受控方式传入 guest（Termux 私有存储或经用户授权目录）；核对传输后 SHA-256 一致，设置执行位。
6. 先启动 X11 简单窗口/诊断程序验证 display，再启动 AppImage；失败时分别保留终端 stderr、`DISPLAY`、X11 socket 可见性、`ldd` 输出和 Electron 日志。
7. Chromium sandbox 先保持默认。只有明确复现 sandbox 初始化失败后，才在隔离验证命令中尝试 `--no-sandbox` 以确认根因；测试结果必须标记“无 Chromium sandbox”，不得因此改成正式默认参数。

**门槛：**若 X11 基础程序都无法显示，归类为显示环境未准备成功，不据此判定焚诀不兼容。若简单 X11 程序可显示而 Electron 不能，按架构/共享库/sandbox/GPU 四类分开定位。

### 阶段 3：最小产品使用验收

按以下顺序逐项验收，并保留每步的结果和必要日志：

| 场景 | 通过条件 |
| --- | --- |
| 首次启动 | Electron 主进程与 renderer 成功，主窗口显示；无未解释崩溃、空白屏或持续重启 |
| 基础 UI | 登录/初始化页面可交互；键盘输入、触控点击、滚动和窗口重绘正常 |
| 本地数据 | 能创建/恢复独立验证用户数据目录；退出后重启数据仍在，不污染 Termux/Android 其他目录 |
| 主机连接 | 至少连接一个受支持的远程 Host 并加载项目/会话；若配置要求 loopback，实测 guest 访问目标地址，不假定 namespace 间 localhost 互通 |
| 对话 | 打开会话并完成一轮最小对话；长任务/后台 Agent 单独记录，不要求首轮承诺保活 |
| PTY/终端 | node-pty ARM64 addon 加载；能启动 shell、执行短命令并结束进程；检查终端尺寸和输入 |
| 文件交互 | 文件打开/保存对话框或产品相关文件入口可用；确认 Android/guest 路径权限边界 |
| native 模块 | keyring、sharp、搜索工具等按功能实际触发并能加载；未触发的模块记录“未验”，不写通过 |
| 退出与重启 | 正常退出无残留进程；Termux:X11 关闭/重启后恢复路径清晰，不损坏 guest 数据 |

不把自动更新、GNOME/KDE 桌面集成、系统级 URI handler、开机自启、后台常驻或高负载 Agent 作为首轮通过条件；这些都需要额外平台集成与单独验收。

### 阶段 4：结果分级与后续决策

- **A：基本可用**：默认 sandbox 下正常启动，最小产品使用场景全过。可继续设计受支持的 ARM64 Linux 下载/安装方式，但仍不能直接宣称支持所有 Android 设备。
- **B：有限可用**：必须依赖 `--no-sandbox`、特定 X11 参数、特定 ROM 或额外用户设置。先评估安全边界和可维护性；不作为默认产品承诺。
- **C：不能启动但根因可定位**：记录具体阻塞（缺库、addon 架构、sandbox、X11、系统限制），更新方案并评估小范围适配；不通过层层 fallback 隐藏根因。
- **D：设备/资源不可满足**：保留 Linux ARM64 AppImage 技术路径结论，停止该 Android 用户态路线；评估 AVF ARM64 VM 或 QEMU system VM 时另立验证，不推断其已兼容。

## 6. 后续纳入正式支持的必要工作

只有阶段 3 达到 A，且用户决定要正式支持后，才另开实施范围，至少包括：

1. **产品发布面**：为 `linux-arm64` 建立正式平台 key、签名/上传授权、release manifest 路径和候选状态；保留当前 `linux-x64` 入口，不复用或覆盖它。
2. **更新契约**：核对 `manifestUpdateProvider`、平台/架构识别、AppImageUpdater、preview/stable 选择和 Linux 本地更新 URL；确定既有 x64 用户与新增 ARM64 用户如何分别选择产物。默认不让 x64 清单返回 ARM64 文件，反之亦然。
3. **构建工作流**：为 Linux ARM64 定义构建机/原生或交叉构建方式，构建并发写入隔离、依赖缓存、产物目录、构建 SHA 和验包门禁；当前工作流只构建 `linux-x64`，不得在没有工作流变更时手工绕过它发布。
4. **原生资产完整性**：每个目标包验 `node-pty`、keyring、sharp、native search、Agent runtime 子包及 Electron ELF 架构；将真实 ARM64 运行结果补到构建/打包文档。
5. **Android 使用支持边界**：明确支持 Termux + PRoot + Termux:X11 的版本范围、安装/更新/卸载方式、数据目录备份、sandbox 取舍、后台限制及已知机型差异。暂不做原生 Android 集成，除非单独评审产品需求。
6. **正式验收**：至少两台不同 Android 厂商/ROM 的 ARM64 真机重复阶段 2–3；验证冷启动、安装后升级、异常退出恢复、输入法、网络和资源压力；若仅单机通过，支持声明限定具体环境。

正式发布仍遵循根 `AGENTS.md` 的 `fenjue-release` 工作流；发布授权与签名密钥不得通过本方案复制或绕过既有权限边界。

## 7. 风险与应对

| 风险 | 影响 | 处理 |
| --- | --- | --- |
| PRoot 路径模拟和系统调用兼容差异 | FUSE、进程、PTY、沙箱行为可能不同于普通 Ubuntu | 保留真实错误；先确认 guest 能否以普通 ELF 运行，再逐项定位，不用无依据 fallback |
| Electron/AppImage runtime 需要 FUSE 或 mount | AppImage 文件可存在但无法直接执行 | 先核 runtime；验证其官方提取入口与解包后 `AppRun`，不把提取路径误写为“AppImage 直接启动已通过” |
| Electron sandbox/user namespace 不可用 | 默认启动失败或只能关闭 sandbox | 默认路径必须过；`--no-sandbox` 仅作诊断/有限可用分级，评审安全与产品可接受性 |
| Termux:X11 生命周期独立 | X server 重启会断开窗口，Android 回收进程会停止任务 | 首轮只承诺前台使用；保留应用数据，定义手工恢复步骤，不承诺后台常驻 |
| AppImage 自带依赖不等于完整 Linux | guest 仍缺 GTK/NSS/GBM/ALSA/X11 等库 | 根据实际依赖逐项安装并记录版本，不手工替换 Electron 私有库 |
| 触控/输入法与桌面交互不适配 | 窗口可启动但手机上难以操作 | 阶段 3 验真实键盘、触摸、缩放/滚动；若需专门 UI 改造另立需求，不塞入首轮验证 |
| 当前无 Linux ARM64 OTA 授权/清单 | 发布可能无法验证签名与架构选择 | 首轮离线/本地手动分发；通过后再单独评审发布器与客户端更新合同 |
| 单设备结果过拟合 | 某 ROM 可运行不等于 Android 通用支持 | 逐设备登记；至少两家设备通过才考虑泛化声明 |

## 8. Go / No-Go 验收表

| Gate | Go 条件 | No-Go 处理 |
| --- | --- | --- |
| G0 设备前置 | ARM64 真机可启动 Termux、PRoot Ubuntu 和 Termux:X11 | 记录具体阻塞；不开始产品运行结论 |
| G1 包架构 | AppImage、Electron、所有必需 native addon 均为 AArch64，身份正确 | 停止设备运行；修复构建/staging 后重构建，不手补产物 |
| G2 图形 | guest X11 测试窗口稳定显示并接受输入 | 先修显示通道；不判断 Fen Jue 主进程兼容 |
| G3 Electron | 默认 sandbox 路径显示 Fen Jue 窗口 | 若只在 no-sandbox 通过，标 B 并单独评审；默认失败不算 A |
| G4 最小使用 | 登录、Host 连接、会话、PTY、文件交互按表通过 | 记录逐项失败和日志；不得以启动 splash 作为通过 |
| G5 可恢复性 | 退出/重启后用户数据保持、进程可恢复 | 不进入正式支持设计，先修复或明确限制 |
| G6 发布资格 | 多设备验收、发布/更新合同与授权另行就绪 | 继续作为本地实验包，不接正式 OTA |

**当前判定：G0–G6 均未运行。本方案不是可用性声明，也不授权正式构建发布或修改线上状态。**

## 9. 关键源码与外部参考

仓库内依据：

- `packages/desktop/scripts/bundle.mjs`：Linux 架构参数解析与 electron-builder flag。
- `packages/desktop/scripts/desktop-native-package-policy.mjs`：Linux ARM64 native package 选择/裁剪。
- `packages/desktop/scripts/node-pty-package-assets.mjs`：按 target arch staging node-pty。
- `packages/desktop/scripts/sharp-package-assets.mjs`：按 target arch staging sharp。
- `scripts/native-search-tools-config.mjs`：Linux ARM64 搜索工具 target。
- `packages/desktop/electron-builder.config.js`：Electron/Linux 运行库配置与打包 hooks。
- `docs/desktop/fenjue-release-workflow.md` § Linux：当前 x64-only AppImage 发布流程。
- `docs/desktop/fen-jue-product-identity.md` § Linux 侧构建：当前格式、平台授权与发布检查。

外部参考（实施前按实际锁定版本重核）：

- [Termux:X11 项目与安装说明](https://github.com/termux/termux-x11)
- [Termux:X11 运行桌面环境](https://github.com/termux/termux-x11/wiki/Running-Desktop-Environment)
- [Termux PRoot-Distro](https://github.com/termux/proot-distro)
- [electron-builder AppImage](https://www.electron.build/docs/appimage)
- [electron-builder 多架构构建](https://www.electron.build/docs/architecture)
- [Electron sandbox](https://www.electronjs.org/docs/latest/tutorial/sandbox)
