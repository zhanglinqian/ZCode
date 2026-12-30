# Fen Jue Flutter Android 实施方案

状态：Android 0.1.3+6签名发行候选，源码位于本仓库`apps/fenjue-mobile`，2026-12-02。已修复Flutter扫码器只接受ZP2、拒绝桌面默认ZP3的问题；OnePlus 5（Android 15）后置相机实扫桌面屏幕ZP3后回填成功，仍需用户手动发起配对。LAN/WSS核心业务与恢复已在Android模拟器+Mac目标验收；Windows WSS任务/审批已通过。正式桌面当前进程未加载本轮v2代码，先前配对流在弹出批准前被关闭；旧手机身份已从正式桌面撤销，仍需更新并重启桌面端后重新配对。

## 默认网络变化（2026-12-30）

Android 7+ 会话页监听默认网络可用事件 → Flutter 通知当前加密流 → 无待应答 ping 时立即心跳。连续换网不延长已有 ping 时限。健康连接保留，失效按既有 closed → Web 重连 → LAN/P2P/relay 选路恢复。页面释放取消监听，低版本和监听不可用时沿用前台与周期心跳。验收覆盖 Wi-Fi → 蜂窝 → 异地 Wi-Fi、后台换网回前台及退出页面。

## 当前验收矩阵

| 项目                            | 当前结果                                                                                                                                                                                                                                                                                           |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同仓库Flutter Android源码       | apps/fenjue-mobile；旧Kotlin工程未修改                                                                                                                                                                                                                                                             |
| 首版APK                         | `apps/fenjue-mobile/build/app/outputs/flutter-apk/app-debug.apk`；0.1.0+3，minSdk24/targetSdk36；SHA-256 `422e9e08f7f1adf6c3197db5d5c82917b1a311d9007978247101ae84d27fe980`；Debug签名，仅开发验收                                                                                                                                          |
| Node/Dart密码学与v1兼容         | 互操作、篡改/重放拒绝通过                                                                                                                                                                                                                                                                          |
| LAN配对、任务发送与工具审批     | Android API36模拟器 + 隔离Mac真实Host/CLI通过；模型上游为合成夹具                                                                                                                                                                                                                                  |
| LAN在线撤销、旧身份拒绝         | Android E2E与协议探针通过                                                                                                                                                                                                                                                                          |
| 内核实际静默丢包恢复            | 最终代码115秒通过：失联检测、新连接、配对保留及每代closed一次；不是实机切网                                                                                                                                                                                                                        |
| 自建公网TLS/WSS                 | 可信IP证书、WebSocket升级、续期演练与timer通过                                                                                                                                                                                                                                                     |
| WSS业务与在线撤销               | 禁用LAN路由的Android E2E通过；最终二维码版 Mac全流程82秒、Windows80秒；Windows最终撤销82秒                                                                                                                                                                                                         |
| Windows目标                     | 独立源码快照；最终二维码版 WSS恢复后新建、发送、工具审批80秒通过；4条上游记录均200，主发送一次；最终代码WSS在线撤销82秒通过                                                                                                                                                                        |
| 普通APK进程回收                 | API36模拟器：新UI层级验证目录保留、重新握手/任务首页和最终撤销通过；普通入口build2已复验                                                                                                                                                                                                           |
| Web草稿持久化                   | build2严格新控制器origin/存储标记82秒、实际未发送草稿恢复129秒通过；模型请求0                                                                                                                                                                                                                      |
| 桌面扫码入口                    | 统一邀请码为持久ZP3；历史ZP2短期码仍兼容。OnePlus 5 Android 15 后置相机已从桌面实屏识别ZP3并回填；配对按钮仍需手动点击                                                                                                                                                                                                                         |
| Android相机权限与扫码           | API36普通APK：拒绝提示、重新授权、相机识别真实桌面PNG、哈希完全一致且无自动配对通过。OnePlus 5 / Android 15：相机识别桌面实屏ZP3并回填；相册有效码回填哈希一致；取消选图恢复相机；无二维码图片显示提示并恢复相机                                                                                                                                                                                                                |
| OnePlus 5手动配对                | 隔离新版桌面批准与远程任务页加载通过；正式桌面当前进程未加载v2实现，配对流在批准前关闭，升级并重启后待重配                                                                                                                                      |
| 真机                            | OnePlus 5（Android 15）手动码配对、隔离新版桌面批准、远程任务空页启动及本轮相机/相册扫码通过；正式桌面重配未通过，当前没有正式目标连接证据。真实已有任务恢复、长时后台（含本轮 connectedDevice FGS）、真实切网、离线撤销尚未验收 |
| 真机 Wi-Fi/蜂窝切换与长时稳定性 | 尚未验收；本轮 FGS 实机后台连接验收因 OnePlus 设备处于安全锁屏、无法进入会话页而未执行                                                                                                                                                                                                                                                                                           |
| 控制端权限边界                  | Android仅控制端规则已确认并施工：pair/v2签名角色、Main授权记录、v1 Host入口拒绝、UI标识和Host出站拒绝；需通过下方协议与真机验证后再发版                                                                                                                                                            |
| WSS十分钟空闲后业务             | 修正paused-pump驱动后659秒全流程通过；600秒零原生重连，后续发送/审批4条模型请求均200；API36模拟器+Mac                                                                                                                                                                                              |
| 正式签名发行                    | 0.1.3+6 Release候选包由发行keystore签名；交付SHA-256见本轮构建记录                                                                                                                                                                                                                                                                   |

## Android 签名构建契约

- `flutter build apk --debug`只用于开发和验收，使用调试签名，不作为公开发布包。
- `flutter build apk --release`必须提供外置Android keystore及签名凭据；通过`FENJUE_ANDROID_KEYSTORE`、`FENJUE_ANDROID_STORE_PASSWORD`、`FENJUE_ANDROID_KEY_ALIAS`、`FENJUE_ANDROID_KEY_PASSWORD`注入。
- release配置不得回退到debug签名。缺少任一值时，Gradle在release构建开始时明确失败；debug构建不依赖release凭据。
- Android明文网络安全配置仅允许`127.0.0.1`精确匹配和设备本地`*.localhost`；基线拒绝其他明文流量，release lint须通过。
- keystore放仓库外，环境变量不写入Gradle日志；不在仓库保存签名文件或口令。签名材料由发布环境负责人保管和轮换。
- **正式四端预览/稳定包默认通过 `fenjue-release` 工作流在 ROG-9 Ubuntu WSL 主仓库构建**（Mac、ROG-9 Windows、ROG-9 WSL 先统一到同一 pinned commit；Android 与 Linux 共用 WSL checkout，按序构建）。三台构建机工具链一致、均由 mise 管理；WSL 的 `android/local.properties` 指向其 Android SDK，签名材料只读使用 ROG-9 用户已有 keystore。APK 验包后回传 Mac，candidate manifest 仍由 Mac 的更新签名私钥生成；不得复制或打印任何私钥、keystore 口令。构建机映射与回传细节见 [焚诀打包工作流](../desktop/fenjue-release-workflow.md)。

下文保留设计与按施工顺序记录的阶段证据；旧阶段的“未完成”不代表上表当前结果。

## 目标与首版交付

交付可安装 Android APK：使用自有中枢殿、设备配对身份和桌面批准建立连接，复用现有手机 Web 的项目、任务、会话、输入与审批界面。无需第三台电脑作网关。目标电脑须运行 Fen Jue 窗口及其 Host。后续支持 iOS，首版仅验收 Android。

完成标准：真实 Android 与 Mac/Windows 目标完成配对，读取项目和历史任务、发送输入、处理审批；切网及前后台恢复后状态收敛；撤销立即断开且不能重新连接。只加载现有官方网页不算完成。

## 路线选择

采用 Flutter 原生连接 + 内嵌 WebView。纯 Flutter 会重复实现现有 React 会话界面及 RPC；单纯 WebView 加自建 Relay V2 仍需要另一套账号认证/设备服务。混合方案复用配对身份与中继，保留 Web UI 和既有 replayable 客户端。

现有 Kotlin packages/android 保留为历史独立入口，Flutter工程位于 apps/fenjue-mobile（不加入 pnpm workspace）。Android 应用使用独立 applicationId，避免覆盖旧包。工具源码范围已在架构策略登记；Dart由Flutter analyze和运行时验收管理。

## 所有者与边界

- Flutter connection manager：设备身份、配对目录、连接 generation、传输与生命周期的唯一所有者；私钥存操作系统安全存储，不进入 JavaScript。
- Web：现有 RPC 客户端、replayable 恢复、页面导航和未提交草稿。已接受命令只归目标 runtime CommandInbox。
- 桌面 Main：鉴权、配对批准、连接调度和 attachment 创建。
- 目标 Host/CLI：项目、任务、配置、会话、owner/lease 与业务快照。
- 中枢殿：公钥/配对关系、在线路由、密文字节转发。无任务、会话或快照存储。

