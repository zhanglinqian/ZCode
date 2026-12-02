# Flutter + WebView Android 客户端可行性方案

日期：2026-12-02。范围：技术路线评估与首版交付边界，不代表正式发布验收。

## 结论

建议采用 Flutter 原生设备连接层 + 本地打包的现有 Web 远控界面。Android 先行，源码位于同仓库 `apps/fenjue-mobile`，不另建仓库。现有 `packages/android` 为 Kotlin/Compose 工程，不能直接视为 Flutter 工程；保留期间不扩展两套产品实现。

该路线能复用任务界面和远控恢复逻辑，也能使用自建中枢殿承载配对与加密转发。不能直接把现有桌面双端连接原样移植给手机：桌面控制端具备 Host，而手机必须使用受限的 web-remote-replayable attachment。

## 方案比较

| 路线 | 可复用内容 | 新增成本与约束 | 判断 |
| --- | --- | --- | --- |
| 纯 Flutter | 协议规则、接口定义 | 重做会话、工具输出、Markdown、审批和恢复状态；TS 业务不能直接运行于 Dart | 首版成本高 |
| Flutter 加载远程网页 | 几乎全部现有网页 | 仍需处理网页入口的账号、设备发现和官方 Relay V2 依赖；网页发布与原生桥版本可能不一致 | 适合演示，需额外服务改造 |
| Flutter 原生连接 + 本地 Web | React 界面、RPC、快照/订阅恢复；现有配对规则 | Dart 实现连接与密码学互操作，新增 Web transport 和桌面手机接入 | 推荐 |

## 功能分工

| 层 | 负责 | 不持有的状态 |
| --- | --- | --- |
| Flutter | 设备列表、扫码/粘贴配对、身份安全存储、LAN/WSS 连接、前后台生命周期 | 任务队列与业务快照 |
| 本地 WebView | 现有项目/任务/会话界面、输入与审批、RPC ACK 和恢复、未提交草稿 | 设备私钥 |
| 桌面 Main | 配对批准、身份验证、路由和 attachment 调度 | 独立的任务运行状态 |
| 桌面 Host/CLI | 项目、配置、任务、会话及 CommandInbox，唯一业务事实源 | 手机 UI 局部状态 |
| 自建中枢殿 | 在线路由、配对控制消息、密文转发 | 任务、输入内容、会话快照 |

```mermaid
sequenceDiagram
  participant A as Flutter
  participant W as 本地WebView
  participant R as 自建中枢殿
  participant D as 桌面Main
  participant H as 已有Host/CLI
  A->>D: ZP2申请、设备签名（LAN或经中枢殿）
  D->>D: 用户批准并记录身份
  A->>D: v2加密握手（持久化角色授权待收口）
  D->>H: 创建web-remote-replayable attachment
  A-->>W: 当前连接generation就绪
  W->>A: bootstrap / RPC / 订阅
  A->>R: 密文帧（非LAN时）
  R->>D: 转发
  D->>H: 路由业务请求
  H-->>W: ACK、快照与事件，经同一路径返回
  Note over A,H: 断线重建连接代际，恢复订阅；已接受输入不盲目重发
```

## 必须完成的改造

1. Flutter 复用 ZP2 配对规则，移植 Ed25519、X25519、HKDF、AES-GCM 和帧规则，并与实际桌面实现互操作验证。
2. 桌面增加经签名绑定的手机握手，复用已有 Web attachment 编排；保留旧桌面 v1 行为和 owner/lease 隔离。
3. Web 通过依赖注入选择 native transport。普通浏览器入口保留原行为；移动构建绕过官方账号设备列表，使用 Flutter 已配对目标。
4. JS Bridge 限定消息类型、版本、连接代际、大小和队列上限。只向本地受控页面开放，不暴露密钥或任意原生调用。
5. Android 提供安全存储、扫码权限、返回导航、连接状态和恢复流程；后台不承诺永久在线。
6. 同仓库构建先生成 Web 静态资产，再打 APK；两者随包版本绑定。首版不做远程替换业务 JS 的热更新。

## 首版范围与阶段验收

| 阶段 | 交付 | 通过标准 |
| --- | --- | --- |
| 1：协议闭环 | Flutter 身份、配对、手机 attachment | 真正桌面批准；双向加密；篡改和重放拒绝；旧桌面兼容 |
| 2：业务闭环 | 本地 Web 任务界面 | 读取真实项目/任务、发送输入、展示输出并处理审批 |
| 3：恢复闭环 | 前后台与网络恢复 | Wi-Fi/移动网切换、中继重启后收敛；输入不重复；撤销立即失效 |
| 4：候选包 | Android 安装包与构建说明 | Android 真机、Mac/Windows 目标、LAN/WSS 路径验收；签名和更新策略明确 |

首版不包含手机独立运行 Agent、离线执行桌面任务，也不承诺所有设置页自动具备远端写入能力。每项配置必须核对现有 RPC 能力和目标所有者；缺失的远端配置接口另行补齐，不能把本机配置写入当作远端修改成功。

