# Fen Jue 独立桌面产品

## 产品规则

Fen Jue 是当前源码构建出的完整 Electron 应用，不是启动器，也不执行另一份 ZCode.app。此前启动器只是临时并跑方案，不再作为最终交付。

用户确认（2026-11-27）：生产后端、内置独立业务数据根、独立 appId、暂沿用图标；接受外部 CUA Helper 因签名信任限制暂不可用。

| 事实                     | Fen Jue                                                                                                  | 官方构建回归要求                |
| ------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------- |
| 构建开关                 | `ZCODE_FENJUE_IDENTITY=1`，只接受空/0/1                                                                  | 原 production/preview 判定保留  |
| 身份                     | `fenjue` / `dev.fenjue.app` / `Fen Jue`                                                                  | `dev.zcode.app` 与 Preview 不变 |
| 后端                     | `ZCODE_ENV=production`                                                                                   | 测试后端仍强制 Preview          |
| Linux executable/package | `fenjue`                                                                                                 | 原名称不变                      |
| Electron userData        | appData/Fen Jue                                                                                          | 各身份独立                      |
| 默认业务 base            | HOME/.fen-jue-home                                                                                       | production/preview 仍为 HOME    |
| 业务目录                 | HOME/.fen-jue-home/.zcode                                                                                | 官方仍为 HOME/.zcode            |
| 更新                     | 独立增量更新（win32 打包态，构建期 `ZCODE_FENJUE_UPDATE_MANIFEST_URL` 开关；详见「Fen Jue 自动更新」节） | production 策略不变             |
| 预装工具                 | 使用 production release，目录位于自身业务根下                                                            | 不新增远端 release 值           |
| CUA Helper 变体          | fenjue                                                                                                   | 不放宽签名或 Team 校验          |
| 图标                     | 暂沿用现有素材                                                                                           | 本轮不生成新品牌图形            |

两个身份开关都须先校验；生产后端同时启用两个开关时 Fen Jue 优先。测试或未知后端始终 Preview，不能被开关改成正式产品。

## 所有者与启动顺序

```text
构建身份解析器 desktop-product-identity.mjs
  ├─ electron-builder → appId / productName / 完整 .app / 安装包名
  └─ tsup + vite → 编译期 ZCODE_PRODUCT_FLAVOR
       ├─ Main → 应用名 / Electron userData / 单实例锁
       └─ shared/node 数据根解析器 → 默认业务根（早于设置服务创建）
            └─ Main buildHostProcessEnv → ZCODE_DATA_BASE_DIR
                 └─ Host → CLI Agent → 同一个业务根
```

数据根仍由 shared/node 的唯一解析器维护。显式环境目录和运行时用户目录配置沿用原优先级；没有外部环境变量时，桌面包按编译期身份选默认根。CLI 不注入桌面身份常量，作为子进程时由 Main/Host 传递实际路径，不声称独立 CLI 也自动采用 Fen Jue 身份。

**源码执行路径（tsx）的身份回落**：打包/暂存脚本（`pnpm prepare:remote-assets` → `tsx src/packaging/stageCli.ts`）直接跑源码，没有 tsup 注入的 `__ZCODE_PRODUCT_FLAVOR__` define。`@zcode/shared` 在 define 缺失时回落到同一构建开关 `ZCODE_FENJUE_IDENTITY`（`1`/`true` → `fenjue`），与 tsup 注入保持一致。否则焚诀 remote assets 归档的 `bin/<launcher>` 与 `manifest.json.productId` 会按默认 `preview` → 官方 `zcode` 生成：桌面端 fenjue 布局执行 `bin/fenjue update` 报 command not found，且 `current.json` 的 `productId` 会落成 `zcode` 被产品门禁拒绝（2026-12-18 实测根因；2026-12-27 的 4.2.9 Source Server 又因构建命令漏设身份变量复发）。因此发布构建必须显式设置 `ZCODE_ENV=production ZCODE_FENJUE_IDENTITY=1`，并逐个验归档内 `manifest.json.productId=fenjue`、有 `bin/fenjue` 且无 `bin/zcode`。

用户级 AGENTS.md、`.agents`、`.claude` 等真实 HOME 语义文件，以及用户选中的项目目录，不随产品改名迁移。继续沿用当前 HOME/.fen-jue-home 的业务数据，不再次搬库。

### 选择并校验桌面数据目录

Main 在读取目录选择前固定当前产品的启动设置路径。外部指定的隔离目录优先于该产品的默认目录；Host 与任务库启动工作线程沿用 Main 固定的路径。桌面设置文件与选择指针共用启动路径，任务库使用选定的数据目录。迁移事务锁住启动设置，复制并核验候选数据后才原子更新选择，冷启动按同一文件确认迁移凭据。切回默认目录时使用该启动设置文件所属的数据基目录。

## 边界和已知限制

- 独立 appId 不等于独立后端或账号服务；OAuth、套餐等仍连接生产服务。
- `zcode://` 仍为上游 OAuth/支付等回调协议，两个产品安装后系统只保留一个默认处理器，不能保证回到发起登录的实例。本轮不绕过服务端 redirect URI 校验，也不承诺消除该冲突。
- 外部签名 CUA Helper 的 launcher requirement 仅接受官方 appId/Preview 与指定 Team。`dev.fenjue.app` 暂不受信任；保持 fail-closed，不启用开发逃生开关、不扩大 allowlist、不修改外部签名产物。恢复需合法提供信任 Fen Jue 签名主体的 Helper。
- 不全局替换协议名、包名、服务 URL、版权/第三方声明或产品文案中的所有 ZCode 字样。系统产品名和主窗口标题为 Fen Jue。
- Fen Jue 增量更新（win32 打包态）自带独立信任边界：manifest 托管服务器 = 更新信任根，且跳过 Windows Authenticode 校验，详见「Fen Jue 自动更新」节。
- 本轮只本机构建安装，不修改上游发布流水线、不提交或推送、不触发上传发布。

## 构建命令