```mermaid
sequenceDiagram
  participant F as Flutter
  participant W as 内嵌Web
  participant R as 中枢殿
  participant D as 目标桌面Main
  participant H as 目标Host/CLI
  F->>R: 配对申请（一次性令牌、设备签名）
  R->>D: 转交申请
  D->>D: 用户批准、持久化配对
  D-->>F: 返回目标公钥身份
  F->>R: 打开目标字节流
  R->>D: 转交加密握手与帧
  D->>H: 受限手机attachment
  F-->>W: 当前generation传输就绪
  W->>H: bootstrap/bridge/快照/订阅（经原生传输）
  W->>H: 输入 → CommandInbox admission
  Note over F,H: 断线废弃旧generation，重认证、重建attachment、snapshot/gap恢复
```

## 协议设计与实现边界

复用现有 Ed25519 设备签名、X25519 临时交换、HKDF 与 AES-GCM 帧及计数器规则；须用桌面实现生成固定互操作向量验证 Dart。新配对使用持久ZP3邀请码，兼容仍有效的旧ZP2短期码；明确批准和撤销，不引入自动信任。手机只作控制端，无需提供桌面入站监听。

当前配对 attachment 默认 desktop-continuous 且信任控制端 Host 转发。手机不具备该 Host，必须新增经握手认证的客户端能力协商，服务端按受支持类型选择 terminal-client 与 web-remote-replayable，不能直接给予手机 trusted-host-relay。旧桌面握手与continuous行为兼容；声明客户端类型不构成权限提升依据。握手签名需绑定协商字段，拒绝降级和篡改。

Web transport 新增 native adapter，保留 Relay V2 浏览器入口；依赖注入选择 transport。复用 bootstrap、workspace bridge 和 acknowledged RPC 的现有上层契约。目标 Main 在手机配对流上复用现有 web attachment 编排，避免另建任务服务。配对流需要明确版本/消息类别，旧版明确不支持而非超时回退。

JS Bridge v1 只允许 connect/disconnect/send 与 ready/frame/closed/error 事件，使用严格运行时校验、版本、generation、requestId、帧大小上限和背压。旧generation事件一律丢弃。Web资产本地打包，禁止任意远程页面获得Bridge；外链交给系统浏览器。大帧与突发消息验证后再确定桥传输方式，不通过逐chunk无界evaluateJavascript实现。

原生只转发帧，不维护第二份RPC ACK、任务快照或已接受队列。新连接不重用旧密码学counter；未知是否接受的输入不自动重发，按现有请求关联和快照恢复确认。

## 移动生命周期与安全

连接地址：局域网地址是候选不是事实。`PairedDeviceStore` 的记录带 `lanCandidates`（按最近排序，最多 8 条；局域网配对成功写入初值，兼写 `lanEndpoint`）。会话每次连接或重连读取 Android 当前非 VPN 的 Wi-Fi/以太网 IPv4 前缀，同网段候选优先，两组各自保持原序，前缀不可用时按原序逐个尝试，排序不写回设备记录，每个候选用「1.5 秒内完成握手」判据，局域网总预算 3 秒，候选举尽或超预算转 P2P，不可用再走中继。握手完成后目标端发来 `paired-device-session-endpoints`，原生层（`session_page.dart`）拦截并只更新该记录的地址字段（`PairedDeviceStore.refreshLanCandidates`），不转给 WebView。候选表在 `lan_candidates.dart`，按序尝试在 `lan_dial.dart`。手机端的 mDNS 发现见下节。规则见 docs/paired-devices/README.md §4。
Android前台恢复先判断当前transport代际，必要时重建并恢复Web订阅。远程会话期间由 `RemoteSessionPage` 持有前台服务的启停边界：进入页面时先请求启动 `SessionKeepAliveService`，随后初始化本地 WebView 和会话连接；页面释放时关闭连接并停止服务。切后台或恢复前台不启停服务，恢复仍由现有加密流心跳判断代际与连接状态，不能重复提交命令。服务启动失败只记录诊断日志，不阻断前台会话。手机撤销、桌面撤销、App清数据/重装需要重新配对。

### 会话期 Android 前台服务

- `SessionKeepAliveService` 是 Android 原生适配层，只将当前应用进程提升为 `connectedDevice` 类型前台服务并展示低重要级持续通知；它不创建 FlutterEngine、WebView、第二条连接或业务状态。
- 只有 `RemoteSessionPage` 是服务启停的调用方。FlutterEngine 内的 MethodChannel 将 `start` / `stop` 转给 Android；服务启动/停止请求按同一主线程顺序处理，重复 `start` 保持服务运行，`stop` 停止当前服务实例。
- Android Manifest 声明 `FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_CONNECTED_DEVICE` 和 `foregroundServiceType="connectedDevice"`。该类型的使用依据是会话维持到外部桌面设备的网络连接；现有 `CHANGE_WIFI_MULTICAST_STATE` 满足 Android 14+ connectedDevice 的权限前置条件之一。服务在 `onStartCommand` 立即调用 `startForeground`，随后返回 `START_NOT_STICKY`；不申请 WakeLock，不在进程回收后自动重启。
- Android 12+ 不允许任意从后台启动前台服务，因此启动只发生在用户已打开的前台会话页。Android 13+ 通知权限被拒时，服务仍可启动，但通知展示遵循系统规则，用户可在系统任务管理器查看活动服务。厂商策略、用户强停、系统回收或断网仍可能终止连接；前台服务不等于永久在线保证。
- 连接与心跳的唯一所有者仍是 Flutter 会话链路（`RemoteSessionPage` / `encrypted_stream.dart`）。FGS 只改善后台进程和网络优先级，不修改传输协议、心跳频率、重连判据或命令恢复规则。
- 验收要求：真实设备确认会话期前台服务可见；亮屏后台和熄屏等待后返回，核对应用 PID、桌面 session 与连接代际，并检查桌面端没有因 socket 关闭而重新 attachment；退出会话后服务停止；快速进入并退出页面后不得遗留服务。测试记录须注明 Android 版本和通知权限状态。

生产用WSS/TLS；手机中继地址由源码内置，配对页不提供地址配置，不读取旧偏好中的relayUrl，也不依赖构建参数注入。新安装及已有LAN配对升级后均使用同一内置公网中继。桌面凭据不下发；能力按手机attachment白名单裁决。模型等配置写入须明确目标设备，不能落到控制端本机。

## 施工顺序与验收

1. 工具链与契约：架构基线、受控上下文、Flutter/Android SDK检查；先维护协议spec和运行时验收脚本。
2. 互操作：Dart密码学、帧编解码、relay挑战与配对；固定向量和真实loopback桌面握手。
3. 桌面适配：手机能力协商、受限replayable attachment、旧桌面兼容与撤销。
4. Web适配：类型化native transport、bootstrap和RPC复用、资产独立构建；真实WebView验证桥接和背压。
5. Flutter产品：设备列表、配对码/扫码、状态、进入会话、返回与错误处理；深浅主题与中文优先。
6. 验证并出包：Android analyze/build，仓库typecheck/lint/architecture；Mac与Windows目标，LAN/relay，拒绝/过期/重复/撤销，前后台/切网/中继重启，旧消息隔离、双端同时使用和输入幂等。产物及构建缓存放外置盘。报告真实完成与未验证项。

## 风险与决策点

最大风险是手机与现有配对Host信任语义不同，必须通过桌面手机attachment适配解决。其次是WebView桥吞吐、静态资源闭包及Dart与Node密码学互操作。先以真实最小业务闭环消除风险，再完善界面。桌面现有同设备单控制端限制需实测并在手机/桌面并发需求下明确版本化扩展，不能无声踢掉已有桌面控制连接。

## 当前证据

packages/android是Kotlin/Compose WebView壳；配对协议位于packages/shared/src/paired-devices，桌面实现位于packages/desktop/src/shared/paired-devices；网页远控见docs/web-remote-control/web-remote-control-architecture.md。Flutter实现与验收见顶部矩阵；模拟器结果不代表真机验收通过。

## Android 平台声明扩展

配对身份、申请、记录与relay auth 的 platform 增加 android，所有位置使用同一schema。
它仅用于设备展示，不决定 attachment 权限或角色。旧版桌面strict schema会拒绝手机申请，
首版要求升级支持Android契约的桌面；不伪装linux。验收：Android申请签名原文含android、
目录读写可保留该平台，未知平台继续拒绝，三种旧桌面平台不变。

## 配对页交互验收场景

