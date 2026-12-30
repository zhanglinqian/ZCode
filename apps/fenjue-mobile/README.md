# Fen Jue Mobile

Flutter Android客户端，与桌面源码同仓库维护。设计见根目录docs/mobile/flutter-android-implementation.md。

## 构建

开发/调试包可在本机仓库根运行 `node apps/fenjue-mobile/tool/bundle_web.mjs` 构建并登记本地 Web 资产；随后在本目录运行 `flutter pub get`、`flutter analyze`、`flutter build apk --debug`。脚本每次构建前会清空 vite 输出目录（默认 `/Volumes/data/.fenjue-mobile-build/web`）：它在工程根之外，vite 默认不清空，旧哈希包会累积并被整目录打进 APK。

**正式 release APK 默认通过 `fenjue-release` 工作流在 ROG-9 Ubuntu WSL 主仓库构建**（与 Linux 共用 checkout，两者同时构建、写入面不相交；工作流先提交合并推送，再对齐 Mac、ROG-9 Windows、ROG-9 WSL 三个源码根的完整 commit SHA）。WSL 工具链与 Mac / ROG-9 Windows 一致、均由 mise 管理（Node/pnpm/Flutter/Android SDK/JDK），`android/local.properties` 指向 WSL 的 SDK 路径；签名材料只读使用 ROG-9 Windows 用户已有 keystore，workflow 不从 Mac 复制签名材料。APK 验包后回传 Mac，由 Mac 生成更新 candidate 并走现有发布器流程。正式版本不要改在 Mac 手工 release build；例外时按发布手册记录原因。

手机中继地址内置于 `lib/main.dart` 的 `mobileRelayUrl`，无需构建参数或用户配置；旧偏好的 `relayUrl` 不再覆盖内置值。局域网优先，不可达时自动使用内置 WSS。

正式 APK 由默认发布工作流在 ROG-9 WSL 主仓构建，签名配置沿用仓库外 keystore：通过 `FENJUE_ANDROID_KEYSTORE`、`FENJUE_ANDROID_STORE_PASSWORD`、`FENJUE_ANDROID_KEY_ALIAS`、`FENJUE_ANDROID_KEY_PASSWORD` 注入。WSL 工具链由 mise 管理（与 Mac / ROG-9 Windows 一致），`android/local.properties` 指向 WSL 的 Android SDK；keystore 只读使用 ROG-9 Windows 用户目录下已有文件，预检发现版本/路径异常或材料缺失时停止，不自动升级工具或从 Mac 复制 keystore。candidate 生成仍在 Mac 使用本机更新签名私钥。线上包只编 arm64（不带该参数会为 `armeabi-v7a`、`x86_64` 各多打一份 `libapp.so` 与 `libflutter.so`，安装包多约 38 MB，而这两个 ABI 并不可运行）。缺少签名材料时 release 构建会失败，绝不使用 debug 签名兜底；keystore 和口令不得提交到仓库。

协议探针：本目录 `dart run tool/verify_crypto.dart`；仓库根目录 `pnpm exec tsx apps/fenjue-mobile/tool/verify_node_interop.mts --mobile`，省略--mobile验证桌面v1兼容。

## 权限

除相机（扫码）与安装未知应用（应用内更新）外，局域网发现需要 `ACCESS_NETWORK_STATE`（限定 Wi-Fi/以太网发现）和 `CHANGE_WIFI_MULTICAST_STATE`（Android 12 及以下的组播锁），均为普通权限，不弹运行时授权。发现逻辑在 `android/app/src/main/kotlin/dev/fenjue/fenjue_mobile/LanDiscoveryChannel.kt`，规则见 `docs/paired-devices/README.md` §7.1。

## 当前状态

首版调试APK（历史基线）：`build/app/outputs/flutter-apk/app-debug.apk`，版本0.1.0+3，minSdk24/targetSdk36，SHA-256 `422e9e08f7f1adf6c3197db5d5c82917b1a311d9007978247101ae84d27fe980`。该包不含测试预填配对码，使用Debug签名，不用于公开发行。