```sh
ZCODE_ENV=production ZCODE_FENJUE_IDENTITY=1 ZCODE_DESKTOP_DIST_DIR=dist-fenjue pnpm bundle:desktop
```

`dist-fenjue` 独立保存 Fen Jue 产物，不覆盖原 `dist` 中的 ZCode 构建。焚诀 mac 只构建 zip（发布只上传并签名 zip，未发布的 dmg 已省略以省去压缩耗时）；official/preview 仍保持 dmg + zip。

## Fen Jue 自动更新（增量，win32 + darwin 自研安装）

Fen Jue 复用官方增量更新链路（`ManifestUpdateProvider` → blockmap 差分 → 显式 quit-and-install），
由构建期 `ZCODE_FENJUE_UPDATE_MANIFEST_URL`（完整清单 URL，见
[构建期可选能力](build-time-optional-capabilities.md)）整体开关：

- **win32 打包态**：URL 指向 `latest.yml`，走 electron-updater 原生 NSIS 安装。
- **darwin 打包态（2026-11-28 新增）**：URL 指向 `latest-mac.yml`，下载层复用
  `MacUpdater`（blockmap 差分原生支持），**安装层自研**（`macSelfUpdate.ts`）——
  Squirrel.Mac 用 ShipIt 校验「更新包签名 == 已装应用签名」，ad-hoc 签名必然被拒
  （`SQRLUpdaterErrorDomain code 2`；Apple TN2318 明确 ad-hoc 不可用于分发）。
  自研安装 = Ed25519 验签 → `prepareAppQuit("update-install")` → detached 安装器脚本
  （等旧进程退出 → 解压 zip → 旧 .app 移入 backup → 新 .app 移入原位 →
  `codesign --force --deep --sign -` 重签 → `open` → 写 result.json）→ `app.exit(0)`。
  重启后读 result.json，失败自动用 backup 还原。
- **未注入 URL 时更新器整体关闭**：入口可见（flavor 非 preview），但 init fail-closed、点击无效果、状态恒 idle。
- 强制更新 gate 仍仅 production，fenjue 不启用。

### macOS 额外信任边界（Ed25519 发布签名）

manifest 走 HTTP 无 TLS，sha512 只保证传输完整；mac 自更新会执行任意代码，
故**发布物（mac zip）必须带 Ed25519 签名**（`zip.sig`，对 zip 原始字节纯消息签名），
公钥编进 `macSelfUpdate.ts`，验签失败绝不进入安装。私钥在发布方
`~/.fenjue-release/secrets/fenjue-update-ed25519.md`（不入仓库/服务器；泄露 =
可向所有 Fen Jue 客户端推送任意代码）。签名工具
`packages/desktop/scripts/sign-fenjue-update.mjs <更新zip>`。

**Windows 构建机也持有这把私钥**（2026-12-07 起）：私钥副本在 ROG-9 的
`C:\Users\zhang\.fenjue-release\secrets\fenjue-update-ed25519.md`，Windows 发布因此
不再需要「Mac 签名 → 回传旁路文件」的交接，改为 ROG-9 本机签名、生成清单、整包上传、
封存，Mac 只做最后的清单核对与切换上线（见「Windows 产物发布」）。
这把私钥因此存在两台机器上，两台都要按发布密钥等级对待。

### 信任边界（明确的取舍）

1. **清单源可以阻断或改路由，但不能在无私钥时伪造新包**：fenjue 打包态允许自定义 manifest URL
   （官方包硬编码官方 HTTPS），并跳过 Windows Authenticode 双重校验（构建未签名，校验必然自拒；
   `shouldVerifyWindowsUpdateSignature`）。安装包字节另有 Ed25519 更新签名（`<pkg>.sig`，
   `fenjueSigUrl`）由客户端固定公钥 fail-closed 验签——清单被篡改或缺失签名时客户端不会进入「已下载」，
   因此**只有清单托管服务器写权限、没有签名私钥的人无法推送任意可执行内容**（2026-12-06 起 darwin /
   win32 一致；见下方「Windows 更新安装的两个前置条件」）。但清单本身（version / url / sha512）未签名：
   能写 `latest.yml` 的人仍可以阻断更新、把下载地址改到别处、或重放旧的**合法签名**版本，故该服务器的
   SSH 凭据仍按"发布密钥"等级对待（密钥登录、禁密码、不存凭据、发布从本机推送）。
2. 托管为静态内容：公网入口是中枢殿 nginx（`47.93.185.158:80`），源站自 2026-12-16 起是
   NAS RustFS 桶 `fenjue-dist`（nginx `proxy_pass`，桶匿名只读；中枢殿 `/var/www/fenjue-releases`
   保留只读作回退）。桶内结构 `<version>/<platform-arch>/{安装包,*.blockmap,latest.yml}`
   - `current/<platform-arch>/latest.yml`（客户端固定轮询的稳定路径，永指向最新发布）。
     运维与网络路径见 [object-store.md](../../services/release-publisher/production/deploy/object-store.md)。
3. **清单请求必须是纯静态 GET**：provider 对焚诀固定清单 URL **不追加** `platform`/`channel`/`device_mid`
   查询串，**不带** `Authorization`（登录 JWT）与 `X-Platform`/`X-Release-Channel`/`X-Device-Mid` 头——
   这些只属于官方 `/api/v1/releases/electron/manifest` 接口。静态源忽略查询串无灰度语义；更要紧的是
   源站是 S3 网关时，非 SigV4 的 `Authorization` 头会被当作非法请求直接 400（2026-12-17 实测：
   切换对象存储后更新检查报 `InvalidRequest: invalid header: authorization`，官方 API 通道行为不变）。
4. **远端运行时代理制品根的构建硬约束**：焚诀构建（`ZCODE_FENJUE_IDENTITY=1` 且生产后端）必须注入
   `CDN_DOMAIN`（及 `OSS_PATH_PREFIX`），否则桌面构建在 `resolveBuildRemoteCdnReleaseRoots` 直接失败，
   不会静默回落官方 CDN（`cdn.codegeex.cn` / `cdn-zcode.z.ai`）；官方 production/preview 构建保持旧行为。