首次打开显示设备名称、统一配对码输入和配对按钮；中继地址固定内置。仅有效码可发配对请求，仍由目标电脑逐次批准。
点击后按钮禁用，显示等待桌面批准；拒绝、过期、网络失败各结束本次申请，不能自动重复发送。
批准后先安全落库再刷新列表。关闭页面释放连接，迟到结果不能刷新已卸载页面。
读取目录失败显示错误，不用空列表覆盖损坏数据。此页首版接线期间不提供虚假的任务进入按钮。

## 施工验证记录（2026-12-02）

- Flutter analyze：配对入口与协议代码通过（后续新增代码需重跑）。
- dart run tool/verify_crypto.dart：Dart双向会话、重放拒绝、伪造签名拒绝、逐字节拆帧通过。
- pnpm exec tsx apps/fenjue-mobile/tool/verify_node_interop.mts：直接导入桌面deviceSessionCrypto.ts，与Dart子进程互换hello、验证Ed25519签名、X25519/HKDF派生、AES-GCM中文双向解密通过。仅用临时测试密钥。
- 仓库typecheck通过；lint 0 errors / 1466 warnings；architecture changed 0 violations（以上覆盖当时修改，非最终验收）。
- 未完成：手机attachment、WebView业务桥、真机配对/恢复、Android APK。不得以协议探针代替最终业务验收。

传输资源边界：单流待消费数据上限32 MiB，超出关闭该流且不缓存业务状态；消费后释放计数。
配对记录读取/保存都核对SPKI公钥SHA-256前16字节与deviceId一致，损坏记录不得静默覆盖。

## 局域网发现（Android NSD）

电脑用 `_fenjue-paired._tcp` 广播自己的直连端口（TXT 带 `id`、`name`、`v`、`product`）。手机用系统 `NsdManager` 浏览同一服务类型，把结果写进候选表，作为配对码与地址通告之外的第三个地址来源。

- 原生侧 `LanDiscoveryChannel.kt`（原生 Kotlin，不引入插件）：`EventChannel` `dev.fenjue.mobile/lan_discovery`，Dart 开始监听即发现、取消即停；在 `MainActivity` 里与 updates 通道并列注册。版本分支、解析方式、组播锁与权限见配对规格 §7.1「手机端发现」。
- Dart 侧 `lib/paired/lan_discovery.dart`：`parseDiscoveredService` 校验每条事件（设备 ID 32 位十六进制、`product` 为 `fenjue`、端口合法、`hosts` 只留 IPv4 字面量），`discoveryRefresh` 复用候选表合并规则并在顺序没变化时返回 null。
- `PairingPage` 持有监听：有配对记录且应用在前台时开始，`paused` 停、`resumed` 起、`dispose` 停。事件里的设备 ID 不在配对记录里则丢弃；否则更新内存里的记录（进入会话页时用的是最新候选）并调 `PairedDeviceStore.refreshLanCandidates`。
- 发现只是候选，可用与否仍由 1.5 秒握手证明；发现失败只记日志，不改界面与流程，地址通告继续兜底。
- 权限：`ACCESS_NETWORK_STATE`（限定 Wi-Fi/以太网发现需要）、`CHANGE_WIFI_MULTICAST_STATE`（Android 12 及以下组播锁需要），均为普通权限。

## 连接方式的展示

- 会话页在设备签名 hello 完成后把本次承载（`lan` / `p2p` / `relay`）经 `onTransport` 回调交给设备列表页：`dialLanCandidates` 返回非空是局域网，P2P DataChannel 加设备签名会话成功是 P2P，最后一次 relay 分支是中继。
- 设备列表页在**内存**里记每台设备最近一次会话的承载，不写入设备记录。列表项右端显示图标并带无障碍说明，副标题带文字（手机没有悬停）：会话进行中正常显示；退出会话后保留并变淡，表示「上一次连接」。本次进程内没有连过的设备不显示。
- 图标与桌面端同形：LAN 两节点直线，P2P 两节点交叉弧线，relay 中间是转发节点。它是「方式」不是「状态」，不用成功/警告色。

## 手机握手 v2 线协议

保留现有v1 hello只用于已有桌面Host互联。手机v2 hello为严格对象：protocolVersion=2、
clientKind=mobile、deviceId、peerDeviceId、ephemeralPublicKey（SPKI base64）、signature。
签名原文固定六行：zcode-paired-device/hello/v2、mobile、deviceId、peerDeviceId、
ephemeralPublicKey、web-remote-replayable。目标端只有验证该签名并确认目录内公钥后才能调度手机attachment。
桌面回复同版hello并绑定相同clientKind/mobile投递约定，禁止跨版本完成握手或降级为v1。
平台android只是声明；v2并不授予trusted-host-relay。手机数据承载现有Web app payload，
由Main复用bootstrap/workspace bridge调度，而非把app payload直接交给Host RPC端口。
验收需篡改clientKind/投递约定/版本导致验签失败，旧v1桌面互通继续通过。

## Main 业务调度复用的生命周期边界

当前webRemoteControlManager按windowId保存单个运行时，官方JWT/endpoint变更可终止其运行时。
配对手机接入不能直接覆盖该运行时或伪造官方登录。需要将已鉴权运行时的业务调度入口与
Relay V2 admission分离：配对会话由deviceId+连接代际拥有，关闭仅清理其bridge/attachment；
官方退出与token刷新只影响Relay V2会话。窗口工作区列表/远端会话变化需投递到两类运行时，
窗口关闭统一释放。两类客户端共享Host/runtime事实源，不共享连接身份或ACK缓冲。
施工时优先抽出既有routePayload及bridge生命周期的会话工厂，再分别装配两种admission，
禁止复制一份bootstrap/任务业务。验收并发打开官方Web与配对手机、退出官方账号、撤销手机、
关闭窗口及远端workspace替换时的影响范围。

手机v2互操作探针已验证clientKind篡改、版本降级、目标身份替换、伪造签名均拒绝。
Flutter实际加密连接已选择v2；目标Main尚未接入时会明确握手失败，不回落桌面v1。

接入实现接口：manager实例配置admissionMode=paired-device时，只允许内部认证会话入口，
不执行官方账号恢复或退出处理。每个配对会话使用独立manager实例及attachment registry，
共享的仅是依赖注入的目标Host服务。入口接收已验签stream的transport，返回acceptPayload/dispose；
接收端先严格校验Web app payload。调用者负责签名与配对目录验证，页面不能调用此入口。

入站手机适配：acceptor验签v2后调用受注入的onMobileSession({deviceId,sessionId,send})，
返回acceptPayload/dispose；未装配手机业务端口则立即拒绝。不为手机创建desktop-continuous端口。
手机连接集合与旧桌面active槽分离，手机建立不能替换桌面控制连接；stop统一释放全部。

Web原生transport适配器使用注入端口（post/subscribe），不直接调用window原生对象。
消息带version=1和generation；ready/frame/closed由Flutter发送，connect/send/disconnect由Web发送。
只有当前generation的ready之后允许发送，closed立即降级；恢复请求生成新generation并等待ready。
payload通过既有schema校验，按UTF-8字节限制物理帧大小。页面dispose撤销订阅且拒绝迟到事件。

撤销事件必须同时关闭目标设备现存入站连接（含LAN与手机v2），不能仅删除目录等待下一次握手。
本机删除设备与relay revoked均调用acceptor.disconnectDevice；其它设备和桌面控制连接不受影响。

入站解码串行化：字节帧回调不能并发await attachPeer；同一连接所有帧在有界32MiB队列内串行处理。
握手先完成并发布peer，后续业务帧才能解密/调度。超过上限关闭连接。回归需同一TCP chunk含hello与首帧。

Android首包：flutter build apk --debug成功，API28模拟器安装成功、MainActivity启动且配对页可见。
首包用于启动验证，Web资源后续有更新，不能当作最终候选。证据与首包存外置盘忽略产物目录。
尚未完成端到端业务及最终构建门禁。

联调准备：外置盘隔离桌面开发实例已启动，Window Host与RPC服务就绪；使用独立47319端口，
没有复用已发布桌面的旧协议或用户业务数据。当前源码全仓typecheck通过，仍需完成最新修改后门禁。

真实隔离桌面验收：verify_desktop_session.mts已通过Android平台临时身份配对批准、
手机v2验签与端到端加密bootstrap响应，探针结束移除临时配对。首次失败原因是隔离窗口
仍在欢迎页尚未发布工作区；通过现有API key模式的“暂时跳过”后通过，无需新增登录绕过。
本结果使用Node手机协议探针，尚不证明Android WebView任务页或中继端到端验收。