已有设备身份、加密传输、配对、设备目录、WebView会话页和桌面手机v2接入。Android API36模拟器与隔离Mac桌面的真实配对、打开任务首页、生命周期恢复后回到任务首页已通过E2E。2026-12-20 起切回前台不再主动断开连接（连接是否失效由原生心跳判定，见 docs/mobile/flutter-android-implementation.md「前后台恢复规则」）；该行为的集成测试为 `integration_test/paired_remote_e2e.dart`，执行状态见 documents/变更记录。生命周期通过测试框架按系统状态序列驱动，尚不等于真实切网验收。

Android模拟器新建任务、输入并点击发送、经真实Host/CLI返回合成模型响应的E2E已通过；模型上游使用本地回放器，不代表真实模型服务验收。主请求capture记录一次。

工具审批E2E也已通过：Android权限卡片批准前文件不存在，批准后目标CLI写入隔离文件且最终响应返回手机。完整配对/恢复/发送/审批用例183秒通过，4条模型上游请求均HTTP200。

在线LAN撤销E2E通过：桌面移除本次设备后，手机收到认证撤销提示并从安全目录移除目标；协议探针确认原身份的新握手被拒绝。普通断网不会使用撤销控制对象。

Android内核iptables静默丢包/恢复E2E通过：先证明目标TCP不可达，随后连接失效；恢复网络后新代际重新进入首页，配对保留，每代只通知一次closed。原生10秒心跳/20秒静默检测不承担任务重试。这不是实机Wi-Fi/蜂窝切换验收。

自建公网WSS已部署，可信IP证书与自动续期演练通过。禁用LAN路由后，Android模拟器经WSS的配对、恢复、任务发送、工具审批、在线撤销均已通过E2E。桌面端需包含本次手机v2接入支持，旧发布版不能直接视为兼容目标。

Windows目标已通过独立源码快照的WSS配对、恢复后新建、发送、工具审批及在线撤销验收。发现并修复Web恢复覆盖用户新建任务的代际竞争；未改ROG-9原工作区。

桌面同码二维码与API36相机扫码（码哈希一致、无自动配对）、拒绝相机权限后粘贴提示均已通过。

OnePlus 5（Android 15）相机实扫桌面长期`ZP3`配对码、相册识别、取消后恢复相机、无码图片提示均已通过；识别只回填配对码，不自动提交。旧代码仅支持短期`ZP2`，已在0.1.3+6加入`ZP3`兼容并保留`ZP2`。手动配对、隔离新版桌面批准和远程任务页启动通过；任务页为空，因此未验证已有任务恢复。正式桌面当前运行的进程未加载v2代码，真机重新配对请求在批准前断开；此前隔离配对目标地址仍需用正式桌面新码覆盖。长时后台、真实 Wi-Fi/蜂窝切换和离线撤销尚未完成。

普通Web入口继续使用Relay V2；移动资产仅在VITE_FENJUE_NATIVE=1构建时启用原生桥。
私钥存系统安全存储，不进入JavaScript。任务与会话由目标桌面Host/runtime负责，中继仅转发密文。

开发验收脚本针对外置盘隔离桌面（47319、CDP 9229）与emulator-5556：
`FENJUE_E2E_REVOKE_ONLY=1 pnpm exec tsx apps/fenjue-mobile/tool/run_android_e2e.mts`验证在线撤销；
完整任务用例先运行`mobile_provider_fixture.mts`并在结束后发送SIGTERM恢复原配置。
同一桌面的配对码只保留当前一枚，协议探针与Android E2E必须串行运行，不能同时生成新码。
网络故障用例使用`FENJUE_E2E_NETWORK_ONLY=1`，仅针对本次userdebug模拟器，需先`adb -s emulator-5556 root`；驱动只修改本次独立iptables链并在finally清理。

