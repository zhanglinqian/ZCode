# 配对设备（多设备统一管理）

> 状态：功能已实现（分支 `feature/multi-device`）。已覆盖：局域网直连配对、局域网配对码、中枢殿中继（异地配对与控制）、撤销同步、改名、局域网发现。验证范围见 §8。
> 方案背景见 `documents/方案设计/多设备统一管理与配对方案.md`。

## 1. 它是什么

两台运行 ZCode 桌面端的电脑互相配对后，可以在一台电脑的项目侧栏里像操作 SSH/Server 设备一样打开另一台电脑上的项目、对话和任务。任务、文件、会话始终在目标电脑上执行；控制端只是目标 Host 的一个受限 attachment。

## 2. 不变量

- **目标端是桌面自己的 Window Host**，不是独立 daemon。独立 daemon 与桌面不共用数据目录（R3 §1），看不到桌面的项目与对话；Windows 原生也不在 Server 支持范围内。
- **私钥不离机**。设备身份是本机生成的 Ed25519 密钥对，经系统凭据加密保存；wire 上只有公钥、设备 ID、短时配对码与密文。
- **中继/传输不持业务状态**。acceptor 与连接层只做认证、解密和端口转发；项目/会话/任务的事实源是各自设备的 local services 与 runtime。
- **配对必须经被申请方用户批准**。批准后才写入已配对设备目录；握手只接受目录内设备的公钥。
- **配对 attachment 不获得本机凭据**。scope kind 为 `paired-device`（不是 `local`），因此不授予 `local-desktop` 凭据恢复；`Credential` 与 `ProviderProvisioningTarget` 通道被替换为快速拒绝的占位实现。

## 3. 在既有模型中的表示

| 概念 | 表示 |
| --- | --- |
| 远程目标 | 复用 `RemoteTarget` 的 `kind:"server"`，URL 方案 `paired-device://<deviceId>@<host>:<port>`（`buildPairedDeviceServerTarget` / `parsePairedDeviceServerTarget`） |
| 主机 / Source 身份 | `serverId = paired-device-<deviceId>`，与地址无关；主机 id 由它派生，设备换 IP 不换身份 |
| workspace identity | `remote:server:paired-device-<deviceId>:<posixPath>`，两端用同一规则从「控制端发来的路径字符串」派生 |
| attachment scope | `{kind:"paired-device", deviceId}`，`clientMode` 沿用 `desktop-continuous` |
| 已配对设备目录 | 系统凭据密文 `paired-devices:records:v1`（Main 进程唯一 owner），不进 AppSettings（旧版本写回会丢字段） |

不新增 `RemoteTarget` 成员：那会波及 shared/services/UI 里所有穷举分支；配对设备在语义上就是「另一台完整运行的 ZCode」，与 server 同形。

## 3.5 配对的三种入口

| 入口 | 发起方输入 | 目标端 | 适用 |
| --- | --- | --- | --- |
| 局域网配对码 | 一串以 `ZP1-` 开头的长码（码里带着目标端的地址候选与一枚一次性令牌） | 用户批准 | 同一局域网 |
| 中继短配对码 | 25 位短码（`XXXXX-XXXXX-…`） | 用户批准 | 异地，经中枢殿中继转交 |
| 局域网发现 | 无需输入，在列表里点「配对」 | 用户批准 | 同一局域网，目标端在广播 |

三种入口都要经过目标端用户批准。带配对码时码必须有效且未用过（无效直接拒绝，不打扰用户）；不带码（发现）时一定需要批准。配对码 5 分钟有效、只能用一次。

## 4. 连接时序