## 当前证据及限制

当前工作区已有未提交原型。以下是现有验收记录的范围，本次方案核查没有重新执行这些运行时场景：

| 范围 | 已记录证据 | 解释边界 |
| --- | --- | --- |
| 协议与基本接入 | Node/Dart互操作、篡改/重放拒绝，实际桌面批准及bootstrap | 不代表所有历史配对权限已隔离 |
| Mac目标 | API36模拟器完成LAN/WSS任务、审批、撤销；LAN持续阻断后WSS恢复73秒；丢失ACK对账51秒 | 合成模型上游；不等于真实蜂窝网络 |
| Windows目标 | build2的WSS任务、审批和撤销记录 | 最新RPC改动尚未在Windows复验 |
| Android生命周期 | 普通build3 APK强制停止、目录保留、冷启动重认证和撤销 | 仅模拟器，未验收真实手机省电策略 |
| 空闲与扫码 | 旧基线600秒WSS空闲；模拟器相机帧识别真实配对二维码 | 不能推广为当前完整版本长时稳定或真机摄像头验收 |
| 工程产物 | 0.1.0+3调试包；工程门禁与Flutter analyze有通过记录 | 非正式签名发行包，releaseCandidate=false |

旧Android WebView66曾无法加载现代Web资产；原型提示更新低于Chromium111的内核。Android系统版本和WebView内核版本须分别验收，最低可用组合仍待系统化验证。

已确认的发布阻塞：配对目录尚未持久化控制端授权，同一手机密钥可进入旧桌面v1通道。v2握手本身受限不足以解决这个问题。建议首版手机仅作为控制端，授权随身份保存，并在创建attachment前拒绝越权通道；这项产品规则仍待对齐，见[控制端角色提案](controller-role-proposal.md)。

仍未验收：真实Android手机、实际Wi-Fi/蜂窝切换、多控制端并发写入、完整版本长期运行、禁止官方服务出口，以及正式签名与更新。已有记录见[实施方案当前验收矩阵](flutter-android-implementation.md#当前验收矩阵)。

可行性结论是“已有业务原型支持继续推进混合路线”；正式交付必须先完成权限收口，再执行上述缺口验收。

## 主要风险与处理

- 权限语义：手机不能获得桌面 trusted-host-relay；签名绑定角色并由桌面裁决能力。
- 恢复一致性：Flutter 只拥有连接；业务 ACK/快照继续使用现有 Web 恢复链路，避免两套重试导致重复输入。
- WebView 性能：长会话、代码块、工具流和大帧需要实际设备压测；当前资产闭包偏大，候选包阶段再分析裁剪，不能只依据 debug 包体判断发行体积。
- 平台差异：键盘遮挡、文件选择/下载、剪贴板和外链需要逐项适配；系统设置或硬件权限按平台能力提示。
- 发布依赖：手机 v2 要求目标桌面支持对应协议，旧版需要明确提示升级。中继 TLS、证书和路由也属于交付范围。

详细接口与实现验收见 [实施规格](flutter-android-implementation.md)。工具链依据：[Flutter 官方 WebView 插件](https://pub.dev/packages/webview_flutter)、[Flutter 平台通道](https://docs.flutter.dev/platform-integration/platform-channels)。

## 当前源码中的官方服务依赖核查（2026-12-02）

“配对与任务不依赖官方登录/Relay”和“整个复用界面不发任何官方请求”是两个验收口径。当前原型已走第一种；第二种尚未实现，不能混为已完成。

- Native入口只使用原生设备身份、已配对目标和自建WSS，不进入官方账号设备列表；普通浏览器Relay V2入口保留原行为。
- 模型调用由目标Host的provider配置决定。真实任务/审批链路已用自己的合成模型上游通过，不需要官方模型账号。
- 共享Root仍挂载MarketingTouchProvider；RemoteServiceAccess仍提供marketingTouchService代理。Host的MarketingTouchService.query使用运行时ZCode endpoint，未登录也会带匿名设备上下文发起请求；默认endpoint是官方站点，配置覆盖后才改变。
- 营销查询由独立串行poller运行，失败重试且不阻塞Root渲染或任务。源码中query失败不写MarketingDialogs的错误状态，因此不能把当前ConnectionClosed提示归因于营销查询；当前没有该提示来源的运行时堆栈证据。
- Cloud content、账号套餐、奖励和语音等共享入口仍有云端能力，不等于中枢殿已实现这些后端。单纯把ZCode endpoint改为中枢殿，会让未实现的API失败，不能视为全部功能已迁移。

如产品要求“完全不请求官方站点”，应另设明确的自托管能力策略，由入口/目标能力注入统一管理上述可选云功能，并补网络验收；不在散落组件中按android平台名禁用，也不据此影响目标Host的自定义模型与本地配置控制。本次核查为源码证据，尚未执行封锁官方出口的运行时验收。