Windows目标可使用SSH本地转发的CDP地址运行同一验收脚本，例如设置`FENJUE_E2E_CDP_URL=http://127.0.0.1:9231`。目标仍须为独立47319实例。模型夹具在目标机运行，以`FENJUE_E2E_ROOT`指定独立目录；将目标19328探针转发到Mac同端口供模拟器访问，不对公网开放探针。

普通APK回收探针：先在emulator-5556准备普通入口APK、空配对目录和默认手机名称，再从仓库根运行`node apps/fenjue-mobile/tool/verify_android_restart.mjs`。它只连接47319隔离桌面，不安装/卸载或清空App数据；强制停止后用新UI层级验证目录保留、重连与最终撤销。不要对真实用户环境运行。

`FENJUE_E2E_STORAGE_ONLY=1`验证退出会话页、等旧WebView销毁后重新打开，检查设备独立origin、localStorage及实际未发送草稿恢复。build2改用进程资产服务和设备专属localhost host；原随机端口调试包的历史草稿不承诺迁移。

扫码验收：`verify_pairing_qr.mjs`从47319隔离桌面实际UI生成二维码；设置`FENJUE_E2E_QR_FIXTURE_DIR`时只将短时PNG与码哈希写入私有目录。默认重载前检查未提交输入；如需保留当前隔离桌面页面输入，可加`FENJUE_E2E_QR_NO_RELOAD=1`原位生成。相机验收使用模拟器imagefile相机与`verify_android_scan.mjs`；相册验收运行`verify_android_gallery_scan.mjs`，脚本把PNG放入手机相册并打开系统选择器，选择图片后对比回填码哈希；两者都不自动配对。测试结束删除短时夹具。

回收探针可设`FENJUE_E2E_UI_APPROVAL=1`走桌面真实允许按钮（仅匹配本轮令牌请求）；默认通过同一平台裁决接口批准。

Android控制端权限收口实施中：配对身份显式签名`clientRole=controller`，桌面只为该身份建立v2受限会话，并拒绝其v1 Host attachment与反向Host连接。见`docs/mobile/controller-role-proposal.md`；需通过v1拒绝/v2可用探针及真机重配验收后才能作为发行版本。

`FENJUE_E2E_STABILITY_ONLY=1`保持WSS首页十分钟后执行恢复、任务与审批；paused状态不等待Flutter绘制帧，resumed后才pump。`FENJUE_E2E_RECONCILE_ONLY=1`为LAN单向丢包后的输入接收结果对账，先启动新版合成夹具并确保本次userdebug模拟器的adbd已root；不要在真实设备或生产配置运行。

`FENJUE_E2E_ATTACHMENT_ONLY=1`跑 Android paired Composer 附件验收；先在模拟器 Downloads/Pictures 放一张照片和一个普通文件，再运行 `pnpm exec tsx apps/fenjue-mobile/tool/run_android_e2e.mts`，系统选择器出现后多选两项。测试确认 WebView File、目标上传就绪、发送回复与消息附件名；只连47319隔离桌面。

## 应用内增量更新

0.1.5 起，设备目录右上角“应用更新”会检查自建发布服务，按内容分块复用已安装APK，仅下载变化块；完整摘要校验后调用系统安装器。同包名、同签名覆盖安装保留配对数据，旧版需先完整覆盖安装一次获得更新器。Android要求用户授权本应用安装来源并确认更新。

规格与发布顺序见[Android增量更新](../../docs/mobile/android-incremental-update.md)。协议探针：`dart run tool/verify_updates.dart`；发布工程回归从仓库根运行`node --test scripts/test/mobile-update-release.test.mjs`。正式包签名环境变量沿用本文签名配置；`node tool/mobile_update_release.mjs <APK> <不可变平台URL/> <输出目录>`生成APK分块清单、完整摘要及Ed25519签名（私钥由本机构建环境提供）。先上传不可变版本目录，追加current/android-arm64/signatures内摘要签名，最后原子替换latest.json；历史APK和签名不得清理。