```text
配对（LAN）
  A: 连接 B 的 acceptor → 发 pair-request{requester, signature}
  B: 验签 → 通知主窗口 → 用户批准 → 写入目录 → 回 pair-result{accepted, device: B}
  A: 写入目录（附 lanEndpoint）

会话
  控制端 Host                         目标端 Main                       目标端 Host
  TCP 连接 ─────────────────────────▶ acceptor
  hello{X25519 公钥, 设备签名} ◀────▶ hello
  校验对端签名（目录内公钥） ◀──────▶ 校验对端签名 + 已配对
                                      AttachServicePort{paired-device} ──▶ ChannelServer
  ChannelClient ⇄ AEAD 帧 ⇄ ────────▶ MessagePort ⇄ ─────────────────────⇄ 服务
```

- 会话密钥：X25519 ECDH + HKDF，收发方向各自派生；AES-256-GCM，nonce = 4 字节保留 + 8 字节大端 counter。
- 重放防护：每个方向 counter 严格递增，重复或回退即终止连接；握手失败只关闭该连接。
- 同一目标设备同时只允许一个控制端，新连接到来时旧连接被关闭。
- **承载选择**：控制端连接时先尝试局域网直连（1.5 秒），失败或设备标记为只能经中继时走中枢殿。两种承载对会话层完全相同（`ByteStream`：TCP 是 `net.Socket`，中继是 `RelayStream`）。
- 目标端必须有运行中的主窗口（Host 随窗口存在）；关窗后不可控。

## 5. workspace identity 映射（非对称）

目标端 Host 在 paired attachment 的 `ChannelServer` 外层做映射（`host/pairedDeviceWorkspaceIdentity.ts`）：

- **入方向**（控制端 → 目标）：identity 带独特前缀，整串与 `sessions-index/<id>`、`workspace-config/<id>` 复合串都替换为真实路径。
- **出方向**（目标 → 控制端）：只改写复合 topic 串与 `workspaceId` / `workspaceKey` / `workspaceIdentity` 字段。canonical key 是裸路径，若整串替换会把文件路径、Git root、cwd 改写成 identity。
- 登记：控制端经 `source-server-workspace.resolveWorkspace({workspacePath})` 触发，目标端同时登记发来的路径与 realpath（后者仅用于出方向）。
- 分片 topic 帧复用 `mapTopicWireEvent` 的重组与重编码，不另写一套。

> 出方向字段清单是否覆盖真实 RPC 载荷尚未经端到端验证，见 §8。

## 6. 代码地图

| 位置 | 职责 |
| --- | --- |
| `packages/shared/src/paired-devices/` | wire 契约：设备记录、配对码、中继消息、会话帧、server 目标表示 |
| `packages/shared/src/validation.ts` | `windowHostAttachmentScopeSchema` 的 `paired-device` |
| `packages/desktop/src/shared/paired-devices/` | 进程无关部分：设备身份、会话加密、帧编解码、配对设备目录、配对发起（独立工程 `tsconfig.paired-devices.json`） |
| `packages/desktop/src/main/paired-devices/` | 目标端入站 acceptor（握手、配对裁决、端口转发） |
| `packages/desktop/src/main/index.ts` | acceptor 启用开关与 renderer IPC |
| `packages/desktop/src/host/pairedDeviceConnection.ts` | 控制端连接：握手 + RPC 通道，合成 `serverInfo` |
| `packages/desktop/src/host/pairedDeviceWorkspaceIdentity.ts` | 目标端 attachment：identity 映射、`resolveWorkspace`、凭据与下发通道拒绝 |
| `packages/ui/src/paired-devices/` | 侧栏入口、配对弹窗、入站配对裁决 |

## 7. 中枢殿中继