### Windows 更新安装的两个前置条件（2026-11-28 实测补充）

1. **验签入口按平台取更新包地址。** `autoUpdater.ts` 的 `publishDownloadedUpdate` 从下载结果的
   `files` 里取更新包 URL 来推导 `.sig`。darwin 的包是 `.zip`，win32 是 NSIS 安装器 `.exe`；
   取地址时必须按平台匹配扩展名。此前只认 `.zip`，Windows 下载后整段 Ed25519 验签被静默跳过
   （中枢殿日志 `.sig` 请求数为 0，客户端从下载完成到「已下载」仅隔数毫秒），加上 fenjue 跳过
   Authenticode，Windows 更新包只剩清单 sha512 兜底。验签失败或 `.sig` 缺失时不得进入
   「已下载」，与 darwin 同一路径处理。
2. **安装目录不可写时安装器在安装段起始提权重入。** fenjue 安装包是 per-user（`perMachine` 未设）
   且允许自选目录。装到需要管理员才能写的目录（如 `D:\Program Files\Fen Jue`）并注册在 HKCU 时，
   `--updated` 更新跳过了安装模式页，而 electron-builder 只在「HKLM 有 per-machine 注册且静默」
   或「用户在界面选安装模式」时提权，未提权进程会在旧版本清理之后、解压之前中止——旧卸载器
   已执行，注册表项被删而新文件没写入。更新流程（`--updated`）的安装段必须在任何改动（进程清理、
   旧卸载器）之前探测
   `$INSTDIR`（不存在时探测其父目录）是否可写；未提权、非管理员且不可写时，**以管理员身份重新启动
   安装器自身**（`ExecShell "runas"`，命令行带上原参数、`/currentuser` 或 `/allusers`、
   `/D=$INSTDIR`），外层随即退出。不能用 electron-builder 的 `UAC_RunElevated`：它把内层实例一律
   当作 machine-wide，仅当前用户的更新会被装到 `Program Files` 并注册到 HKLM。
   用户拒绝提权时静默退出并记录 `elevation-aborted`。安装目录可写的 per-user 安装（默认
   `%LOCALAPPDATA%\Programs`）不触发提权。

### 发布流程

**默认执行保存工作流 `fenjue-release`**（`.zcode/workflows/fenjue-release.dwf.ts`），阶段和构建机以 [fenjue-release 工作流手册](./fenjue-release-workflow.md) 为准：Mac 本机打 macOS（焚诀只构建 zip，不生成不发布的 dmg）与 Source Server，ROG-9 Windows 主检出打 Windows，ROG-9 WSL 主检出打 Linux 与 Android。开包前工作流先把本地改动提交、合并 `main` 并推送，再按顺序检查并对齐 Mac、ROG-9 Windows、ROG-9 WSL 三个源码 checkout 到同一个已推送 commit SHA；独立预检并行，之后四端应用并行构建，Mac 上 Source Server 与 macOS 应用串行（Linux 只打 AppImage；Android 与 Linux 复用同一 WSL checkout，写入面不相交）。Source Server 构建必须显式设置 `ZCODE_ENV=production ZCODE_FENJUE_IDENTITY=1`；四个归档与描述符每次构建并验包，逐个确认 `manifest.json.productId=fenjue`、含 `bin/fenjue` 且不含 `bin/zcode`，然后随应用平台进入单通道上传队列的末尾，封存到版本目录且不 promote。Source Server 未成功封存时不切换本轮任何应用入口；其余已封存应用平台完成 CAS promote 与远端复核。已封存 Source Server 版本不可通过标准发布器重封；既有版本修复须按单独授权的存储侧流程处理，不改变常规版本不可变保护。只有 workflow 不可用/失败或用户明确要求时才按本文下面的手工命令执行，并说明原因。

ROG-9 WSL 的工具链与 Mac、ROG-9 Windows 一致，均由 mise 管理（Node/pnpm/Flutter/Android SDK/JDK），无需额外预配置；workflow 预检确认版本与 `apps/fenjue-mobile/android/local.properties` 的 WSL SDK 路径即可，并能只读读取 ROG-9 Windows 用户目录下现有发行 keystore；不把 keystore 从 Mac 复制过去。Android 的 APK 留在 WSL，candidate 清单由 WSL 用现有更新私钥生成，并由 WSL 的 `rog9-upload` 身份 stage/upload/seal，不回传 Mac。预检发现版本/路径异常或签名材料缺失时停止，先处理再发包。

发布前也要核对 SSH 别名的实际主机身份与既有 `fenjue-releases` 目录；ROG-9 的 `aliyun-hz` 可能仍指向另一台旧服务器。发现不一致时，只在本次发布命令中显式指定正确目标与既有身份文件，不向错误主机写入，也不擅自改变该别名的其他用途。Windows 产物由 ROG-9 直接上传行渊。

Windows 侧构建（与常规 fenjue 构建唯一差异是多一个环境变量）：

```powershell
$env:ZCODE_FENJUE_UPDATE_MANIFEST_URL = "http://47.93.185.158/current/windows-x64/latest.yml"
# 其余沿用「Windows 构建」步骤
pnpm bundle:desktop -- win x64
```

产物发布自 2026-12-09（4.0.38）起统一走脚本，不再手工 `sed` 改清单、不再 `scp`
直写 `/var/www`（旧做法不经验签门禁，且清单不声明签名地址）：

```bash
# macOS（在 Mac 的仓库根目录）
build/release/fenjue-release-nix.sh 4.0.38 macos-arm64 mac-upload stable \
  <公网 current/macos-arm64/latest-mac.yml 的 sha256> packages/desktop/dist-fenjue
# Linux（在 rog9-wsl 的 /home/zhang/project/github/ZCode 执行；rog9-upload 对 linux-x64 有授权）
build/release/fenjue-release-nix.sh 4.0.38 linux-x64 rog9-upload stable \
  <公网 current/linux-x64/latest-linux.yml 的 sha256> <electron-builder 输出目录>
# Windows（在 ROG-9）
C:\Users\zhang\.fenjue-release\release-win.ps1 -Version 4.0.38
```