配对码输入提供清空按钮：清空完整多行内容，保留设备名称；配对等待期间禁用。
验收重输不得混入原码残留，清空不产生网络申请或修改已配对目录。

WebView兼容性：实际API28模拟器WebView66对可选链及现代bundle报SyntaxError，无法启动页面。
手机端在加载资产前检查WebView UA，Chromium主版本低于111时显示更新Android System WebView的提示。
不通过降低加密或绕过页面安全策略兼容旧内核；Android版本与WebView版本分别验收。

手机收到relay revoked必须持久化移除目标配对，关闭当前流并返回永久失效事件；Web不得继续退避重连。
资源打包先删除本工程生成的旧assets/web目录，避免旧hash chunk残留进入APK。

扫码接受结构有效的持久ZP3二维码与仍未过期的旧ZP2二维码，填回输入框后由用户点击配对；不自动发送申请。
拒绝相机权限显示说明并保留返回/粘贴路径。扫描退出释放相机，重复识别只返回一次。

扫码页提供“从相册选择二维码”。单次选取一张图片，复用 `mobile_scanner` 的静态图片分析与现有
`PairingCode.parse` 校验；只接受一张图中唯一的有效ZP3码或未过期ZP2码。识别成功后将原始码返回配对页
输入框，由用户手动点“配对电脑”，不得自动发起配对申请。取消选图不报错并恢复相机；无码、无效码、
过期码或图片含多个有效配对码时留在扫码页显示可操作提示，并恢复相机。相册选择及解析期间暂停
相机，页面退出时释放相机；异步选图结果若页面已退出则丢弃。

```mermaid
sequenceDiagram
  participant U as 用户
  participant S as 扫码页（相机/临时识别状态唯一所有者）
  participant P as 系统相册选择器
  participant C as 配对页（配对码输入框唯一所有者）
  participant R as 配对服务
  U->>S: 点“从相册选择二维码”
  S->>S: 暂停相机
  S->>P: 请求选取一张图片
  P-->>S: 图片路径或取消
  alt 选中图片
    S->>S: 静态识别并校验唯一有效ZP3或未过期ZP2码
    S-->>C: 成功则返回配对码，失败则留页提示并恢复相机
    U->>C: 手动点“配对电脑”
    C->>R: 发起一次配对申请
  else 取消或扫码页已退出
    S->>S: 安静恢复相机或丢弃迟到结果
  end
```

验收：真机相册选真实有效桌面二维码后，配对码字段与桌面原码 SHA-256 一致且没有网络配对申请；
取消选图后相机仍可扫码；无效图片提示后仍能继续扫码。维护 `tool/verify_android_gallery_scan.mjs`
作为可重复运行的设备验收入口，允许用户在系统相册中完成实际图片选择。

内嵌Web的“切换设备”返回Flutter设备列表，关闭当前连接；不得转入官方账号设备列表。
原生桥leave消息仅执行页面返回，不修改配对目录。普通Web入口保留既有账号导航。

连接偏好存系统安全存储（独立于配对目录）：仅保存本机显示名，旧记录中的中继地址不再参与连接，
重启恢复已保存名称；中继始终使用源码内置地址。无网络操作的初始化期间禁止发起配对；
保存失败不显示配对成功。配对码和一次性令牌不随偏好持久化。

WebView桥两个方向均串行且限制待处理UTF-8消息为32MiB；超限关闭本代连接并显示错误。
原生发送/接收不并发调用平台evaluateJavaScript，释放页面后不继续投递排队事件。

Android设备身份不参与系统云备份/设备迁移。禁用应用备份，避免恢复配对目录而缺少原设备密钥导致身份分裂。
更换手机/清数据必须重新配对；原设备撤销由桌面目录管理。

原生JS通道额外绑定每个WebView启动的随机桥接能力（64位hex），只有内嵌顶层页面持有；
来自不持有能力的iframe或其它页面的postMessage全部拒绝。该能力只驻留会话内存与本地启动URL，
不写目录/偏好/日志，不等同于设备私钥。离开页面即失效。

Android设备E2E入口：integration_test/paired_remote_e2e.dart，运行于真实模拟器/设备，
通过Flutter控件输入临时ZP2码、请求真实桌面批准、安全落库、点击设备、等待WebView出现新建任务。
它不是App业务单测；不mock密钥、网络、桌面服务或Web页面。临时码通过外置盘私有define文件注入测试构建。

前后台恢复规则（2026-12-20 改）：回到resumed后**不关闭连接**，与「移动生命周期与安全」一节的
「先判断当前transport代际，必要时重建」对齐。连接是否失效交给原生心跳判定：`EncryptedDeviceStream`
每10秒发ping，有未应答的ping且20秒未收到字节即失联，关闭后向当前Web generation发出closed，
由既有Web transport创建新generation并恢复业务订阅（≤30秒）。切回前台时调用
`EncryptedDeviceStream.onForeground()`：无待应答ping则立即发一个，有待应答ping则保留它、
只把计时起点刷新到当前——pong的nonce与待应答ping不一致会被判为非法应答而关闭连接，
清掉重发会让后台前那个ping迟到的pong把活着的连接判死。
连接只在网页发出leave（切换设备/返回）与页面释放（dispose）时由Flutter主动关闭。
Flutter不重新发送输入。inactive（权限/临时系统面板）不单独断线。页面释放后不得投递。
进后台不承诺永久在线：系统省电若断开连接，走上述closed恢复路径。
E2E在前后台序列后断言没有新的closed/ready、页面仍在任务首页；断网与单向丢包场景仍须观察closed后重连。

历史（2026-12-20 之前）：回到resumed后在原生命令串行队列内关闭旧连接并发出closed，
E2E观察重新ready。Mac日志显示该规则下手机链路每次切回前台都重连（当日14次连接、13次
socket-closed）。

最新验证：Android API36 / WebView133模拟器与隔离Mac桌面E2E通过真实配对、
打开任务首页、按inactive→hidden→paused→hidden→inactive→resumed序列恢复，
观察新ready并再次加载任务首页（71秒，全部通过）。这是生命周期回调验证，
未覆盖操作系统杀进程、真实切网或WSS中继。测试结束移除桌面临时配对并删除私有define文件。
最新全仓typecheck通过；lint 0错误/1466警告；architecture changed 0违规；Flutter analyze无问题；
Node↔Dart手机v2加密互操作通过。任务发送/审批、真机和Windows验收仍未完成。

任务发送验收：隔离Mac使用仓库已有upstream replay server与正式PersonalProviderConfigRepository，
仅把模型上游替换为本地合成响应；不mock手机RPC/Host/CLI。Android页面创建任务，
输入唯一E2E_FENJUE_MOBILE_SEND标记并发送，页面必须出现E2E_FENJUE_MOBILE_REPLY。
回放capture中应记录一次对应主请求；测试结束恢复原provider配置，禁止写入用户生产目录。
审批另设工具响应及可观察副作用，不能以文本回复通过替代审批验收。

审批验收使用合成Write工具写入隔离provider/approved.txt：手机必须看到需要权限列表，
批准前经只读测试探针确认文件不存在；手机点击允许后确认文件内容与最终响应。
测试探针仅监听Mac loopback，供Android模拟器验收，不进入App发行入口。

任务发送首轮已通过（144秒）：Android通过WebView输入与点击发送，真实Host/CLI请求
本地Anthropic兼容回放器，页面出现E2E_FENJUE_MOBILE_REPLY。capture中mobile-send仅一次且HTTP200。
该轮夹具缺少标题响应，出现5次标题HTTP500重试；已补充标题夹具，不能把标题重试归因于手机重复发送。
Windows当前通过既有隧道SSH可达，旧LAN地址超时；尚未进行Windows目标远控业务验收。

最新业务验收通过（183秒）：真实Android模拟器与隔离Mac桌面，配对→首页→生命周期恢复→
新建任务→输入发送→响应→Write权限卡片→批准前文件不存在→点击允许→
写入预期文件→最终响应。capture共4条HTTP200：mobile-send、mobile-title、mobile-approval-tool、
mobile-approval-final。没有主输入重复发送。模型响应为合成夹具；Host、CLI、文件执行和手机RPC均真实。
证据保存在外置盘artifacts/android-send-approval-e2e-2026-12-02.log及对应capture.json。
测试只读文件状态探针不进入正式App。工具审批不再列为缺失项，撤销、真实切网、WSS和Windows仍待验收。

撤销专用E2E：Android真实配对并进入首页后，由隔离桌面移除本次设备。
手机必须结束远控、明确提示重新配对，返回设备页时不保留该目标；普通断网不能误删配对。
测试驱动端口仅绑定loopback，随机令牌限制操作，且目标固定为本次批准的临时设备。

