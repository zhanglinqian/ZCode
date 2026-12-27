# Android 自托管增量更新

状态：实现与验收中。现有 0.1.4+7 仅有下载链接，第一次需覆盖安装带更新器的新客户端，之后才能在应用内增量更新。

## 更新通道

应用更新页提供「接受提前收到预览版更新」，首次无偏好默认关闭。UpdateController 独占通道偏好与更新状态，复用 FlutterSecureStorage 独立键。关闭时只检查 stable；打开时并行检查 stable 与 preview。构建地址中的 current 或 current-preview 按通道解析并保留源站及其余路径；自定义无标准路径的正式地址继续使用，预览源需单独配置。两路各自验签并校验包身份，只保留高于已安装 `versionCode` 的候选，选择 `versionCode` 最高者；相同 `versionCode` 时 stable 优先。任何情况下都不降级。某一路获取或验签失败不影响另一路，只有两路都没有有效候选时才显示无更新或检查失败。

```text
启动或手动检查 → UpdateController 读偏好 → stable（+ preview）并行取清单与签名
两路独立验签/校验 → 过滤不高于已安装 versionCode → 选最高候选（同值 stable）
切换 → 控制器互斥写入 → 成功后撤下旧候选和待安装引用 → 立即重新检查
```

验收覆盖首次关闭、开启后重启、正式版高于预览版、两路版本相同、单路获取/验签失败、两路均失败、候选低于或等于已安装版本、待安装时切换、重复点击及存储失败。检查、保存、下载与调用安装器期间禁止切换。写失败保留原选择和候选；读失败提示重试。

## 产品与所有者

Flutter UpdateController 唯一拥有检查、下载、可安装及错误状态，不依附远程设备连接，不在 WebView 里实现安装或更新业务 JS。设备页提供“应用更新”，启动只检查并提示，用户点击才下载与安装。任务不会被下载中断，不自动关闭远程会话。Android PackageManager 是安装版本与 APK 路径的事实源，系统安装器最终确认覆盖安装，保留身份和配对。

发布工具基于完整签名 APK 生成内容定义分块（gear32-v1：最小16KiB、平均64KiB、最大256KiB；滚动 gear=(gear\*2+table[byte]) mod 2^32，达到最小后低16位为0或达到最大时切块，切块后 gear 清零；table由SHA256('fenjue-apk-chunk-v1:'+byte)前4字节大端生成）。客户端同算法索引已安装 APK，按 sha256/size 复用原字节，缺失块通过 HTTP Range 下载，最终重建字节必须与签名整包完全一致。不是 Dart/JS 热替换。

清单 schemaVersion=1，algorithm=gear32-v1，字段 version/versionCode/packageName/size/sha256/url/chunks（offset/size/sha256），全部包含在原始 JSON 字节的 Ed25519 分离签名内。复用桌面发布公钥与私钥管理，不传私钥到服务器。客户端先验清单签名、版本、同源地址、总大小（上限512MiB）、连续无重叠分块（最多32768块），再下载。单块校验，完整包 SHA256 校验，native 再核对包名、versionCode、当前签名证书；错误不调用安装器。

无可复用源包、Range 不支持、重建/块校验失败时最多整包回退一次，仍受总大小及最终摘要约束。断网失败保留用户数据，下次重试重新索引原包，不保存第二套安装事实；下载状态不在重启后伪恢复。临时文件仅位于私有更新缓存，校验后原子改名，禁止下载到配对或会话目录。

Android 8+ 未允许“安装未知应用”时打开本应用专属授权页；返回后由用户点击继续。FileProvider 仅共享更新缓存，不能分享任意路径。安装前以 PackageManager 重评目标身份，禁止自定义包替换、降级和证书变化。

```mermaid
sequenceDiagram
 participant U as 用户
 participant C as Flutter更新器
 participant R as 自建发布服务
 participant A as Android平台
 C->>A: 查询已安装版本与APK路径
 C->>R: 获取latest.json及按清单摘要寻址的签名
 C->>C: Ed25519验签与严格清单检查
 U->>C: 下载更新
 C->>A: 只读已安装APK
 C->>C: 索引/复用相同块
 C->>R: Range下载缺失块（必要时整包回退一次）
 C->>C: 完整摘要校验并原子完成缓存
 U->>C: 安装
 C->>A: 包名/版本/证书校验与来源授权
 A->>U: 系统覆盖安装确认
 A->>A: 安装并保留数据
```

## 验收

先维护真机 integration 场景：可查询安装事实、签名拒绝不打开安装器、准备好的合法更新可打开系统确认。独立协议探针覆盖签名篡改、块损坏、Range忽略/失败、源包不可用与整包重建。正式签名包从带更新器版本覆盖升级至下一版本，记录复用字节/网络下载字节、完整SHA256与升级后versionCode，并核对原配对目录保留。根typecheck/lint、Flutter analyze、原生release编译与发布工具工程回归均需真实执行。发布先上传不可变版本目录及签名，先追加current/android-arm64/signatures/<清单SHA256>.sig（保留历史），最后原子替换current/android-arm64/latest.json。客户端按已读清单摘要取签名，避免发布期间新旧文件混配；历史APK保留。

## 2026-12-03 正式签名真机验收

OnePlus 5 / Android 15 从0.1.3+6同签名覆盖安装一次更新器引导版本0.1.5+8（不卸载、不清空数据），随后通过应用内更新页从自建current清单下载并重建0.1.5+9，完成来源授权、系统“要更新此应用吗”确认与安装成功。目标APK 94,101,886字节；相同块93,620,955字节，下载480,931字节，节省99.49%，没有整包回退。PackageManager确认versionCode=9；从已安装base.apk读取的SHA256与签名清单完全一致。升级前后既有配对记录保留。

Flutter analyze无诊断；根typecheck通过，lint零错误（1462条存量警告）；架构检查及发布工具Node工程回归通过。独立真实HTTP探针通过偏移复用、签名篡改拒绝、忽略Range/坏块/源包缺失回退、坏整包拒绝。新增integration_test/update_test.dart保留为原生接口自动化入口，本轮正式包采用系统UI与PackageManager真机验收，未单独执行该Flutter测试入口。未做其他Android机型或iOS更新验收。