脚本需要 bash ≥ 4.2：macOS 自带的 `/bin/bash` 是 3.2，在 `set -u` 下展开空数组
（mac 包的 `PREFER`、stable 通道的 `STAGE_CHANNEL`）会报 `unbound variable`。
2026-12-18 起脚本开头自检：bash 太旧就用 `/opt/homebrew/bin/bash` 或 `/usr/local/bin/bash`
重新执行自己，都找不到则报 `need bash >= 4.2` 退出（不会带着 3.2 往下跑）。所以上面的裸调用
写法可以直接用；Linux 的 bash 一般 ≥ 4.2，不触发自检。此前（2026-12-09 至 12-18）在 Mac 上
裸调用会失败，需要手动写成 `/opt/homebrew/bin/bash build/release/fenjue-release-nix.sh …`。

三端步骤相同：按清单拷贝参与更新的包与 blockmap → 逐个签名（`.sig`）→
`fenjue-update-manifest.mjs` 把相对 url 绝对化并给每个条目写入 `fenjueSigUrl`
（provider 以清单 URL 的根为 base 解析相对地址，不改写会落到错误目录；已含
百分号转义的地址原样保留，`encodeURI` 不幂等）→ `verify-fenjue-release.mjs` 本地
门禁（不通过即终止，不上传）→ `SHA512SUMS` → `stage` / `upload` →
`seal`。发布目录与原始相对清单
留档在 `build/fenjue-releases/<ver>/<platform-arch>/{release,dist}`。

**切换上线（promote）仍在 Mac 上由操作员执行**，用的是 operator 证书与本机 state
里的候选清单：

```bash
~/.fenjue-release-ca 下的 operator.pem/operator.key + manifest-private.pem
fenjue-release -endpoint https://10.9.0.6:8443 ... -state <state 目录> \
  promote -expected <切换前公网清单 sha256> <platform> <version>
```

`-expected` 必须在 promote 前现取公网清单摘要（`curl -s <清单 URL> | openssl dgst -sha256`），
不得沿用上一次的值；Windows/Linux 的 state 清单（`<platform>-<ver>.json/.sig`）在
seal 后从构建机取回 Mac。
**Linux 清单从 2026-12-26 起只含 AppImage**。AppImage 用户可继续通过 AppImageUpdater 自动更新，更新不需要系统安装提权。既有 deb 用户无法从 deb 自动切换到 AppImage：DebUpdater 只接受 `.deb`，AppImage-only 清单没有它可用的更新项；用户必须手动下载并运行一次 AppImage，之后由 AppImageUpdater 继续自动更新。

发布门禁的 legacy 报告用于检查签名是否匹配，不代表不同安装格式可以自动互转。Linux 清单只有 AppImage 时，报告必须明确指出 deb 安装没有匹配更新项、需要手动迁移；不得把 AppImage 签名通过解释成 deb 用户可升级。历史版本目录和既有 deb 文件、签名、blockmap 一律保留。

**不要用 `--skip-build` 出发布包**（2026-12-09 实测）：它跳过 `build:no-runtime-assets`
（`prepare:build-meta` + tsup/vite 编译），打包会沿用上一次落盘的
`packages/desktop/out/metadata/build-meta.json` 与 `out/` 编译产物——装包文件名、版本号是旧的，
主进程代码也是旧的（当天在 ROG-9 / rog9-wsl 各打出一个「名为 4.0.37、不含本次修复」的包，
被发布脚本的版本号校验拦下）。发布构建始终保留 `prepare:runtime-assets` 阶段；其中 agent bundle 仅在准备输入、构建目标和 staged 产物逐文件 hash 都能证明复用安全时跳过重建。不要手工加 `--skip-prepare`；发布脚本会核对清单首行版本与发布目录里的包名，不一致即终止。

promote 之后对切换后的入口清单做远端复核，不通过即视为上线失败、按「历史版本目录
不得删除」保留现场并排查：

```bash
node packages/desktop/scripts/verify-fenjue-release.mjs \
  --remote http://47.93.185.158/current/<platform-arch>/latest*.yml --platform <darwin|linux|win32>
```

macOS 侧构建（Darwin 自研安装）：

```sh
ZCODE_ENV=production ZCODE_FENJUE_IDENTITY=1 ZCODE_DESKTOP_DIST_DIR=dist-fenjue \
  ZCODE_FENJUE_UPDATE_MANIFEST_URL=http://47.93.185.158/current/macos-arm64/latest-mac.yml \
  pnpm bundle:desktop
```

注意：**历史版本目录与 blockmap 永不删除**——差分下载要把新文件 URL 里的版本号
替换成旧版本号去拉旧 blockmap（`Provider.getBlockMapFiles`），删了就静默回退整包。

Linux 侧构建（**只发布 AppImage，自 2026-12-26 起**；不构建 deb/rpm/pacman）：

- AppImage 可作为用户级文件运行，不需要安装到系统目录，也不需要每次更新走管理员提权。
- 已安装 deb 的用户不能自动迁移到 AppImage。当前 DebUpdater 只选择 `.deb`，AppImage-only 清单不会提供可安装项；用户须手动下载并运行一次 AppImage。已安装 AppImage 的用户继续通过 AppImageUpdater 自动更新。
- 切换格式不删除历史 deb 版本目录、包、签名或 blockmap。
- 发布清单只包含 AppImage；AppImage 的差分 blockmap 内嵌于 AppImage，不需要独立 `.blockmap` 对象。

```powershell
# 从 Windows 进入指定主仓库
wsl.exe -d Ubuntu -u zhang --cd /home/zhang/project/github/ZCode
```

Windows 对应路径为 `\\wsl.localhost\Ubuntu\home\zhang\project\github\ZCode`。进入 Ubuntu 后先核对 Git 根目录、候选提交及工作区。焚诀 Linux 的 `bundle.mjs` 在准备资产前校验脚本所属仓库的实际根目录，含 `--dry-run`。只有 `/home/zhang/project/github/ZCode` 可以通过，挂载盘 `/mnt/e/GitHub/ZCode` 和其他副本均报错退出。官方 Linux 和焚诀其他平台不受影响。

