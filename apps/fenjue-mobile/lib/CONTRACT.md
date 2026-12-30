# fenjue-mobile-app

Android原生控制端，配对与远程会话仍由既有Host/runtime负责；新增应用更新不得改变该边界。

- 手机配对与远程连接共用`main.dart`的内置WSS地址；不提供地址输入，不读取或保存旧偏好的relayUrl，名称和配对身份仍按原规则保存。LAN不可达时回退内置WSS。
- 已配对记录保存局域网**候选**列表 `lanCandidates`（按最近排序，最多 8 条）；会话每次连接或重连读取 Android 当前非 VPN 的 Wi-Fi/以太网 IPv4 前缀，同网段候选优先，两组各自保持原序，前缀不可用时按原序逐个尝试，排序不写回设备记录，局域网总预算 3 秒，候选举尽或超预算转 P2P，不可用再走中继。收到目标端的 `paired-device-session-endpoints` 时只更新该记录的地址字段。候选是否可用只由 1.5 秒内完成握手证明，地址本身不被信任。
- 局域网发现（mDNS）只提供候选：只处理 `product` 为 `fenjue` 且设备 ID 已在配对记录里的服务，不扫描网段、不解析未知服务；发现失败只记日志，不改界面与流程。监听只在设备列表页可见且应用在前台时进行。
- 设备列表的承载图标只反映最近一次会话实际使用的通道（会话页回调），不根据候选地址推测，不写入设备记录。
- `update/controller.dart`是本进程检查、下载与安装请求的唯一状态所有者；页面只投影状态，不把缓存文件当成已安装事实。打开预览更新时并行检查 stable 和 preview，按高于已安装 `versionCode` 的最高候选选择；同版本 stable 优先。
- `update/platform.dart`通过专属MethodChannel读取PackageManager事实；Kotlin以后台IO校验私有缓存路径、目标包名、递增版本和当前签名证书，再在主线程调起系统授权或安装器。
- `remote/session_page.dart`只在 Android WebView 会话注册 file selector callback；`dev.fenjue.mobile/file_selector` MethodChannel 由 `MainActivity` 打开 Android 系统文件选择器并返回临时授权的 `content://` URI。选择结果只回到当前 WebView，不持久化、不转成目标端路径，不增加全盘存储/媒体权限；取消返回空列表，页面释放后迟到结果不得投递。附件上传状态仍由 Web Composer 持有，目标 artifact 仍由目标 CLI 持有。
- `update/manifest.dart`对每路原始清单分别验Ed25519签名后才解析；签名按原始清单SHA256寻址，发布中途不会混配。下载地址限同源，禁止重定向。
- `update/downloader.dart`仅从已安装APK复用摘要相同的gear32-v1块，所有网络内容受长度、块摘要及最终整包摘要约束；失败最多完整回退一次，完整下载流式落盘，不更改配对目录。
- 用户确认的系统安装才改变安装版本；Flutter控制器不持有跨重启安装成功状态，不静默安装。
- 示例：发现新versionCode → 用户下载 → 重建完整签名APK → 用户继续安装 → PackageManager核验 → 系统确认覆盖升级。完整规则及验收见`docs/mobile/android-incremental-update.md`。

## 架构检查

公开入口为应用启动入口 `main.dart` 和更新探针入口 `update/protocol.dart`。
TypeScript 契约只描述 Dart 入口。工具模块通过后者验证更新协议，不接管安装状态。
验收时运行全仓架构检查，并在本目录执行 `dart tool/verify_updates.dart`。