| 项 | 值 |
| --- | --- |
| 源码 | `services/device-relay/main.go`（仅标准库，静态编译单二进制） |
| 部署 | `aliyun-hz`（47.93.185.158）：`/opt/zcode-device-relay/device-relay`，systemd `zcode-device-relay.service`（动态无特权用户、独立 state 目录、开机自启） |
| 对外 | 经现有 nginx 站点的 `/paired-relay/` 路径转发到 `127.0.0.1:48731`（阿里云安全组未开 48731，所以用 80 端口的路径） |
| 默认地址 | `ws://47.93.185.158/paired-relay/v1/ws`（`DEFAULT_PAIRED_DEVICE_RELAY_URL`） |
| 覆盖 | 设置里填中继地址（存系统凭据密文 `paired-devices:relay-url:v1`；留空=显式关闭）；或环境变量 `ZCODE_PAIRED_DEVICE_RELAY_URL` |
| 回滚 | `systemctl disable --now zcode-device-relay`；nginx 站点有 `fenjue-releases.bak-paired-relay-*` 备份 |

中继职责严格限定为：设备鉴权与登记（Ed25519 签名挑战，公钥不可经中继替换）、短配对码、配对申请转交、在线状态、设备间字节流转发、撤销配对。**它看不到 RPC 内容**——转发的字节已经过设备间端到端会话加密。状态文件只存设备公钥与配对关系。

每台设备对中继保持两条连接，用角色区分：`main`（主进程，接收配对申请与入站字节流）与 `host`（发起出站连接）。同一设备同一角色只保留一条连接，入站消息只投递给 `main`。

冒烟测试：`node services/device-relay/smoke-test.mjs <relay-ws-url>` 与 `smoke-roles.mjs`（两个模拟设备，覆盖鉴权、伪造签名、未配对拒绝、短码、一次性、流转发、关流、撤销、离线通知、双角色）。

## 7.1 开关

- 桌面端默认开启入站监听，固定端口 47310；端口被占用时自动换系统分配端口（配对码里带实际端口）。`ZCODE_PAIRED_DEVICES_INBOUND_PORT` 可覆盖。
- 局域网发现（mDNS/DNS-SD，服务类型 `_zcode-paired._tcp`，依赖 `bonjour-service`）：广播本机直连端口并浏览同网段设备；同时用来刷新已配对设备的当前局域网地址（换网/换 IP 后直连仍可用）。组播被网络屏蔽时只是发现不到，不影响配对码与中继。

## 8. 验证状态（2026-11-29）

- `pnpm typecheck`、`pnpm architecture:check --changed`、全仓 `pnpm lint`（0 错误）、新增文件 `oxfmt --check`：通过。
- 端到端加密（往返、重放、伪造签名、身份不匹配、超大帧）：脚本实测通过。
- 中继冒烟测试（公网地址，经 nginx）：`smoke-test.mjs` 与 `smoke-roles.mjs` 全部通过。
- **双实例实测（同一台 Mac 上两个隔离数据目录的应用实例，经调试端口驱动 `window.zcode.*`）**：
  - 局域网配对码：生成 → 无效码直接被拒 → 有效码配对成功 → 同一枚码再用被拒 → 对端只弹一次批准。
  - 改名生效；撤销后对端同步删除（局域网内经直连通知，异地经中继通知）。
  - 中继短码配对成功；**经中枢殿打开对端工作区成功**，目标端 Host 日志确认 `file.readdir` 与 `resolveWorkspace` 经中继执行。
  - 入站监听默认开启；端口冲突时自动回退到系统分配端口。
- **未验证 / 已知限制**：
  - **局域网发现在本机不可用**：这台 Mac 有 Clash TUN 与 WireGuard 隧道，组播报 `EHOSTUNREACH 224.0.0.251:5353`。代码路径只验证了「能启动、失败时不影响其它功能」，需在正常家庭/办公网络上用两台真机验证。
  - 登录后的界面路径（侧栏「已配对设备」入口、配对弹窗、项目侧栏里的设备与任务列表、打开对端任务后的会话读写）：隔离实例停在登录页，无法自动验证。
  - 出方向身份映射的字段清单是否覆盖真实任务/会话载荷。
  - Mac ↔ ROG-9 真机；Windows 上的防火墙与 mDNS；断线重连。
  - ICE / NAT 打洞直连：未做（按方案排在后续）。