```bash
git rev-parse --show-toplevel HEAD
git status -sb
ZCODE_ENV=production ZCODE_FENJUE_IDENTITY=1 pnpm bundle:desktop -- --dry-run linux x64 --linux-target AppImage
version=$(node -p 'require("./package.json").version')
export ZCODE_ENV=production ZCODE_FENJUE_IDENTITY=1 \
  ZCODE_DESKTOP_DIST_DIR="$PWD/build/fenjue-releases/$version/linux-build" \
  ZCODE_FENJUE_UPDATE_MANIFEST_URL=http://47.93.185.158/current/linux-x64/latest-linux.yml \
  CDN_DOMAIN=http://47.93.185.158
pnpm bundle:desktop -- linux x64 --linux-target AppImage
```

打包后核对 `Fen Jue-<version>-linux-x86_64.AppImage` 存在，`latest-linux.yml` 只含一个 AppImage 条目。`build/release/fenjue-release-nix.sh` 按清单条目签名、验包和上传；Linux 发布不再使用 `--prefer deb`。

Linux 的信任边界与 mac/win 相同：Ed25519 公钥编进客户端，`.sig` 是发布来源唯一锚；
deb 的安装提权由客户端安装前授权弹窗（`confirmLinuxPackageAuthorization`）把关，
不做静默 `sudo`。服务端平台白名单（`candidate.go`/`switch.go`/CLI `entryFiles`）
已含 `linux-x64`，入口清单为 `latest-linux.yml`；中枢殿 `/etc/fenjue-publisher/config.json`
的 Identities/Signers/Operators 授权表已加 `linux-x64`（2026-12-08）。

### 预览通道（验证版 OTA，2026-12-08）

发布器支持两个通道：`stable` 落 `current/<platform>/`（缺省，兼容旧客户端），`preview` 落 `current-preview/<platform>/`。通道写进**已签名的发布清单**（`fenjue-release stage -channel preview`），未被签名的 URL 参数无法篡改；`promote -expected <旧摘要> <platform> <version>` 按清单通道自动落对应目录，stable 发布流程完全不变。中枢殿部署了支持通道的 publisher（旧二进制备份在 `/opt/fenjue-publisher/publisher.bak-preview`）。

ROG-9 的 Windows 发布脚本收取 `-Channel preview`，并通过 `stage -channel` 写入清单。省略 `-Channel` 时默认为 `stable`。

客户端设置「接受提前收到预览版更新」（`receivePreviewUpdates`，设置页已有开关）关闭时，fenjue 打包态只检查构建期注入的 manifest URL；打开时并行检查两个通道的 manifest URL（`resolveManifestUrlForChannel` → `resolveChannelManifestUrl`）。解析方向由打包基址决定：stable 打包基址含 `current/`，preview 通道改写为 `current-preview/`；preview 打包基址含 `current-preview/`，stable 通道改写回 `current/`（否则预览包永远探不到 stable 候选——2027-01-02 实测回归：4.2.10 发布后 4.2.10-a.15 预览包仍报「已是最新」）。客户端选择 SemVer 较高的有效更新，同版本 stable 优先；下载始终使用胜出清单自己的文件地址。设置变化即时生效，无需重启。

**验证版版本号策略**：preview 包版本号 = stable 基线 + 1 的 `-a` 预发布号（stable 在 4.0.32 时用 `4.0.33-a`）——electron-updater 按 semver 判定更新，预发布基线必须高于线上正式版；`normalizeVersionForCompare` 已改为保留 prerelease 的比较，使验证版与转正版可区分。验证版转正 = 同一改动升正式号重发 stable 通道。

### Linux 更新安装的提权交互（2026-12-08 实测）

安装 deb 需要一次系统提权，链路上有两个交互点，缺一都会表现为「点了没反应」：

1. 客户端探测 `sudo -n -v`（`shouldWarnAboutLinuxSudoAuthorization`）。发行版常见
   配置是「具体命令 NOPASSWD，但 `sudo -v` 刷凭据仍要密码」——此时探测失败，客户端
   会弹自己的确认框（「更新可能需要管理员权限」）等用户点，没点就静默卡住。
2. electron-updater 的 `determineSudoCommand` 优先 pkexec，会再弹一次 polkit 图形授权框。

两者都通过后安装才真正执行。已验证 `sudo -n /bin/bash -c "dpkg -i <deb>"` 在此类环境
可免密完成安装（550w 实测装上 4.0.31）。若要让「sudo 免密」环境完全免交互，需在
ZCode 侧加 Linux 自研安装层（mac 已有同类实现），属新增行为，须先更新规格再实现。

### Linux 更新安装的提权中转（2026-12-20 修复）

**问题**：从桌面启动的焚诀主进程带 `NoNewPrivs=1`（`/proc/<pid>/status`），所有子进程
继承。带该标志的进程 exec setuid 程序不会提权，所以 electron-updater 在主进程内同步执行的
`pkexec … dpkg -i` 必然报 `pkexec must be setuid root`（退出码 127）。安装失败后
electron-updater 发 `error`，`handleAutoUpdateFailure` 走 `recoverFromFailedUpdateInstall()`
重启应用；已下载的包留在缓存里，旧版本启动后再次提示更新，形成「反复提示、重启后还是
老版本」。两台 Deepin 25（行渊、550w）日志与 `/proc` 证据一致；复现命令：

```
systemd-run --user --wait --pipe -p NoNewPrivileges=yes bash -c 'pkexec --disable-internal-agent /bin/true'
# → pkexec must be setuid root
```

同一个二进制从终端直接启动时标志为 0，应用内安装可以正常走到认证；`pkexec` 自身的
setuid 位、挂载选项均无问题。启动链上具体哪个组件设置了该标志未查明。

**规则**：

- 适用：`linux` + 打包态 + updater 实例是 `DebUpdater`（复用 `isLinuxSystemPackageUpdate()`）。
  AppImage 更新不需要 root，不适用；macOS / Windows 不适用。