局域网撤销通知设计：先持久化删除配对目录，再失效该设备的入站admission epoch与attachment。
已认证手机流在原AEAD数据通道发送严格控制对象
`{zcode_type:"paired-device-session-revoked"}`后结束流。它不是Host业务payload，
不会传给Web RPC；只能由已验证目标会话产生，沿用counter防重放。Flutter先禁止发送和重连，
移除安全存储目标，再通知Web永久closed。普通EOF仍按网络故障处理，不删除目录。
EOF必须等待已收到的解密队列排空，避免最后一帧撤销通知被关闭事件抢先丢弃。
撤销期间已开始但尚未完成的异步attachment按admission epoch拒绝，不能在目录删除后迟到发布。

```mermaid
sequenceDiagram
  participant M as 桌面Main
  participant S as 配对目录
  participant A as 入站Acceptor
  participant F as Flutter
  participant W as Web
  M->>S: 持久化删除配对
  S-->>M: 完成
  M->>A: disconnectDevice / admission epoch递增
  A->>A: 停止业务路由，废弃在途attachment
  A->>F: 当前会话AEAD撤销控制帧，随后end
  F->>F: 禁止新发送与重连，删除安全目录目标
  F->>W: 当前generation closed(revoked)
  W->>W: dispose，不再退避重连
  Note over A,F: 普通EOF无此认证控制帧，保持配对并走恢复
```

在线LAN撤销验收通过（48秒）：Android从真实配对进入首页，隔离桌面删除该目标，
手机显示“电脑已撤销配对，请返回重新配对”，返回后设备列表无目标。
verify_desktop_session同时验证加密撤销控制帧及保留旧私钥仍无法重新握手。
原用例在旧Main上等待撤销提示超时；修复后串行重跑通过。
协议探针和Android E2E必须串行，前者生成新码会使后者尚未使用的码失效。
另一次新Main启动仍处于欢迎页，探针明确workspaceUnavailable；通过产品现有API key“暂时跳过”发布工作区后通过。
Windows验证目录存在独立未提交改动，后续不得覆盖该工作区；应使用隔离构建快照验收。

网络故障专用E2E：仅在本次Android模拟器userdebug镜像内，用独立iptables链丢弃目标47319
端口的双向TCP包，保留ADB和测试驱动端口。先证明同一目标Socket原本可达、阻断后新Socket超时，
再检查页面45秒内报告连接关闭，解除规则后新generation ready并回到任务首页。
普通网络故障不能删除配对。finally必须清理本次链；该用例不等于真实Wi-Fi/蜂窝切换验收。

静默丢包基线失败已确认：真实TCP被DROP后45秒没有closed事件，旧ready仍有效。
原因是原生加密流只订阅Socket错误/EOF，空闲连接没有存活探测；不是任务同步超时。
新增手机v2保活控制对象：`paired-device-session-ping` / `paired-device-session-pong`，
都在现有AEAD数据帧中携带32位小写hex nonce，严格拒绝额外字段。
Flutter EncryptedDeviceStream是唯一计时所有者，每10秒最多发起一枚未完成ping；
pending超过20秒且20秒未收到任何底层字节则终止该流，避免正在传输的大帧被误判静默失联。
Pong必须匹配当前nonce；它不进入Web业务RPC，不拥有ACK/任务重试。
Main在验签后的手机流直接回Pong，不读取Host快照。关闭流清理计时器；桌面v1不增加心跳。
同一连接代际的error和done只发布一次closed，防止单次网络故障重复驱动退避与恢复。

```mermaid
sequenceDiagram
  participant F as Flutter加密流
  participant M as 桌面Main入站
  participant W as Web transport
  F->>M: AEAD ping(nonce)，最多一枚在途
  M-->>F: AEAD pong(相同nonce)
  Note over F,M: 实际丢包时没有pong，且底层字节静默
  F->>F: 单调时钟判定失联，释放旧流/计时器
  F->>W: 当前generation closed
  W->>F: 按既有退避创建新generation
  Note over F,W: 不移除配对，不重复发送已接受输入
```

网络恢复验收通过（91秒）：Android模拟器内核实际DROP目标端口双向TCP包，新Socket确认不可达；
心跳使旧代际closed，解除规则后新ready与任务首页均恢复；每代closed仅一次且设备目录保留。
结束已确认本次iptables链清理。证据artifacts/android-network-heartbeat-2026-12-02.log。
这只证明静默丢包下的空闲连接恢复，不代表运行中输入对账、真实Wi-Fi/蜂窝或长时稳定性完成。

中继TLS调研更新：Let's Encrypt官方已公开支持IP证书，可用Certbot>=5.4 webroot + shortlived，
无需等待新增域名。证书约160小时，必须自动续期及成功后nginx校验/重载。
当前仅核实技术可行性与中枢殿80端口现状，尚未签发或更改服务器。
依据：https://letsencrypt.org/2026/03/11/shorter-certs-certbot.html 。

恢复时首启检测取消规则：useSettingsSync拥有本地引导UI状态，Host只拥有handled/discovery事实。
RPC ChannelClient.dispose产生的ConnectionClosed表示旧连接取消，不是“发现需迁移”。
自动首启getFirstRunPromptState或detect遇到该错误时保持关闭、不写handled、不显示失败向导；
只有当前请求代次可更新本地状态。用户主动打开的manual流程仍保留错误展示，其他错误行为不变。
WSS E2E已复现：恢复后首启旧RPC取消，弹出迁移对话框遮挡新任务；必须修复，不能在测试中跳过遮罩点击。

```mermaid
sequenceDiagram
  participant H as 首启检测hook
  participant O as 旧RPC连接
  participant N as 新RPC连接
  H->>O: 自动读取首启状态
  O-->>H: 恢复时dispose，ConnectionClosed
  H->>H: 当前请求取消，保持引导关闭，不写Host handled
  N-->>H: 新服务绑定，沿既有effect重新读取
  Note over H,N: manual打开仍显示真实错误；不另建重试计时器
```

## Windows恢复与导航回归（定位中）

2026-12-02隔离Windows首次WSS任务用例在新建草稿前失败。目标日志确认恢复后先attach草稿目录，55ms后又attach默认目录；最终没有composer，上游无任务请求。尚需区分恢复与主动导航的请求先后，不能据此归因Windows路径或增加等待。E2E只记录bridge open的generation、恢复标记、工作区和项目类别，不记录桥密钥或配对令牌。

### 已确认根因与修复合同

发送端记录确认：恢复后用户新建发出generation2/project=true，紧接着旧恢复发出generation3/project=false，两者均带旧recoveryId；最终Root回到default。问题属于Web接入协调器的导航与恢复竞争，不能归因Windows路径。

Web协调器是导航意图代际的唯一所有者：用户发起bridge open先推进导航代际并结束旧recoveryId；自动bootstrap/recovery捕获导航代际，在异步版本读取后再次校验。旧恢复失效后不打开bridge、不渲染Root、不安排重试。在途bridge切换由既有bridge generation/abort管控，旧active协议失效不得启动第二个恢复owner；实际传输故障仍由当前请求的既有重连机制处理。任务admission与Host状态不变。

```mermaid
sequenceDiagram
  participant U as 用户
  participant W as Web协调器
  participant R as 旧恢复
  participant H as Host attachment
  R->>W: 捕获导航代际N，等待版本/bootstrap
  U->>W: 新建任务
  W->>W: 导航代际N+1，清除旧recoveryId
  W->>H: 新草稿bridge（bridge generation仍校验）
  R-->>W: 旧bootstrap返回N
  W->>W: N不等于N+1，丢弃且不重试
  H-->>W: 草稿bridge ready
  W-->>U: 显示新任务输入框
```

回归沿用Android WSS恢复后立即点击新建、输入、审批的真实Windows用例；不得新增等待绕过竞争。另复验Mac WSS及撤销，完成后更新矩阵。

Windows回归进展：导航代际修复后原严格用例177秒通过。bridge trace仅generation2/project=true/recovery=false，未再被default恢复覆盖；实际目标文件内容与最终响应均确认。最终源新增失败释放在途标记及paired事件单owner约束，随后复验撤销、Mac任务及静默丢包恢复，不将中间构建等同最终候选。

最终候选补充：Android模拟器→隔离Mac经公网WSS的同一严格用例213秒通过，含“旧恢复不得覆盖主动导航”断言；4条上游响应均200，文件写入与最终响应确认。Windows WSS在线撤销最终代码82秒通过。两端验收夹具配置均已恢复，Windows临时实例与转发已停止。

已知体验限制：生命周期恢复期间偶尔仍出现旧ChannelClient的ConnectionClosed短暂提示；最终连接、导航及任务业务已通过，尚不能据此声称所有取消提示均已清理。扫码/摄像头权限、真实手机和真实Wi-Fi/蜂窝切换仍需实机证据。

