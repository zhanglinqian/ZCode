# Flutter Android Implementation Plan

> 执行：按任务逐项施工，遵守仓库 spec、架构与运行时验收要求。

Goal: 在本仓库交付使用中枢殿配对链路的 Flutter Android App。
Architecture: Flutter 持设备身份与连接，WebView 复用 Web 远控 UI，目标 Host 持有业务状态。
Tech Stack: Flutter/Dart、Android、现有 React/RPC、设备配对协议。
Spec: docs/mobile/flutter-android-implementation.md

## 约束与检查重点

不新开仓库；不覆盖现有 Kotlin Android 工程。不把模板 APK 当成功。私钥不进 JS；旧 generation 不得处理；移动 replayable 与桌面 continuous 分离。特别核对密码学 DER 格式、同设备并发、撤销、切网与未知输入接收结果。

## 任务

- [x] 核对基线、现有协议与 Flutter/SDK；创建 apps/fenjue-mobile Android 工程。
- [x] 登记工具模块、移除默认模板测试；帧编解码及Node/Dart互操作探针通过。
- [x] Dart Ed25519 身份、安全存储、X25519/HKDF/AES-GCM；v1/v2与真实Node双向互通，真实Android配对落库。
- [x] relay 挑战、ZP2 配对与在线撤销；桌面批准后持久化，LAN/WSS Android E2E通过。
- [x] 更新握手 spec：签名绑定手机能力；目标端受限 terminal-client/replayable attachment；旧端兼容回归。
- [x] native transport 注入 Web；复用 bootstrap/bridge/RPC，绑定 generation、限帧和有界队列；极限负载另验。
- [x] Flutter 设备页、扫码、WebView 本地资源与桥白名单、生命周期恢复（API36模拟器验收，真机另验）。
- [x] 运行 typecheck/lint/architecture、Flutter analyze、协议互操作和真实 Android 首轮验收；构建外置盘 Debug APK 并记录证据。OnePlus 5手动码配对与隔离新版桌面远程页启动通过；正式桌面当前进程未加载v2源码，配对前断开，升级/重启后的正式重配仍待完成。

每项实现前先维护对应验收场景。工程与协议工具使用回归测试；不新增 App 业务单测。不得以模拟 relay 结果替代 Mac/Windows 真目标及 Android WebView 验证。

当前验收：真实隔离Mac Node手机探针完成bootstrap+workspace bridge；Android API28完成配对和安全落库，WebView66因现代语法不兼容未进入业务。新版Android镜像下载中。最新Flutter analyze、架构0违规、lint0错误/1466警告通过；此前全仓typecheck通过，最终改动后需复查。

后续进展：API36/WebView133已安装；Android真实配对与WebView任务首页、生命周期序列恢复并重建连接E2E通过。最新typecheck/lint/architecture/Flutter analyze通过。上述旧进度已被本条更新；真实切网、任务发送/审批、WSS及Windows仍待验证。

当前进展更新：LAN/WSS任务发送与工具审批、在线撤销、LAN静默丢包检测/恢复均已通过真实Android模拟器E2E；公网可信IP证书及自动续期已部署。WSS全流程217秒、撤销75秒通过。恢复引发迁移弹窗的取消语义已修复并回归。当前验收矩阵见实施规格顶部；Windows、真机/扫码权限、真实切网、运行中断线对账与长期稳定性仍未完成，末项验收不得提前勾选。

最终回归更新：Windows WSS任务/审批177秒，最终撤销82秒；Mac最终WSS任务/审批213秒，最终静默丢包恢复115秒，均通过。Windows暴露的Web恢复/主动导航竞争已定位并修复，严格E2E新增不得覆盖主动草稿导航断言。typecheck、lint、architecture、Flutter analyze通过。真机/扫码与真实切网尚未验收；当前交付普通调试APK，不发布正式签名版。

Build2补充：WebView改为设备独立稳定localhost origin，严格销毁旧控制器后的存储及未发送草稿恢复通过。Mac/Windows WSS任务审批分别211/188秒通过。普通入口APK经真实桌面允许、进程强停、冷启动重新认证与撤销通过；相机权限拒绝提示和重新授权后相机识别桌面原码（哈希一致）通过，尚非物理镜头验收。桌面切换器手机角色检查的首次UI观察结果null，仅为不确定结果，未证明控制端/Host目录隔离。

剩余验收不得省略：

- [ ] 物理Android手机及实际Wi-Fi/蜂窝、前后台与系统回收。
- [ ] 运行中失联的未知接收结果对账、并发控制及长时间稳定性。
- [ ] 明确手机控制能力与桌面Host目录展示/入站权限的关系，完成真实UI路径验证。
- [x] 最终二维码源码跨平台任务/审批复验：Mac 82秒、Windows 80秒，各4条HTTP200；桌面同码二维码UI两端通过。

进一步验收：十分钟空闲WSS、恢复、发送和工具审批659秒通过，零空闲重连，4条模型请求均200。发现并修正的是LiveTestWidgetsFlutterBinding在paused状态等待pump的驱动死锁，非已确认的App断线；未修改生产生命周期实现。输入ACK丢失对账已新增独立LAN单向丢包场景，运行结果待补。