- 行为：electron-updater 最终那次提权调用（`spawnSyncLog(<提权工具>, […, "/bin/bash", "-c", …])`）
  改为经 `systemd-run --user --quiet --wait --pipe --collect` 执行。新进程由用户级 systemd
  拉起，不继承主进程的标志；`--wait` 使调用保持同步，非零退出码与 stderr 照旧回到
  electron-updater，错误处理、重启时序都不变。
- 不复制上游逻辑：提权工具的选择（`determineSudoCommand`，pkexec 优先）、提示语、
  `/bin/bash -c` 的引号包装全部仍是 electron-updater 的输出，中转层只在它产生的
  `argv` 前面加 `systemd-run` 与固定选项。
- 回退（保持修复前的行为，逐项）：以 uid 0 运行；`systemd-run` 不存在；初始化时探测
  中转不可用（`systemd-run --user … /bin/true` 非零）。回退时不做包装，日志记一条 info。
- 状态归属不变：下载、验签（Ed25519，`publishDownloadedUpdate`）、安装准入与失败恢复
  仍由受管的 `autoUpdater.ts` 持有；中转层无状态，不新增写入路径。实现见
  `packages/desktop/src/main/linuxDebInstallRelay.ts`。
- 失败后的表现不变（错误广播后重启）。「安装失败时不立即重启、留在窗口里明确告知原因」
  是另一项行为，不在本次范围。

**验证**：`packages/desktop/test/linuxDebInstallRelay.test.ts`（纯函数的 `argv` 形态、包装与
三条件回退、退出码透传）；550w 实机在带标志的进程里经中转执行 `sudo -n true` 成功、
对照组直接执行失败。**未验**：polkit 认证框对用户级 systemd 单元拉起的 `pkexec` 是否一定
出现在桌面上（550w 上只观察到它进入了等待认证阶段）；真实 `dpkg` 安装要等含修复的版本
装机后才能走到——线上的旧版本没有这层修复，需要一次手动安装（或从终端启动后点
「重启安装」）。

### 验签 URL 必须指向实际下载的文件（2026-12-08 修复）

Ed25519 验签要拿「实际下载的更新包」去比对对应 `.sig`。此前
`resolveDownloadedPackageUrl` 按平台扩展名列表顺序在清单里取第一个匹配项；Linux 清单
同时含 deb 与 AppImage（AppImage 在前），于是拿 AppImage 的 `.sig` 去验 deb 的字节，
必然失败而界面只表现为「下载完没反应」。mac/win 每份清单只有一种格式，未暴露该缺陷。

**事故复盘（2026-12-09）**：上述修复在 12-08 10:15–12:00 完成，但当天 08:45 构建的 4.0.31
已先发布，**不含修复**；验收用的是本地重编的客户端，所以「端到端通过」不成立。已装线上
4.0.31 的 Linux 机升级 4.0.37 时验签失败、不出安装按钮，只能手动装一次。根因有三层：
验签入口在解析不出地址时静默跳过、签名与包的绑定靠「按 URL 猜」、发布链路没有任何校验。

### 验签规则（2026-12-09 起，三端一致）

**状态所有者**：主进程 `autoUpdater.ts` 的 `publishDownloadedUpdate` 是验签的唯一入口；
`.sig` 与包的对应关系由清单显式声明，不再由客户端推导。

1. **验不了就拒绝（fail-closed）**。fenjue 打包态下载完成后，只要拿不到「实际下载的清单
   条目」或该条目的签名地址，一律按验签失败处理（进入错误态，绝不进入「已下载」）。
   此前这两种情况会直接跳过验签放行；通道是明文 HTTP，Ed25519 是发布来源的唯一信任锚。
   依据：`publishDownloadedUpdate` 的 `if (fenjue && downloadedZipPath && downloadedZipUrl)`
   不成立时直接 `finishPublishDownloadedUpdate(info)`。
2. **签名地址由清单显式给出**。清单每个文件条目带 `fenjueSigUrl`（绝对 URL），由发布脚本
   `packages/desktop/scripts/fenjue-update-manifest.mjs` 在签名之后写入。客户端取签名地址的
   顺序：实际下载的清单条目（electron-updater `downloadedUpdateHelper.fileInfo.info`）上的
   `fenjueSigUrl` → 该条目的 `url + ".sig"`（兼容未带该字段的清单）→ 都没有则拒绝。
   不按扩展名、不按清单顺序匹配。
3. **URL 必须显式百分号编码并带超时**；`.sig` 取不到、内容非法或验签不通过都视为失败。
4. 非打包态（开发/测试运行）不进入该入口，行为不变。

### 发布门禁（`packages/desktop/scripts/verify-fenjue-release.mjs`）

签名之后、`stage` 之前必须运行，三端发布脚本都要调；退出码非 0 则不得发布。

- **本地全量验签**：对清单里的每个文件条目，用包目录里它自己的 `.sig` 验包字节；同时核对
  清单 `sha512`/`size` 与包一致、`fenjueSigUrl` 已写入且为绝对 URL。rpm/pacman 等不发布的
  条目在目录里不存在时跳过并打印。
- **旧客户端兼容报告**（不阻断，必须打印）：模拟 ≤4.0.36 客户端的取法（清单里第一个后缀
  匹配的条目），指出哪种安装格式的旧客户端会验签失败。
- **远端复核**（`--remote <清单 URL>`，`promote` **之后**对 `current/` 入口清单执行）：清单里
  每个条目的 `fenjueSigUrl` 可取，且与 `url + ".sig"` 字节一致；包可取且大小与清单一致。
  不能放在 `seal` 之前——候选版本目录在切换前对公网是 404（2026-12-09 发 4.0.38 时实测，
  原规格写的是「upload 之后、seal 之前」，已更正）。

### 流程纪律