普通候选包：fenjue-mobile-0.1.0-android-debug.apk，applicationId dev.fenjue.fenjue_mobile，versionName0.1.0/versionCode1，minSdk24/targetSdk36。SHA256：`4f460d2dec6c88114c74f16013a49b9d887e130ba61cbffcff34d0de84062a70`。已安装并启动普通main入口，无需测试配对码。仅调试签名，须配套本次桌面手机v2代码；不代表已发布新版桌面或正式手机发行。

## 普通APK进程回收验收

使用非integration入口的普通APK：经真实桌面批准添加临时设备，打开任务首页；Android am force-stop后确认旧进程不存在，重新启动应保留安全目录，点击原设备应重新握手并打开任务首页。不得以安装测试APK重新配对替代此场景。最后从桌面撤销临时身份并确认目录清理。当前先在API36模拟器执行，仍不代表真机系统回收。

## 内嵌Web持久化origin验收

Web的未提交草稿由现有composerDraftStore/localStorage持有，设备作用域沿用mobile:<targetDeviceId>。会话页退出并再次打开时，资产origin必须稳定，且原localStorage可读；否则安全目录虽保留，Web草稿持久化会被随机端口隔离。新增Android实际WebView回归：写入仅用于验收的存储标记、返回原生设备页、重新打开同一目标，校验origin与标记保持。先复现随机端口行为，未确认前不修改资产加载方案。

普通APK进程回收（API36模拟器）：使用每次新导出的uiautomator层级，完整配对码逐字核验；确认force-stop后旧进程消失，冷启动目录保留，重新点击原目标并完成握手/任务首页，随后桌面撤销并清理目录，完整探针退出0。证据android-normal-process-restart-verified-2026-12-02.log。前几次驱动失败与旧XML均不作通过证据；尚不代表真机系统回收。

### 已复现的origin缺陷与修复合同

严格新控制器E2E失败：同一目标先后使用http://127.0.0.1:40497与:36297。原pageBack后立即读取仍在退出动画中的旧控制器会假通过，该证据已排除；回归先等待旧Widget卸载并确认controller不同。