## 9. 施工中踩过的坑（都有运行时证据）

| 现象 | 根因 | 处理 |
| --- | --- | --- |
| Host 进程启动即退出，主进程报「未找到窗口 Local Host」 | `src/shared/paired-devices` 里 `import { app } from "electron"`；该文件被 Host 打包，Host 进程的 `electron` 不导出 `app` | 版本号只取 `ZCODE_VERSION`，不引入 `app` |
| 所有配对申请被立即拒绝 | acceptor 的 `savePeer` / `onPairingRequest` 是可选依赖，主进程漏传 | 补上依赖；缺依赖时打 warn 日志 |
| 握手后 RPC 永久挂起（一） | 控制端握手阶段单独解码，只取第一帧；对端的初始化消息与 hello 同包到达被吞 | 整条连接一个解码器，握手前的数据帧缓冲后回放 |
| 握手后 RPC 永久挂起（二） | 解出的明文在 RPC 协议层订阅前就被派发，`Emitter` 不为未订阅者排队 | 协议层订阅前排队，订阅后回放 |
| 两端零消息 | 目标端 Main 的 `MessagePortMain` 没有 `start()`，Host 发来的初始化一直排队 | 创建后立即 `start()` |
| 目标端收不到 Host 消息 | Host 侧端口包装只接受 `Uint8Array`，转发时发的是 `ArrayBuffer` | 发 `Uint8Array.from(...)` |
| 控制端解出 6 字节的「消息」 | 对端 Host 在端口上用的是 `MessagePortProtocol`（消息自带边界、无帧头），控制端却用 `SocketProtocol`（13 字节帧头）去读；流控控制对象也被当成字节 | 控制端改为 `MessagePortLike` 适配器 + `MessagePortProtocol`；传输层增加 `control` 帧承载流控对象 |
| 连接报「Provider Provisioning 首次同步失败」 | 控制端连上后向对端下发模型配置，目标端按设计拒绝 | 配对设备不登记 Provider Provisioning（`isPairedDeviceServerTarget`） |
| 测试实例的设备信息接口永久挂起 | 临时签名的应用访问 macOS 钥匙串被系统弹窗挡住 | 测试实例设 `ZCODE_CREDENTIAL_SECRET_FILE` |
| 改名/撤销返回成功但列表不变 | 每个调用点各建了一份带缓存的「配对设备目录」，写入与读取落在不同缓存 | 改为进程内单例（`createPairedDeviceStore`） |
| 中继鉴权总是失败 | 服务端解析 Ed25519 SPKI 公钥的 DER 偏移写错 | 逐字节比对固定的 12 字节前缀 |
| 中继鉴权在服务器侧通过，客户端却收不到回帧 | WebSocket 握手劫持来的读写器带缓冲，写帧后没有刷新 | 每帧写完后 `Flush()` |
| 经中继配对时发起方把「已批准」判为不合法 | 中继在这条消息里回了空 `requestId`，而契约要求至少 8 字符 | `requestId` 改为可选，结果只靠 `pairRequestId` 关联 |
| 经中继的通道刚建好就断（`ChannelClient disposed`） | 中继把同一设备的第二条连接当成重复上线并踢掉第一条；而每台设备按设计有 main / host 两条连接 | 连接带角色，同一角色才替换，入站只投递给 main |
| 正式安装后侧栏没有「已配对设备」入口（无报错、无日志） | 渲染层的 `platform` 不是 preload 的透传，而是 `createDesktopPlatform()` 逐个手工映射的；配对的 11 个方法只在 preload 和 `IPlatformService` 里加了，这一层没加，入口组件判断 `listPairedDevices` 为空后直接不渲染 | 在 `createDesktopPlatform()` 补齐映射。新增 bridge 的检查清单是四层：preload → shared 接口 → `desktopPlatform.ts` → Main 的 handler；「打包产物里能搜到字面量」不能证明入口会渲染 |