- 修升级链路时，来源端验收必须用**线上发布的上一版本包**，不能用本地重编的客户端。
- 发版前比对安装包 `app.asar` 的构建时间与修复提交时间，确认修复早于构建。
- 升级链路的运行时验收看三行日志：`[fenjue-update] downloaded update file sha512=…` →
  `verify inputs url=…`（必须是实际下载文件自己的 `.sig`）→
  `update file signature verified (Ed25519)`。只有第一行、后两行缺失 = 运行的是旧代码。

### 更新验收

1. 未注入 URL 的 fenjue 包：更新器关闭（入口点击无效果、状态恒 idle），与改造前一致。
2. 注入 URL 的 win32 包：手动检查拉到 `current/.../latest.yml`，blockmap 差分下载生效
   （下载量远小于全量包），下载完成后先向中枢殿请求 `.sig` 并通过验签才进入「已下载」，
   "重启以更新"完成 NSIS 安装并升级成功。
   - 安装在需要管理员才能写的目录时：安装器日志出现 `elevation-required` 与
     `role=elevated-inner`，用户允许 UAC 后内层完成 `extract` 到 `install-completed`，
     旧注册表项在安装结束时仍存在。
3. `scripts/test/build-time-config.test.mjs` 覆盖 URL 注入、空串关闭与 define 字面量。

**2026-11-29 端到端实测（Windows 4.0.1 → 4.0.2，D 盘 per-user）**：下载完成后日志依次出现
`downloaded update file sha512=…` → `update file signature verified (Ed25519)` → 进入「已下载」；
安装后版本 4.0.2 落在原 D 盘目录、注册回 HKCU，C 盘无残留。注意：重装客户端后缓存无配套旧
blockmap 时 electron-updater 回落整包下载，属预期；差分在缓存配套时生效（Mac 与 Windows 均已实测）。

## 验收

1. 身份工程测试覆盖开关真值、生产/测试组合、Windows AUMID，以及原 production/preview 回归。
2. 数据根工程测试覆盖 Fen Jue 默认根、显式目录覆盖、运行时覆盖与已有 HOME 行为；构建期常量用 bundle 验证，不仅断言辅助函数。Windows/macOS/Linux 的拼接路径按宿主分隔符断言，显式传入的目录值保持原样。
3. Main/Host/Renderer 编译进同一身份；预装工具的 release 映射可验证。
4. 安装包的 Info.plist 为 `Fen Jue` / `dev.fenjue.app`，包含 Mach-O 主程序、Electron Framework、app.asar、内置 Agent。
5. 移除两个外部启动隔离变量后直接启动 Fen Jue.app；核对独立 userData、CLI 会话库 ready、官方实例继续使用自身目录。
6. 安装前确认当前目标是旧启动器；只替换该目标，不删除或覆盖官方 `/Applications/ZCode.app`，不清空日志/数据库。旧启动器仅在成功验收后移出安装目录。
7. `pnpm typecheck`、`pnpm lint`、架构检查和必要工程测试报告真实结果。无有效 CUA Producer/签名资源时，不将 CUA 验证写成通过。

## Windows 构建

> 交接给他人执行时，流程、前置检查、验收清单与已知限制见 [Fen Jue Windows 构建交接](fen-jue-windows-build-handoff.md)。

Windows 安装包（NSIS，`Fen Jue-4.0.0-win-x64.exe`）**必须在 Windows 机器上构建**，与上游 CI 的 Windows runner 构建方式一致。不能在 macOS 上产出，原因是硬性契约而非工具缺失：

- 入口 shim 的 CMakeLists 明确 `if(NOT MSVC) FATAL_ERROR`（安全敏感组件，依赖 /guard:cf、/Brepro 等 MSVC 专属选项保证可复现字节）；`prepare:preinstalled-entry-shim` 脚本在非 Windows 平台直接跳过。
- Windows 打包的 afterPack 硬校验三个 exe（entry shim、runtime-host、installer-process-helper）存在，缺一即失败。macOS 上既无法产出也不会静默跳过——不通过放宽构建契约来"凑出"安装包。

Windows 机器前置：

| 依赖                                                             | 用途                                             |
| ---------------------------------------------------------------- | ------------------------------------------------ |
| Node.js 24 + corepack（pnpm）                                    | JS 构建链                                        |
| Git                                                              | 取源码                                           |
| Visual Studio Build Tools 2022 或更新（含 C++ 生成工具与 CMake） | 编译 entry shim、runtime-host、node-gyp 原生模块 |
| Python 3.10+                                                     | node-gyp                                         |

原生构建默认生成器是 `Visual Studio 17 2022`（CI 基线）。只装了更新 VS（如 VS 18）时，构建前设置 `ZCODE_WINDOWS_VS_GENERATOR="Visual Studio 18 2026"`；该开关只选 CMake 生成器，shim 仍强制 MSVC 编译。

PowerShell 步骤（源码快照 zip 由 macOS 侧提供，含全部 fenjue 改动与本文档；`git ls-files` 口径打包，无 node_modules）：

```powershell
Expand-Archive fen-jue-src-<日期>.zip -DestinationPath D:\src\fen-jue
cd D:\src\fen-jue
corepack enable
pnpm install
$env:ZCODE_ENV = "production"
$env:ZCODE_FENJUE_IDENTITY = "1"
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
# 可选：启用 Fen Jue 增量更新（win32 打包态）；不设置则更新器关闭
$env:ZCODE_FENJUE_UPDATE_MANIFEST_URL = "http://47.93.185.158/current/windows-x64/latest.yml"
pnpm bundle:desktop -- win x64
```

产物：`packages/desktop/dist/Fen Jue-4.0.0-win-x64.exe`。arm64 机器把末尾参数换成 `win arm64`。

安装要点：

- NSIS 向导已开启「允许更改安装目录」，Advanced 页把目录改为 `D:\Program Files\Fen Jue` 即可；默认装到用户目录。
- 构建未签名（`ZCODE_ENABLE_WINDOWS_SIGN` 未开），SmartScreen 会提示"仍要运行"；`D:\Program Files` 需要管理员权限时以管理员身份运行安装器。
- 安装后 Fen Jue 的业务数据根是 `%USERPROFILE%\.fen-jue-home\.zcode`（独立，不碰官方 `%USERPROFILE%\.zcode`），Electron userData 是 `%APPDATA%\Fen Jue`。业务数据根不进安装目录，且 Windows 侧本就禁止把数据根配到安装目录内。
- CUA 限制与 macOS 相同：外部 Helper 的签名信任不含 `dev.fenjue.app`，恢复路径见上文。