静态资产服务改由Flutter进程唯一所有者启动一次，固定loopback IPv4端口52347；会话页不再拥有/关闭服务器。每个目标使用`http://<deviceId>.localhost:52347`，同设备重开与进程恢复origin稳定，不同设备host不同；现有composer的mobile:<deviceId>作用域继续保留。Chromium的[本地主机解析契约](https://chromium.googlesource.com/chromium/src/+/HEAD/net/dns/host_resolver_manager.h)包含vhost.localhost等loopback名称，仍需真实Android WebView验证。

仅本地只读资产经HTTP；Android明文许可只扩大到localhost子域，公网中继仍须WSS。服务器绑定失败不能回落随机端口或加载其他应用页面。每页桥密钥继续随机，导航只准当前目标origin；身份私钥和RPC仍在原生连接层，HTTP没有业务接口。首次启动并发共用同一Future，失败按相同flight清理后允许重试；页面关闭只释放其连接和WebView。

```mermaid
sequenceDiagram
  participant P as 会话页
  participant A as 进程资产服务
  participant W as 目标设备origin的WebView
  P->>A: 获取deviceId对应origin（共享启动flight）
  A-->>P: deviceId.localhost:52347
  P->>W: 加载资产，每页独立桥密钥
  P->>P: 页面退出，关闭连接/WebView
  Note over A: 服务仍由进程持有
  P->>A: 重开相同目标
  A-->>P: 相同origin
  W->>W: 读取原localStorage
  Note over A,W: 另一目标使用另一host，不混用存储
```

本次修复候选build2，旧随机origin数据不删除；历史调试包的随机origin草稿不宣称已迁移。通过严格存储回归及业务/恢复验证后再更新APK。

存储回归还需覆盖实际未发送草稿：在新建任务输入唯一标记，先确认现有草稿持久化写入，再退出并等待旧WebView卸载；重新进入原目标并打开新建草稿，输入框应恢复原文本，不能自动发送。origin/存储标记通过不替代实际草稿恢复证据。

Build2存储验收：严格新控制器origin/标记场景82秒通过；实际未发送草稿（输入、持久化确认、关闭、重开、文本恢复）129秒通过，期间模型上游请求0。设备专属localhost host在API36/WebView133验证可用，不同于此前随机端口；物理手机仍未验证。

Build2普通APK已生成（versionCode2），SHA256 `fb8cfa589092c5fb3bbdbfdb33ec2fe3398480c250f8c170747d4d7aab685621`。与build1调试签名证书SHA256一致，可覆盖安装；Mac完整WSS任务/审批211秒通过，模型上游4条HTTP200。普通APK回收及Windows build2业务复验进行中，不能用build1结果冒充本轮结果。

## 桌面扫码入口补齐

桌面PairedDevicesSettings继续是ownCode的唯一UI所有者，Main仍是一次性令牌唯一所有者。二维码只能由当前ownCode.code派生，不再申请另一份码；文本、复制与扫码使用同一ZP2。派生结果携带源code作关联，异步旧结果不得替换新码；码过期后隐藏二维码。保留复制入口及现有批准/一次性规则，二维码本身不自动发起配对。

验收先维护桌面UI驱动：从设置→远程设备点击已有生成按钮，检查paired-code-value与paired-code-qr；有效当前码应出现PNG，重新生成后旧图不能冒充新码。Android虚拟相机读取实际桌面生成图，返回原生输入框后其完整值摘要应与桌面码一致，且没有自动提交请求。生成图与期望摘要仅写外置盘私有临时夹具，不写日志或提交；用后清理。

入站批准控件增加pairRequestId关联的测试标记，供后续真实UI批准验收精确点击自己发起的申请，不通过角色/平台猜测或点击其他申请。

需另核实：真实UI批准手机后，桌面切换器不应把只提供控制能力的手机当成可打开工作区的Host。当前Switcher遍历全部记录补登记，应以实际运行时和明确能力证据验收，不能仅凭平台名作权限裁决。

普通APK回收探针新增真实UI批准模式，仅对本轮fresh token关联request点击允许；用于补核实目录广播与设备切换器的运行时行为，不以RPC自动批准替代UI路径。当前只是验收工具，尚未据此修改设备角色设计。

### 桌面二维码与模拟器相机

桌面UI探针已通过，二维码由当前同一配对码生成；没有另外的手机识别码。系统相机权限首次选择拒绝后，原生扫码页显示“无法使用相机，请检查相机权限，或返回粘贴配对码”；重新进入并选择While using the app后启动相机。2026-12-02 OnePlus相机先对准桌面实屏ZP3时出现“请扫描电脑生成的有效配对码”，确认相机已读到二维码但Flutter解析器只接受ZP2；更新同签名APK后再次进入扫码页，实屏码被相机直接识别，配对表单回填`ZP3-`，配对按钮仍等待用户点击。以往只使用隔离ZP2夹具的验收没有覆盖当前桌面默认的ZP3格式。

API36模拟器通过imagefile相机源读取真实桌面UI导出的PNG（不是调用onDetect或注入码），扫描后返回原生配对表单，填入码SHA256与桌面原码完全一致，未点击配对按钮。首次virtualscene测试未进入放图位置，随后imagefile初始画面裁切，均未算通过；调整模拟相机图片留白/位置后完整二维码进入画面并通过。真实手机镜头、不同光照和系统权限仍待验证。

可重复驱动：`FENJUE_E2E_QR_FIXTURE_DIR=<私有目录> node apps/fenjue-mobile/tool/verify_android_scan.mjs`。先用verify_pairing_qr.mjs导出短时PNG与哈希，再用模拟器imagefile相机载入；测试结束删除短时夹具，不归档有效配对令牌。参考[Android Emulator相机参数](https://developer.android.com/studio/run/emulator-commandline)。

最终源码复验：桌面二维码UI在Mac与Windows隔离实例均通过。最终内嵌Web资产的Mac WSS任务/审批82秒、Windows80秒通过；各4条模型请求均HTTP200。普通入口APK与测试入口区分保存，build2普通APK SHA256为`79256951f99fc6fbb94029d4561e67da42f0f932309f31549489d038aac237ec`（0.1.0+2、仅调试签名）。两端夹具已停止，原配置哈希恢复一致。

### 稳定空闲连接再执行业务的验收场景

新增仅验收模式`FENJUE_E2E_STABILITY_ONLY=1`：目标WSS配对后保持真实Android首页10分钟，观察原生closed/ready事件均无新增，页面仍在目标首页；随后执行已有生命周期恢复、新建、发送与工具审批全流程，证明空闲窗口后业务仍可用。模型上游仅在窗口后接收合成任务输入。该场景不代表物理手机、蜂窝切换或后台省电策略；通过结果必须另行记录，不以10分钟计时结束代替任务/审批成功。

控制端角色规则与验收边界见[独立方案](controller-role-proposal.md)。本轮实现后须用带签名controller身份运行v1 admission探针，并继续验证v2 bootstrap/bridge及撤销；build2保持调试预览，直到全部检查完成。

### 待施工的输入接收结果未知对账场景

现有静默丢包用例只证明失联检测与重连，不证明发送ACK丢失后不会重复执行。补充独立LAN故障场景：编辑器就绪后只丢弃来自47319隔离目标的入站包，保留手机出站；点击一次发送。须由目标合成上游捕获到主输入，证明真实CLI已接收，但手机未收到接收结果/响应；等待原生失联，再恢复入站网络并重连。

验收要求：恢复后同一任务只出现一条该用户输入和一次最终回复；主模型请求恰好一次，标题请求单独计数；不得再点击发送或生成新输入ID。Host/runtime CommandInbox仍是已接受输入的唯一所有者，Renderer只保留未确认overlay并通过现有replayable快照/ACK对账。故障驱动只修改模拟器本轮独立INPUT链，finally全部清除，不能封锁目标机器或真实用户出口。新场景通过前仍保持未验收状态。

长稳首轮的后半段发现验收驱动缺陷：合成paused后await tester.pump，再发resumed。在LiveTestWidgetsFlutterBinding中pump等待下一帧，而Scheduler在framesEnabled=false时不调度帧；前序短用例偶尔可消费既有在途帧，长空闲无在途帧时稳定停住。Dart VM现场：lifecycleName=paused、framesEnabled=false、pendingFrame存在、expectingFrame=true；原生会话\_backgrounded=true但加密流未关闭，WebView CDP仍响应并显示首页，ready计数0。不能据此判定App恢复失败。修复驱动为先完整投递生命周期序列，再在resumed后pump；首轮不计全流程通过，须重新跑十分钟及业务。

输入未知场景的故障点细化：先完成一轮普通输入，确保任务/会话已存在。验收脚本在Web原生桥边界识别同时包含sendConversationCommandV4、sendText及专用合成标记的RPC帧，临时扣住该帧（尚未交给原生）；Dart驱动插入47319专用INPUT丢包链后只放行原帧一次。不能仅按标记截住草稿写入或在建任务前断网。须确认实际DROP计数大于0、目标夹具收到专用主输入、手机没有收到结果，才算形成未知接收窗口。临时帧只留在隔离页面内存，不打印含桥能力的原文；退出/测试结束清理。测试边界持有的是尚未提交的故障夹具，不改变生产accepted队列所有者。

```mermaid
sequenceDiagram
  participant U as 用户
  participant W as Web Composer/未确认overlay
  participant F as Flutter传输与故障驱动
  participant H as Host/CLI CommandInbox
  participant M as 合成模型上游
  U->>W: 只点击一次发送
  W->>F: 原commandId的sendText帧
  Note over W,F: 仅验收夹具先扣住该帧，插入INPUT丢包后放行一次
  F->>H: 加密传输输入
  H->>H: 串行admission并持久化接受事实
  H--xW: ACK被内核丢弃
  H->>M: 专用主输入
  M-->>H: 最终响应
  F->>H: 恢复网络、重新认证、既有replayable恢复
  H-->>W: 权威快照/接受记录/响应
  W->>W: 原overlay收敛，不生成新输入ID
```

十分钟长稳复验：`android-mac-wss-idle-10min-driver-fixed.log`，10:59全流程通过。整个600秒空闲观察区间每30秒验证零closed/ready新增及首页存在，随后完成生命周期恢复、发送、工具审批。4条模型请求均HTTP200，首轮被驱动暂停等待卡住的运行不作为全流程通过。长测夹具停止后原配置SHA256恢复一致。

### 待验收：LAN失效后保持阻断并转WSS

新增`FENJUE_E2E_FAILOVER_ONLY=1`：用原ZP2完成真实LAN配对，原生使用内置WSS，隔离桌面配置同一中继。进入首页后在本次模拟器独立链持续阻断47319双向流量，先证明LAN连接不可达，再等待原生失联检测和新代际恢复；在LAN仍被阻断时完成发送与工具审批，证明不是恢复LAN后才连通。仅Root驱动finally清除规则；不改手机身份、目标设备ID、workspace identity或命令所有者，不新建手机Host/Agent。普通network-only仍恢复LAN再验重连，不能用它代替此场景。

```mermaid
sequenceDiagram
  participant A as Flutter连接所有者
  participant L as LAN目标47319
  participant R as 自建WSS
  participant H as 同一目标Host/CLI
  A->>L: 已配对加密连接
  Note over A,L: 验收驱动持续阻断LAN双向包
  A->>A: 20秒静默检测，废弃旧代际
  A->>L: 新连接尝试（必须失败）
  A->>R: 设备签名认证与同一目标流
  R->>H: 同一Host的replayable attachment
  H-->>A: bootstrap/快照恢复
  A->>H: 正常任务与审批（仍经WSS）
```

LAN→WSS诊断已确认：初始首页与第一次WSS恢复首页无迁移弹窗，后续resumed-home出现的状态为open=true、agents=null、error="ChannelClient is disposed"；Host持久化handled=true。根因不是发现了可迁移项，而是RPC释放后新call返回普通Error，既有首启取消守卫只识别ConnectionClosed。修复在ChannelClient所有默认关闭错误的构造处统一name=ConnectionClosed，保留原message及显式dispose(reason)行为；不按文案匹配、不扩大自动首启的其他错误处理、不写Host handled标记。已有Android失败场景及分阶段守卫作为回归，不恢复退役的RPC App单测。

RPC关闭错误修复回归：新内嵌Web与重启后的隔离Mac桌面共同验证，LAN持续阻断→WSS恢复→前后台恢复→发送与审批73秒通过，三阶段均无迁移向导，4条模型请求200。新代码输入未知ACK回归51秒通过，实际DROP72包，一条用户输入/一次主模型执行/一条回复，3条上游请求均200。候选build3将包含此修复，仍仅调试预览；controller角色设计待确认，不作为已修复。

Build3普通入口已验收：实际桌面允许、配对目录持久化、强停后旧进程消失、冷启动新握手打开首页、在线撤销移除目录全部通过。版本0.1.0+3，SHA256 `15bb81c1c462c87e5b5419aa6626ff638d3ab1c62d0fefd87fd793d6a18d84d3`，调试签名延续build2；旧包保留。最新Windows RPC源已上传独立验证快照并曾启动，暂停恢复后SSH句柄以网络超时结束，需先核实远端运行状态，不能据此重启或声称已复验。controller角色规则、真机与真实切网仍未完成。

## 手机内置中继验收（2026-12-03）

连接地址的唯一来源为Flutter入口中的内置WSS常量；配对目录、设备身份与连接代际仍由原有所有者管理。时序仍为：打开已配对设备 → 尝试LAN → TCP不可达 → 内置WSS鉴权 → 同一目标加密流 → 既有Host的replayable恢复；不改变desktop-continuous链路。

验收场景：新安装无需输入地址；旧偏好含空或自定义relayUrl时仍使用内置值；设备页只有名称与配对码两个输入框；既有LAN配对在蜂窝网络下回退内置WSS，不需要重新配对。沿用paired_remote_e2e的WSS与LAN失效场景，运行结果须单独记录，源码修改不代表真机已通过。

本次静态验证：flutter analyze、pnpm typecheck、pnpm lint（0 errors / 1462 warnings）、architecture:check --changed通过。E2E已同步移除地址输入步骤，尚未执行。正式签名arm64验收包0.1.5+10已从主目录构建并同签名覆盖安装，Mac与ROG-9配对保留。Wi-Fi关闭、蜂窝NR网络下Mac真实项目与任务列表及远控首页可打开；ROG-9仍显示连接中断并重连，原因未确认。已有对话恢复、发送消息及完整E2E未验收。APK未对外发布；根typecheck已重新执行并确认退出码0。

## Codex 切换补充验收（2026-12-03）

OnePlus 真机通过独立 codexvalidation 包与临时桌面目标验证；不卸载正式包、不清除个人配对。已接纳的 Codex 回合运行期间关闭 Wi-Fi（移动数据原本关闭），手机显示断线；恢复 Wi-Fi 后同 session、引擎选择和已完成回合恢复，输入行仅一次。随后真实 Codex 续聊正确回答断线前事实和实际 printf 工具输出。前台原始证据位于 /tmp/fenjue-codex-research/phone-recovery.log 与 phone-recovery-result.json。入口 scripts/codex-context/verify-phone-recovery.mjs，须显式指定真机和隔离包并开启网络故障 opt-in。

验收前确认应用在前台、关闭详情弹窗并核对输入正文；后台页面的旧草稿不能当作已接纳输入。结束后恢复 Wi-Fi、移动数据、输入法及屏幕常亮设置。配对验收脚本使用当前 ZP3 顶层 token，同时兼容旧 ZP2 的 lan.token，不能沿用仅支持旧格式的字段读取。

## UI 视觉统一（getwidget 7.0.2）

移动端按一源客户端 `documents/UI视觉统一与卡片优化.md` 的同一套规范收口样式：`lib/theme.dart` 定义浅灰页面底 `0xFFF6F7F9`、无描边白卡（圆角 14、`elevation 1`、柔和阴影、`surfaceTintColor: transparent`、`margin: zero`）、AppBar 白底 `elevation 0` 标题 20 w700、输入框白底圆角 14 聚焦主色 1.5、Chip 半透明主色底圆角 8 字号 11 w600、SnackBar floating 圆角 14；主按钮/次按钮用 `GFButton` pills（`GFSize.SMALL`、`blockButton`），提示卡用琥珀浅底（`alpha 0.08` 描边 `alpha 0.25`）。间距：卡片间 10、区块间 20。配对页表单与已配对设备各落一张 Card；集成测试 `paired_remote_e2e` 改为按 `Key('pair-submit')` 等待按钮可用。验证：`flutter analyze --no-pub` 0 问题、`flutter test --no-pub` 43 项通过；真机截图未复核。

## Android paired WebView Composer 文件选择（设计合同）

根因（本次改动前）：Flutter 会话页未注册 WebView file chooser，附件按钮触发网页 `<input type="file">` 后 Android WebView 返回空文件列表。现有 `image_picker` 仍仅用于扫码页，不把其缓存路径当作 Composer 文件来源。本次已接入 WebView callback 与系统选择器，但实际照片/普通文件到目标 CLI 的闭环尚未验收。

- Flutter WebView 会话页注册 `AndroidWebViewController.setOnShowFileSelector`；`webview_flutter_android 4.14.1` 已在 `pubspec.yaml` 显式声明，沿用 `webview_flutter` 原先间接解析的锁定版本，未升级或增加新的 resolved package。
- 文件选择由 Android 系统照片/文件选择器完成；原生 `MainActivity` 通过独立 MethodChannel 发起选择并返回 `content://` URI。按 `FileSelectorParams` 保留 accept types、multiple 与取消语义；只使用系统临时授权，不加全盘存储/媒体读取权限。
- Flutter 只负责选择器请求和 WebView 生命周期。composer renderer 仍是附件状态、上传进度、重试和发送门禁的唯一所有者；目标 CLI 仍是 checksum 校验、artifact commit 与 `AttachmentRef` 的唯一事实源。
- 选择完成后 WebView 取得 `File`，composer 依据目标 `workspaceIdentity` 与 `attachmentSessionId` 上传。`mobile:<controllerId>` 只作为控制端草稿隔离身份；paired-device 目标走现有 `attachmentPut(purpose: "paired-composer")`，不要求 `remoteSessionId`，绝不把 `content://` URI 当成目标端路径。若 paired 附件在 session ID 出现前进入 `waitingSession`，session ID 到达后必须能排队上传，即使没有 `remoteSessionId`。
- 文件按既有 384 KiB decoded chunks 上传，physical request ≤1 MiB，单件 ≤100 MiB，目标 CLI staging/commit 规则不变；native bridge 32 MiB 队列上限不放宽。文件或连接异常由现有 composer 上传状态呈现；WebView 页面释放后迟到的 picker 结果丢弃，连接换代不能伪造或提前提交附件引用。
- 本轮覆盖图库已有照片与系统选择器可提供的普通文件；现有 input 没有 `capture`，不承诺点附件直接打开相机。

### Android Composer 附件验收

1. Android API 设备从真实 Composer 附件按钮打开系统选择器，选择一张图库照片与一份普通文件；WebView 的 `input.files` 含对应文件，未申请全盘存储/媒体读取权限。
2. 目标为 paired-device workspace 时，两个文件都通过 `paired-composer` 上传；目标 CLI 校验并 commit session artifact，发送消息携带 CLI 返回的 ref，Agent 在目标 session 能读取普通文件且图片按既有媒体规则呈现。
3. 覆盖多选、取消、读取失败、超过 100 MiB 拒绝、上传中断与页面关闭；取消不产生附件，失败不允许带未 ready ref 发送，旧页面的迟到选择结果不进入新页面。
4. 先选择附件再让 `attachmentSessionId` 就绪：paired 目标即使 `remoteSessionId` 为空也从 `waitingSession` 进入上传队列，最终只提交一次。
5. 按既有 Android integration E2E 真实配对和隔离桌面验收；若系统选择器无法被 Flutter integration_test 稳定驱动，使用设备脚本/人工可重复操作补足 picker 步骤，但仍要由目标端会话与 artifact 证据确认上传闭环。

## Android WebView 输入法不弹出排查记录（2026-12-30）

现象：`0.1.31+39`（4.2.10-a.7）在 M511CD（HyperOS）上点击会话页 Composer 有光标但微信输入法不弹出；用户反馈 a.6 正常。

### 结论（已对照闭环）

**不是 a.7 回归。** 在 OnePlus 5（Android 15、AOSP WebView 148、微信输入法 3.3.0）上用同条件对照：

| 包 | WebView Composer 点击（微信输入法） | 结果 |
|---|---|---|
| a.6（`.a6` debug 包，`0.1.30+38` 源码） | 新建任务页 Composer | `ImeTracker onCancelled`（`PHASE_WM_POST_LAYOUT_NOTIFY_CONTROLS_CHANGED` / `PHASE_CLIENT_APPLY_ANIMATION`），`mInputShown=true` 但无键盘 |
| a.7（正式 `0.1.31+39`） | 同一页面同一坐标 | 完全相同的 `onCancelled` 与卡死态 |
| a.7 / a.6 + AOSP LatinIME | 同上 | 键盘正常弹出 |
| 微信输入法 + 系统设置搜索框（同机同时刻） | 原生 EditText | 键盘正常弹出 |

M511CD 与 OnePlus 的微信输入法版本均为 3.3.0。故障态下微信输入法的 IME 窗口 `mGivenContentInsets=[0,1845]`（只报 75px、触控区为空），即它对我们 WebView 编辑器画了一个空键盘；IMMS 因此认为「键盘已显示」，后续点击同一已聚焦编辑器不再发起新的显示请求。

Flutter 配对页输入框：a.6/a.7 在 OnePlus 上均正常弹出。

### 已核实的边界

- 静态对比 `b8d73f594..dc46fa5d`：移动端仅 `MainActivity.kt` 文件选择器通道、`session_page.dart` 的 `setOnShowFileSelector`、主题/GFButton；Web 端仅 `useComposerAttachments.ts` 6 行；清单、`windowSoftInputMode=adjustResize`、webview 插件版本/sha256 均未变。
- M511CD 上微信输入法在稳定态（首页 Composer、收起再点、Home 后热启动再点）曾正常弹出，故障态与恢复态交替出现；用户实际触发那一次的 logcat 未抓到。HyperOS 另有 `showImePostLayout aborted ... isDrawn:false, imeLayeringTarget: SnapshotStartingWindow` 的中止路径，属于窗口过渡期的另一种进入方式。
- 这是微信输入法与 WebView 编辑器的兼容问题（LatinIME、搜狗均正常），不是焚诀代码回归。

### 再次复现时的取证步骤（不要先重启 App）

1. `adb shell dumpsys input_method > ime.txt`，看 `mInputShown`/`mImeWindowVis`/`mServedView`。
2. `adb logcat -d | grep -aE 'ImeTracker|showImePostLayout|performShow'`，找 `aborted`/`onFailed`/`onCancelled` 及 phase。
3. `adb shell dumpsys window windows | grep -A14 'InputMethod'`，看 IME 窗口 `mGivenContentInsets`/`isVisible`。
4. 记录触发前动作与当前输入法；对照同一输入法在系统设置搜索框是否正常。

### 临时恢复与候选处理

- 临时恢复：收起键盘（返回键）后重新点击；或切换到其它输入法。
- 候选（未实施，需用户确认）：向微信输入法侧反馈；App 侧可试验调整 Composer 的 `inputmode`/`autocapitalize`/`spellcheck` 属性以改变 WebView 上报的 `EditorInfo`，观察微信输入法是否恢复绘制。禁止用延时重试或放宽校验掩盖。