## 2026-11-27 本机验证

- 工程测试 45/45 通过（产品身份、真实 esbuild 编译期数据根、tsup define、shared 路径）；`pnpm typecheck`、`pnpm lint`（0 errors，538 warnings）、架构检查（0 violations）通过。
- CLI 类型检查 34/34 tasks 成功；CLI lint 0 errors、87 warnings（另有 3 项原样上游行数诊断）。
- 完整构建产生 `dist-fenjue/mac-arm64/Fen Jue.app`，Info.plist 为 `Fen Jue` / `dev.fenjue.app`，主程序是 arm64 Mach-O，包含 Electron Framework、app.asar 与内置 `glm/zcode.cjs`；DMG/ZIP 构建成功。
- 安装 `/Volumes/data/Applications/Fen Jue.app`，替换原脚本启动器。移除外部 `ZCODE_DESKTOP_APPLICATION_NAME`、`ZCODE_DATA_BASE_DIR` 等变量直接打开；运行进程未携带这两个变量，已加载自身 app.asar 与 Frameworks。
- lsof 确认 Fen Jue Agent 使用 `~/.fen-jue-home/.zcode/cli/db/db.sqlite`，数据库 phase 为 ready；官方进程仍加载 `/Applications/ZCode.app` 和 `~/.zcode/cli/db/db.sqlite`。未动用户数据库或清空日志。
- CUA 因独立签名身份限制未验收；图标仍沿用上游，系统身份独立不等于全界面文案已完成品牌替换。

### 2026-11-27 追记：随 main 新功能重建

- fenjue 全部提交合入 origin/main 后（接手人在 Windows 侧追加了 DeepSeek 余额直查、快捷键预设、官方数据导入、项目文档），macOS 端从 `6e88367c` 重建并重装 `/Volumes/data/Applications/Fen Jue.app`：签名校验通过、asar 与构建产物逐字节一致，asar 内容命中 `official-data-import` 与 `DeepseekBalance` 字符串（新功能已入包），主进程由自身 bundle 启动。
- CLI 会话库 `phase: ready`，数据根 `~/.fen-jue-home`；官方实例（PID 662）不受影响。启动经 `env -u` 清除全部外部身份变量后 `open`，不依赖任何环境变量。
- 已知环境限制（非回归）：本机 CommandLineTools 为 arm64-only，Swift 无法产出 x86_64 切片，`zcode-window-bounds` universal 合并失败按设计 fail-open——包内无该资源，CUA 权限浮窗降级为可用但不吸附；旧包同样没有该资源，且 Fen Jue 的 CUA 本就不可用。

## 2026-12-03 发布 4.0.14

本轮将 Codex 内置运行时、附件跨引擎迁移与恢复修复发布为桌面 4.0.14；Android 使用 0.1.4+7，内嵌同一提交的 Web 资产。Mac arm64、Windows x64 与 Android 签名产物先上传各自不可变版本目录，完成摘要及签名校验后才原子切换 current 清单；保留历史产物和 blockmap。Windows 在 ROG-9 独立构建目录构建并直接上传中枢殿，不覆盖其有本地改动的主目录。

发布构建回归：Windows afterPack/afterSign 读取 Codex 资源清单必须显式导入异步文件 IO。构建配置的工程检查需覆盖未定义标识符，避免仅在 Windows 分支执行时才发现缺失导入；修复后重新验证 Windows 真实打包，不放宽资源或签名门禁。

## 2026-12-03 发布 4.0.15

两端均在主源码目录构建（见 AGENTS.md 的三端构建约定），产物目录单独指定：Windows 输出到 `packages/desktop/dist-fenjue`，macOS 输出到外置盘 `/Volumes/data/.fenjue-release-<版本>/macos`。范围与校验结果见根目录 `documents/变更记录.md` 同日条目。

两端共用的验收入口：核对 `latest*.yml` 的版本、逐文件 sha512 与大小，确认 asar 内 `package.json` 版本、主进程含注入的更新地址、内置 `codex --version` 与 `build-meta.json` 的构建提交，再用隔离的 `ZCODE_DESKTOP_USER_DATA_DIR` / `ZCODE_DATA_BASE_DIR` 启动打包产物，经 CDP 确认窗口标题、页面已渲染、入站端口为指定值且生产包未暴露 E2E 桥。签名在 Mac 上执行并用 `macSelfUpdate.ts` 的公钥验签，私钥不离开 Mac。

Windows 上传用专用密钥直连公网（`-F /dev/null`，Git Bash 下 `-F NUL` 会报找不到配置文件）；macOS 上传用 Mac 上的 `zhongshudian-pub` 别名。切换 current 前先确认其当前版本符合预期并留底，切换后从公网复读并与本地清单比对哈希。

### Android 应用内增量更新（0.1.5 起）

Android 采用同签名APK内容分块复用，不使用桌面blockmap或代码热更新；Android旧版需先完整覆盖安装一次带更新器版本。构建与签名沿用`apps/fenjue-mobile/README.md`，使用`mobile_update_release.mjs`从已签名APK生成gear32-v1清单和Ed25519签名。完整契约及真机验收见`docs/mobile/android-incremental-update.md`。

先上传独立不可变版本目录（Android独立升级可用`<version>-<versionCode>/android-arm64/`），核对服务器APK SHA256与清单并验证清单签名，再追加`current/android-arm64/signatures/<清单SHA256>.sig`，最后用同目录临时文件rename原子替换`current/android-arm64/latest.json`。客户端按清单摘要读取签名，禁止只改APK或删历史签名。清单url必须是不可变APK的绝对URL。桌面与Android的current独立切换，不因移动端升级改写桌面清单。
