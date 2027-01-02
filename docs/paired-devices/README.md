# 配对设备（多设备统一管理）

> 状态：已合入 main，并随 Fen Jue 4.0.7–4.0.10 双端发布（Mac arm64 / Windows x64）。已覆盖：局域网直连配对、局域网配对码、中枢殿中继（异地配对与控制）、撤销同步、改名、局域网发现、侧栏设备切换器。验证状态见 §8。
> 方案背景见 `documents/方案设计/多设备统一管理与配对方案.md`。

## 1. 它是什么

两台运行 ZCode 桌面端的电脑互相配对后，可以在一台电脑的项目侧栏里像操作 SSH/Server 设备一样打开另一台电脑上的项目、对话和任务。任务、文件、会话始终在目标电脑上执行；控制端只是目标 Host 的一个受限 attachment。

## 2. 不变量

- **目标端是桌面自己的 Window Host**，不是独立 daemon。独立 daemon 与桌面不共用数据目录（R3 §1），看不到桌面的项目与对话；Windows 原生也不在 Server 支持范围内。
- **私钥不离机**。设备身份是本机生成的 Ed25519 密钥对，经系统凭据加密保存；wire 上只有公钥、设备 ID、长期邀请码与密文。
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
| 统一邀请码 | `ZP3-` 长码（包含设备身份、LAN 地址候选、稳定令牌与可选中继码） | 每次由目标端用户批准 | 局域网优先，异地走中枢殿 |
| 旧版配对码 | `ZP1-` / `ZP2-` 长码或 25 位中继短码 | 用户批准 | 兼容旧版本；旧短码仍按服务端过期与单次规则处理 |
| 局域网发现 | 无需输入，在列表里点「配对」 | 用户批准 | 同一局域网，目标端在广播 |

所有入口都要经过目标端用户批准。新 ZP3 邀请码长期有效、可重复发起新申请；目标 Main 校验稳定令牌，只有目标端用户手动刷新时才轮换。服务端只保存中继码哈希和目标设备路由，不保存明文码。旧码遵循旧版过期/单次规则。

## 3.6 设备切换器（侧栏顶部下拉）

选中配对 Windows 时，设备视图还应包含它登记的 WSL 项目。目标桌面拥有入口、删除态和连接，Ubuntu Source 拥有项目、任务和运行时。控制端仅在配对连接存活期间投影这些入口，保留 Source 的 serverId、workspaceIdentity 和独立 logical session。只转发一跳，禁止返回其他配对设备、凭据和配置下发通道。旧目标不支持该投影时仍显示其本机项目。离线时使用入口缓存，身份冲突、成员移除或连接失效时禁止回退到 Windows 或 Mac 执行。配对 WSL 目标（`paired-wsl://<父设备 hostId>/<Ubuntu sourceId>`）同样不登记控制端 Provider Provisioning：模型配置归所属配对设备，由它自己的 Host 同步给 Ubuntu Source。

```mermaid
sequenceDiagram
    participant M as Mac 窗口 Host
    participant W as 配对 Windows Host
    participant U as Ubuntu Source
    M->>W: readDirectory 请求 WSL 投影
    W-->>M: 本机登记入口和当前连接代次
    M->>W: 经配对通道读取项目树、绑定工作区
    W->>U: 复用已有 Source 连接
    U-->>M: 原身份的项目、历史任务和会话事件
```

双机验收使用 paired-device-history-open.mjs 的可选第五个参数传入 Ubuntu 历史任务。Mac 选中 Windows 后分别打开 Windows 和同名 WSL 项目历史，检查历史可读、切回本机不可见、断开 WSL 后不能误开本机目录、重连恢复且不重复。移除配对后不得残留入口。

4.0.7 起取代 4.0.5/4.0.6 的「设备页 + 添加到项目列表」交互。方案见 `documents/方案设计/多设备侧栏设备切换器方案.md`。

入口在侧栏顶部导航的最上方（「新建任务」之前），是一个下拉框：`本机` + 各已配对设备（平台图标、名称、连接状态点）。选哪台设备，下方的「项目 / 任务列表」就只显示那台的内容。未配对任何设备时只显示「本机」且不可展开。下拉底部「管理设备…」打开配对管理弹窗（配对码、改名、移除）；左下角原来的配对图标按钮已移除，入站配对请求的确认弹窗仍常驻。

**「本机」视图包含 Source 主机（WSL / SSH / Docker）的项目**（2026-12-18 修正）：这些主机是本机的延伸，不进切换器（切换器只有本机 + 配对设备），因此未选设备时「本机」视图展示 `hostId === "local"` **以及所有非配对远程 host** 的项目与任务；选中某台配对设备时仍只看那台。此前「本机」视图严格只留 `local`，WSL/SSH 项目被读取后在发布层丢弃，侧栏永远不显示（4.0.7–4.2.2 的设计缺口）。

| 规则 | 实现 |
| --- | --- |
| 当前所选设备是控制端 UI 的**本地导航状态**，不持久化，每次启动回本机 | `store/pairedDeviceSwitcherStore.ts`（`selectedDeviceId: string \| null`） |
| 读取层**始终读全部设备**；只在发布给侧栏时按所选设备过滤。**未选设备 = 本机 + Source 主机**；选了配对设备 = 只看那台 | `project-sidebar/view.ts` 的 `selectDeviceView`；`useProjectTree` 的发布值是过滤后的树，`factTree` 仍是全量 |
| 角标只算当前所选设备 | 角标与侧栏蓝点同源（`ProjectDirectoryProvider`），共用过滤后的树 |
| 对端显示它的**全部**项目，不经过 `directory.entries` 门槛 | `mergeProjectTrees` 对配对设备 host 单独分支 |
| 对端项目与任务统一赋控制端的 hostId | 同上；对端树上它们的 hostId 是对端自己的 `local`，而下游 `selectProjectRows` / `projectHasUnread` / 归档检测全靠 `project.hostId === task.hostId` 匹配，两者必须一致 |
| 选中对端时隐藏「自动化」「插件市场」 | `ProjectSidebarNavigation`（它们是本机概念，产品决定） |
| 选中对端时「新建任务」落在对端 | 侧栏 `start()` 在未显式指定 hostId 时带上所选设备的 hostId；`useRootWorkspaceActions` 已支持按 `hostId` 路由 |
| 所选设备离线/连接中时列表区显示状态而不是空白 | `index.tsx` 的 `selectedDeviceNotice`，文案带设备名 |
| 设备目录与连接状态的**单一写入方是切换器**，侧栏与弹窗只读 | store 的 `devices` / `connectionStatus` |
| 对端工作区内模型目录、档位、默认模型、额度与套餐身份**一律以对端为准** | §3.7；`isPairedDeviceWorkspaceIdentity` + `useModelFactsServices` |

**配对原生项目行的 hostId 重写归控制端 Window Host 项目路由所有（2027-01-01）**：对端项目库合法返回 `hostId: "local"`；控制端 `resolveProjectHostService` 对确认为配对设备的路由（serverId 前缀 `paired-device-`），在 `readProjects` / `readTree` 返回边界把 `local` 行（项目、任务、已删除任务）重写为控制端设备 hostId，其他源身份报 `project.source-identity-invalid`。写入路径不重写。侧栏 `mergeProjectTrees` 的既有重写因此成为幂等兜底而非唯一转换点；任何消费者不得拿目标端原始行与控制端 hostId 严格比较（2026-12-31 新建任务复检因此误报 `project.not-found`，与 §9 设备页过滤是同一类错误）。配对 WSL 保留 Ubuntu Source 身份，不走该重写。

配对设备 host 的判定用 `isPairedDeviceServerTarget(host.target)`；hostId 由 `pairedDeviceHostId(device)` 推导（与 Host 侧同一规则）。

### 设备任务状态数量（2026-12-01，随 4.0.11 发布）

设备菜单每行及顶部当前设备名旁显示「执行中、待确认、已完成」的图标与数量；零项隐藏，名称可截断而计数保持完整，图标配本地化可访问名称与悬停说明。连接状态点仍独立显示。仅在线且本轮目录读取成功的设备显示计数，离线/连接中/读取失败不展示缓存任务数；本机沿用相同口径。

统计以任务为单位，按 `hostId + (workspaceIdentity?.trim() || workspacePath) + taskId` 去重。同一任务只进入一类：先判待确认（权限审批或用户输入，包括现有 pendingInteraction 投影），再判执行中（实时 prewarming/running 或后台工作），最后判已完成未查看（unreadAt，排除已知失败/中止）。归档、删除任务不计数；打开已完成任务清除未读后数量减少。不得按 tasks-index 残留 running 状态推断实时执行。

统计唯一输入为 ProjectDirectoryProvider 已有的「叠加实时 activity 后、按当前设备过滤之前」的全量目录。计数是只读派生 Context，不写入 Zustand、数据库，不新增远端轮询或会话连接。切换设备只影响顶部所显示的设备，不影响菜单中其他在线设备统计，也不改变任务栏只统计当前设备的既有规则。

```mermaid
flowchart LR
  H[既有 Host 任务树与实时 activity] --> O[ProjectDirectoryProvider 全量目录]
  O --> C[按 host 与任务身份派生计数]
  C --> M[设备菜单与顶部当前设备]
  O --> F[当前设备过滤]
  F --> S[侧栏与原任务栏角标]
```

验收使用隔离浏览器夹具：两台在线设备独立计数、相同路径和 taskId 的不同设备不混算、重复行去重、待确认优先、后台工作、历史 running 不误计、归档/失败排除、未读清除、离线与重连、切换设备、深浅主题、中英文、390px 布局与长名称。沿用 desktop-continuous / web-remote-replayable 的现有目录恢复链路，不变更协议和 owner/lease。

## 3.7 模型、额度与套餐身份的归属（2026-12-07，未发版）

对端工作区里，凡是「任务实际用谁的模型、花谁的额度」的事实一律以对端为准；界面偏好与账号操作仍归控制端。

| 事实 | 归属 | 说明 |
| --- | --- | --- |
| 模型目录、供应商分组、思考强度档位 | 对端 | 一直如此：工作区级 `modelSelectionService` 取自配对连接，`useModelSelectionServiceView` 没有回落本机的路径 |
| 新建任务默认模型 | 按对端目录解析 | 控制端保存的「最近提交」偏好先经对端目录校验；不在目录里或档位失效时改用对端首选模型 |
| 剩余额度（5 小时 / 工具调用）、套餐身份、账单折扣、供应商域与连接方式选择 | 对端 | 套餐切换直接在对端设置与连接快照上读写；配对设备不使用控制端 Provider Provisioning |
| 对端离线或读取失败 | 显示不可用或报错，**不回落本机** | 回落会让界面静默显示错误的额度 |
| 登录、购买/升级弹窗、设置页、消息流显示偏好 | 控制端 | 不变 |
| 侧栏底部用量摘要 | 控制端 | 它是控制端自己的账号用量，不在对端工作区内 |

只对配对设备生效。远程 SSH / Source 工作区保持现状（额度权益归控制端账号，base host 才是权威），本次不改。

```mermaid
sequenceDiagram
    participant UI as 对端工作区的会话面板
    participant CH as 控制端 Host
    participant TH as 对端 Host
    UI->>CH: usage-stats / provider-settings / setting.get（经配对通道）
    CH->>TH: 转发
    TH->>TH: 用对端自己的账号与供应商配置查询额度
    TH-->>CH: 对端额度、对端供应商设置
    CH-->>UI: 结果
    Note over UI,TH: 对端不可达 → 工作区服务是断连代理，读取报错即显示不可用，不读本机
```

所有者与边界：

- 判定：`isPairedDeviceWorkspaceIdentity(identity)`（`packages/shared/src/paired-devices/session.ts`），身份的 authority 以 `paired-device-` 开头即为对端工作区。
- 服务归属只有一个出口：`useModelFactsServices(workspaceIdentity)`（`packages/ui/src/hooks/useModelFactsServices.ts`）。对端工作区返回工作区级服务（即 `ServiceProvider` 上下文里的对端代理，未就绪时是断连代理），否则返回 `baseWorkspaceServices`。归属变化时打一条 info 日志 `[model-facts] 服务归属`。
- 取用方：`SessionPane` 的账单折扣、套餐身份快照、额度横幅；`V4ComposerToolbar` 的模型弹层额度；`useV4SessionQuotaBanner` 的供应商设置。供应商设置在对端工作区改用 `useProviderSettingsServiceView(对端 providerSettingsService)`，不再读控制端根环境快照。
- 额度缓存键带上对端作用域：同一渲染进程里本机与对端的额度快照不共用落盘缓存与共享请求。
- 对端的 API Key 不出对端：控制端只拿对端 Host 算好的结果（现有通道已拒绝凭据读取）。

### 3.7.1 对端工作区的附件上传走字节通道（2026-12-29 修订，未发版）

对端工作区（`remote:server:paired-device-*`）的 composer 附件**不走 `transferService.stage`**。控制端必须读取用户授权的附件内容，经配对转发通道分块上传到目标 CLI session artifact；消息引用只能使用目标端返回的 artifact URI，绝不能把控制端 `localPath` 作为对端可读引用。适用图片、视频、PDF、普通文本、Office 与任意二进制 MIME，不按附件类别走路径直传。

单件上限为 **100 MiB**。上传遵循 1 MiB 物理请求上限，默认 decoded chunk 384 KiB；目标 CLI 以磁盘 staging 接收，检查会话/连接归属、分片顺序、总字节及 SHA-256 后才写入原始字节 artifact。全进程 staging 上限 256 MiB、上传事务 TTL 5 分钟；abort、过期、连接/会话关闭和进程重启都清理未提交 staging。超过 100 MiB、控制端无法读取、目标不支持此上传用途或校验失败时，附件进入明确失败态并阻止发送，保留正文/草稿；不得回退成看似 ready 的控制端路径。

CLI 保留 artifact URI 作为 session 事实。普通文件和超过媒体 inline 预算的附件在目标端物化为 session 管理的文件路径，按原文件名安全保留扩展名，Agent 通过现有文件工具读取。小型图片/PDF/视频按既有媒体能力投影；大媒体只提供可读文件引用，不承诺每种模型原生解析，也不把大文件整体放进模型请求。历史 data-URL artifact 与现有 session-owned ref 继续可读。

```text
Composer File / 用户打开文件的受限 source
  → paired composer begin/chunk/commit（每个物理 envelope ≤1 MiB）
  → 目标 CLI 磁盘 staging（≤256 MiB，总量；单件 ≤100 MiB）
  → 校验并写 session 原始 artifact
  → AttachmentRef(zcode-artifact://...)
  → CLI/core 物化目标端文件路径
  → Agent 文件工具读取
```

原因：配对 attachment（被访问端 scope）暴露的 `IPromptAttachmentTransferService` 是被访问端本机零拷贝实现，`stage` 不会跨设备搬运字节；其返回的控制端路径在对端文件系统没有意义。已有 20 MiB/64-chunk V4 上传事务及 CLI 内存 staging 也不足以安全承担 100 MiB，因此 paired composer 使用独立上传用途与磁盘 staging。20 MiB 原边界继续约束 bot/topic/workflow 等非 composer 上传。SSH / Source 工作区不受影响（仍走 stage）。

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
       （任一校验失败：hello-reject{reason} ──▶ 随后关流；见下）
                                      AttachServicePort{paired-device} ──▶ ChannelServer
  ChannelClient ⇄ AEAD 帧 ⇄ ────────▶ MessagePort ⇄ ─────────────────────⇄ 服务
```

- 会话密钥：X25519 ECDH + HKDF，收发方向各自派生；AES-256-GCM，nonce = 4 字节保留 + 8 字节大端 counter。
- 重放防护：每个方向 counter 严格递增，重复或回退即终止连接；握手失败只关闭该连接。
- **握手拒绝回传原因**（2026-12-20，方案 §8.4 D1）：目标端在回出自己 `hello` **之前**校验发起端 hello，失败时先写一帧 `{ type: "hello-reject", reason }` 再半关闭（`end()`，让帧先发出去），不再直接 `destroy()`。`reason` 是封闭枚举（`notPaired` / `revoked` / `productMismatch` / `badSignature` / `identityMismatch` / `malformed` / `unsupportedProtocol`），定义在 [packages/shared/src/paired-devices/session.ts](../../packages/shared/src/paired-devices/session.ts) 的 `deviceSessionHelloRejectFrameSchema`，三端共用。发起端据此抛 `paired-device.handshake.rejected.<reason>`，属于永久错误，**不换路**（对端可达且已明确拒绝，经中继到的是同一台设备），重连循环随即按终态上报。**不签名**：这条帧只让发起端放弃，不赋予任何权限，伪造它的最坏后果等同于掐断流；未认证帧只用于「放弃」，发起端收到后必须关流并失败。只回传这七类「重试结果恒定」的拒绝，目标 Host 不可用等内部错误仍直接关流。**兼容**：旧发起端把拒绝帧当未知帧类型，走既有的「期望 hello」分支，行为与此前一致；旧目标端不发拒绝帧，新发起端照旧等超时。两端可分别升级（隔离实例实测，见 §8）。
- **多设备并发互联（2026-12-09）**：目标端不设已配对设备的并发连接数量上限。不同 `deviceId` 的桌面控制端（v1）各自持有独立的 `MessagePort` 与 Host `paired-device` attachment（独立的 `ChannelServer`、`connectionScope` 与 `PairedDeviceWorkspaceIdentityMapper`），并发访问互不挤占、互不影响；仅**同一 `deviceId`** 重连（如断网恢复或切承载）握手就绪后，以 `reason=superseded` 替换该设备自己的旧连接。手机控制端（v2，`mobilePeers`）继续独立无上限并发，与桌面控制端互不占用槽位。目标 Host 的 `onProjectDisplayOrder` 仅允许本机 `local` attachment 写入，避免多台远端控制端改写目标机本机项目排序。
- **承载选择（2026-12-26，P2P 接入中）**：控制端先尝试 LAN，握手前不可达/超时后尝试 relay 信令协商的 P2P DataChannel，P2P 在 5 秒内未完成设备签名 hello 时只回退一次到 relay；LAN/P2P 的明确签名、身份、产品或 `hello-reject` 错误终态不换路。三种承载均适配同一会话层字节流（`net.Socket` / `RelayStream` / DataChannel adapter）。P2P 规格与未验项见[安全规格](./p2p-nat-traversal.md)。
- **按承载累计会话字节（2026-12-31）**：只由控制端连接 owner 在统一会话数据边界计数：Desktop `openSession` 的 `MessagePort` data bytes、Android `EncryptedDeviceStream` 交付/发送的业务 bytes；按每条物理连接实例记录 transport、方向和累计字节，会话存活期间每 1 小时输出一次累计快照（`trigger=interval`），连接关闭时再输出最终汇总（`trigger=close`）。同一 `connectionId` 的日志都是自会话开始的累计值，不直接相加；用最新快照或相邻差值分析。计数口径是会话应用帧字节（发送在加密前、接收在解密后），不是网卡 wire bytes；不把两端日志相加，不统计 hello、probe、ICE/STUN、P2P 信令或纯流控帧。它用于计算逻辑 P2P/LAN/relay 占比，不代表对端确认接收或阿里云计费字节。仅日志观测、不落盘、不投影到 UI；隐私边界见 [P2P 安全规格](./p2p-nat-traversal.md) §4。
- **桌面移动换网（2026-12-30）**：Main 在系统 resume 时通知各窗口 Host（严格空载荷消息 `paired-system-resumed`）。Host 沿用 10 秒接口地址检查。唤醒或地址变化 → 每条配对连接唤醒已有退避，在线时提前执行现有认证心跳并请求一次选路探测 → 沿用原有切换门禁和故障恢复。心跳在途时合并请求，不重置失败计数。换网前未完成的探测结果作废，合并后重测。健康连接不因事件本身被销毁。手机沿用前台心跳。
  - 验收：公司合盖、家庭开盖及反向移动，核对每个目标独立探测；同地址唤醒也触发检查。连续事件不并发建连，旧探测不计入新网络失败，关闭窗口后不再触发。移动端 Wi-Fi/蜂窝切换后回前台验证会话恢复。
- **周期探测与切换（2026-12-27）**：上述顺序只在建连/重连时生效；连接在线期间此前没有任何机制重新探测，落在中继上的连接会一直停在中继直到断开。现在控制端 Host 在连接在线时**每 5 分钟**对三种承载各做一次**只探测不 attach** 的往返测量，按下面的规则切换：
  1. **探测帧**：`{ type: "probe", nonce }` → 目标端回 `{ type: "probe-ack", nonce }` 后半关闭，**不 attach、不握手、不查配对目录、不改任何状态**（否则每轮探测都会在目标端建 attachment，入端列表随探测抖动）。`nonce` 为 8–80 字符字符串，不合法按 `malformed` 回传拒绝帧。探测在 `hello` 之前处理，LAN / relay / P2P 三条入站路径共用。**已知边界**：probe 未经认证，目标端只回显调用方自己给的 nonce、不泄露任何状态，连接即关；旧目标端不认识该帧（回拒绝帧或直接关流），控制端按该承载不可用处理。
  2. **延迟口径**：`probe → probe-ack` 往返毫秒数，**不含建连与 P2P 协商**；超时 3 s 按不可用。当前连接就在 P2P 上时不重新协商（每个对端同时只允许一个协商，§3），按「可用、延迟未知」处理；从其它承载测得的 P2P RTT 不跨物理连接代次缓存，也不另开协商或记作当前连接探测失败。该连接是否仍活由 §7.3.1「会话活性」的会话心跳证明。
  3. **期望承载 = 优先级为主、延迟做门槛**：在「延迟 ≤ 本轮最低延迟 + 150 ms」的可用承载里取优先级最高的（LAN → P2P → relay）；延迟未知的当前承载永远在门槛内。没有门槛时中继比 P2P 快几毫秒就会来回切换，而每次切换都是一次会话换代。
  4. **主动切换按目标连接判断**：仅查询该设备已绑定 workspace 的活动任务投影，活动、查询失败或检查期间绑定发生变化则延至下轮。该快照仅减少中断，不锁住命令受理。故障恢复不受限。指定承载的桌面 hello 外层携带 `waitForHost: true`，不改变签名 hello。新版目标认证后暂存一个候选 → 请求 Host attachment → 首个 Host RPC 二进制帧到达后回 hello 并替换旧连接。提前关闭、撤销、超时、Host 端口失败均清理候选。旧端忽略提示，沿用旧恢复路径。首帧不能保证对端收到，仍可能需要重连。切换由当前物理连接 owner 串行执行。先尝试建立指定承载的新连接；只有新连接完成设备签名 hello 且仍属于本轮物理连接代次，才开始交接。交接时先按 recoverable 关闭通知注册表，让会话脱离旧 attachment，再用同一换代待办重建 services、遥测、订阅和注册表会话。**切换会中断一次**：UI 侧订阅/流按既有可恢复语义重建，依赖目标 Host 为事实源。新连接失败时保留仍活的旧连接；如果旧连接已因目标端 `superseded` 而关闭，则立即回到 §7.3.1 退避重连，不能把已关闭连接保留为 online。探测或建连的迟到结果若属于旧连接代次，丢弃，不更新当前延迟、失败计数或连接状态。
  5. **僵死判定**：当前承载**连续 2 轮实际探测失败**即视为僵死，不再等空闲窗口，直接 dispose 当前连接走 §7.3.1 的退避重连瀑布（下一次建连自然从 LAN 重新开始）。计数只属于当前物理连接代次；断开、重连或切换成功后清零。决策只在本轮当前承载的探测结果确实失败时累计僵死证据；当前承载本轮未被测量（当前 P2P 占着协商槽）时，调用方残留的计数也不能判它僵死。当前在 P2P 上时不重新协商，**不能靠周期探测判定该 P2P 连接僵死**：任何承载上当前连接的活性都由 §7.3.1「会话活性」的会话心跳证明，DataChannel 半开时没有 `close` 事件，不能只依赖它（2026-12-29）。没有 P2P 历史 RTT 不构成失败。
  6. 探测错误只是测量结果，**不进入**永久错误判定；多窗口下每个窗口 Host 各自探测（同设备最多 N 窗口 × 3 次 / 5 分钟探测帧）。一次探测轮次只由当前连接 owner 承载；轮次开始时捕获物理连接代次，完成时再次核对，旧代次迟到回调不提交结果。决策逻辑是纯函数 [transportPolicy.ts](../../packages/desktop/src/shared/paired-devices/transportPolicy.ts)，探测与切换在 [pairedDeviceConnection.ts](../../packages/desktop/src/host/pairedDeviceConnection.ts)（`probePairedDeviceTransport`、`connectPairedDevice({ transport })`）与 Host 配对分支（§7.3.1）。
- **局域网地址是候选，不是事实（2026-12-20，一期）**。局域网地址会变，任何一侧都不得把「配对那一刻记下的地址」当成事实。候选有三个来源：配对码（初值）、局域网发现（§7.1，桌面与手机都接入）、**地址通告**（本次新增：目标端在已认证的手机会话里告知自己的当前可达地址）。规则四条，桌面与手机共同遵守：
  1. 候选是否可用只由握手证明——沿用下一条「1.5 秒内收到对端握手」。地址本身不被信任：冒充者过不了握手中的对端公钥校验，验签失败不换路。
  2. 控制端按最近排序逐个试 LAN 候选；LAN 不可用后尝试 P2P，协商与 ICE 使用固定 5 秒 budget，超时、UDP 不可用或对端不支持即关闭候选承载。
  3. Relay 是唯一兜底：P2P 失败后只打开一次现有 relay byte stream；经 relay 连上后目标端会再通告一次地址，下一次连接仍先试 LAN。
  4. 刷新候选只改记录里的地址字段，不整条覆盖（桌面端 D3 的教训）。
  **地址通告的线格式**：`{ zcode_type: "paired-device-session-endpoints", endpoints: [{ host, port }] }`，定义在 [session.ts](../../packages/shared/src/paired-devices/session.ts) 的 `mobileDeviceSessionEndpointsSchema`（host 只允许 IPv4 字面量，最多 8 条）。只在已认证的 AEAD 数据通道内发送，与保活 ping/pong 同类，不进入 Host/Web 业务。目标端只向手机会话（v2）发送，桌面对桌面不发（桌面之间由 §7.1 的发现刷新）。旧版手机把它当普通数据帧转给内嵌网页，网页对非业务载荷静默丢弃；新版手机连旧桌面收不到通告，行为与之前相同。
  **桌面地址刷新（2026-12-29）**。Main 只在配对目录写队列内更新仍匹配的设备地址。Host 每次初连、重连、探测和指定 LAN 切换时按 deviceId 重读记录，优先使用 `lanEndpoint`，缺失时才回看目标 URL。`relay:0` 只表示 URL 没有候选。没有候选和探测失败分开记录。验收时保持旧 URL 不变，补入或更换候选后下一轮须向新地址探测，空闲时经身份握手再切换。

  **实现落点（一期）**：目标端 [mobileSessionEndpoints.ts](../../packages/desktop/src/main/paired-devices/mobileSessionEndpoints.ts)（`inboundAcceptor` 在手机会话握手后调用；`peer attached` 日志带 `transport=lan|p2p|relay`）；手机端 `lan_candidates.dart`（候选表与合并规则）、`lan_dial.dart`（按序尝试与预算）、`session_page.dart`（拦截通告）、`device_store.dart`（`refreshLanCandidates`，只改地址字段）、`lan_discovery.dart` 与 Kotlin `LanDiscoveryChannel.kt`（手机端 mDNS 发现，规则见 §7.1「手机端发现」）。**桌面拨号侧未改**，仍只试发现刷新的那一个 `lanEndpoint`；候选遍历与总预算目前只有手机端实现。测试：桌面 `mobileSessionEndpoints.test.ts`、黄金样例 `sessionEndpoints` 段（TypeScript 与 Dart 合同测试各断言自己的一侧；Go 中继不读这一段）、手机 `lan_candidates_test.dart`。**真机端到端未验**（需要 Mac 与手机都装新版）：预期第一次 `transport=relay`、第二次 `transport=lan`。
- **局域网「可用」的判据是对端握手，不是 TCP 连接成功**（2026-12-06）：Clash TUN 一类的本地虚拟网卡会就地应答连接请求，对端不可达时 `connect` 仍然成功，之后代理才关闭连接。所以 LAN TCP 建好后必须在 1.5 秒内收到对端 hello 才认定可用；此前关闭、出错或超时就销毁并进入 P2P 尝试。P2P 不可用时才进入 relay；中继也不可用时抛中继侧错误。握手完成后的断开仍按 §7.3 的退避重连处理。
- **手机端（`apps/fenjue-mobile`）同一判据并按 LAN→P2P→relay 选择**：每次连接或重连，Android 通过 `dev.fenjue.mobile/lan_networks` 的 `prefixes` 返回当前非 VPN Wi-Fi/以太网 IPv4 CIDR 列表。手机仅在本轮优先尝试同网段地址，两组内部保持原序，读取失败或无匹配时沿用原序，不改候选存储。验收时两个不可达虚拟地址在前、同网段地址在第三位，应先握手第三个地址；换网后重新计算。LAN 候选仍使用 1.5 秒握手判据与 3 秒总预算；候选失败后走 5 秒 P2P attempt，再走一次 relay。LAN/P2P 收到签名、身份、产品、role 或 `hello-reject` 错误均直接报错，不换路。局域网配对仍按原规则：申请发出后一个字节都没收到连接就断开，视为局域网不可达，回落中继配对；收到过字节之后的断开仍按配对失败处理。
- 目标端必须有运行中的主窗口（Host 随窗口存在）；关窗后不可控。

### 4.1 v4 握手在配对连接上的归属（`trusted-host-relay`）

控制端界面对目标端会话的 v4 调用（`subscribeConversationV4` 等）由**控制端 Host 转发**到目标端
Host；hello/clientHello 没有workspace 参数，会被第一跳的 connection scope 就地消费
（`zcodeAgentConnectionScope.helloConversationV4` 置 `helloIssued` 即返回），**永远不会到达目标端**。
目标端桌面 Host 的入站 scope 若按默认 `terminal-client` 角色创建，就会要求「这条转发连接上先
hello」，而 hello 永远来不了 → 所有 v4 调用 `fault.connection.handshakeRequired`，对端会话面板
永远打不开（4.0.8 真机：ROG 打开 Mac 会话 100% 复现）。

修复语义与 Source Server（server-core）对受信中继的处理一致：**配对入站附件的 connection scope
以 `trusted-host-relay` 角色创建**（`host/index.ts` 的 connectionContext）。依据是配对通道的信任
等级：目标端 acceptor 先完成设备签名握手（目录内公钥验签 + 已配对校验）才 AttachServicePort，
其上的 ChannelServer 连接只可能来自已认证的配对对端——控制端 Host 是下游 UI 的可信中继，与
server-core 的 WS role header 同一信任层级。local renderer 的连接不受影响（仍是 terminal-client，
自己 hello）。

## 5. workspace identity 映射（非对称）

目标端 Host 在 paired attachment 的 `ChannelServer` 外层做映射（`host/pairedDeviceWorkspaceIdentity.ts`）：

- **入方向**（控制端 → 目标）：identity 带独特前缀，整串与 `sessions-index/<id>`、`workspace-config/<id>` 复合串都替换为真实路径。
- **出方向**（目标 → 控制端）：只改写复合 topic 串与 `workspaceId` / `workspaceKey` / `workspaceIdentity` 字段。canonical key 是裸路径，若整串替换会把文件路径、Git root、cwd 改写成 identity。
- 登记：控制端经 `source-server-workspace.resolveWorkspace({workspacePath})` 触发，目标端同时登记发来的路径与 realpath（后者仅用于出方向）。
- realpath 别名不能覆盖 identity → 请求路径的入站映射。Windows 的正斜杠请求路径和原生反斜杠
  realpath 是同一目录的两种表示，但 Host/CLI 的身份 key 仍须保留原请求表示，不能全局归一 key。
  登记别名后，入站 `workspaceIdentity`、`workspaceKey` 与复合 topic 仍落到请求路径；返回的
  原生路径身份字段和 topic 可以折算回同一远程 identity，普通文件路径不改写。
- 目标 Host 解包后，若已登记的配对 identity 正好等于该请求的本地 workspacePath，且没有
  remoteSessionId，适配器省略冗余 workspaceIdentity，恢复本地路径 fallback 的原生语义。
  精确 workspaceKey 不变；未知 identity、不同路径的显式 identity 与 remoteSessionId 不改写。
  不能把路径 fallback 变成显式身份：前者允许既有 CLI 目录归属证明，后者要求持久化身份精确相同。
  冷恢复继续通过现有本地分支传递当前 workspace，不修改 Host/CLI 的归属守卫或旧 Source 分支。

  ```text
  控制端远程 identity → 配对适配器 → 目标 Host 本地路径 fallback
                                     ↓ V4 查询 + 当前 workspace
                              CLI 冷恢复并回调相同 workspaceKey
                                     ↓
                              Host 精确 owner/session 校验
  ```

  workspace 事实和 session 生命周期仍归目标 Host/CLI；不改变 owner/lease、stale run 校验、
  桌面 continuous 或手机 replayable 投递语义。验收必须冷启动再打开历史会话，热 runtime 命中不算。
- 分片 topic 帧复用 `mapTopicWireEvent` 的重组与重编码，不另写一套。
- **authority 取「被访问设备」**：身份串是 `remote:server:paired-device-<被访问设备 id>:<path>`。
  控制端按目标端 id 派生（`buildPairedDeviceServerTarget` 的 `serverId`），目标端必须用**自己的** id 派生，
  否则两端算出的 authority 相反、同一 workspace 得到两个身份。scope 因此带两个设备 id：
  `deviceId`（对端/控制端）与 `localDeviceId`（本机/目标端）。

> 出方向字段清单是否覆盖真实 RPC 载荷尚未经端到端验证，见 §8。

## 6. 代码地图

| 位置 | 职责 |
| --- | --- |
| `packages/shared/src/paired-devices/` | wire 契约：设备记录、配对码、中继消息、会话帧、server 目标表示 |
| `packages/shared/src/validation.ts` | `windowHostAttachmentScopeSchema` 的 `paired-device` |
| `packages/desktop/src/shared/paired-devices/` | 进程无关部分：设备身份、会话加密、帧编解码、配对设备目录、配对发起（独立工程 `tsconfig.paired-devices.json`） |
| `packages/desktop/src/main/paired-devices/` | 目标端入站 acceptor（握手、配对裁决、端口转发） |
| `packages/desktop/src/main/paired-devices/pairedDeviceService.ts` | Main 侧配对服务（2026-12-19 起）：acceptor 依赖接线与端口回退、长期邀请码凭据、Main 角色的中继客户端、局域网发现与 `lanEndpoint` 回写、配对码生成、入站审批队列，以及全部配对 renderer IPC 的 handler。入口只负责构造与挂载 |
| `packages/desktop/src/main/index.ts` | 构造并挂载配对服务、在 `will-quit` 释放；手机 v2 入站会话（`onMobileSession`，与官方远控共用窗口 Host attachment）仍留在入口，通过依赖注入给服务 |
| `packages/desktop/src/host/pairedDeviceConnection.ts` | 控制端连接：握手 + RPC 通道，合成 `serverInfo` |
| `packages/desktop/src/host/pairedDeviceWorkspaceIdentity.ts` | 目标端 attachment：identity 映射、`resolveWorkspace`、凭据与下发通道拒绝 |
| `packages/ui/src/paired-devices/` | 侧栏入口、设置页设备管理、入站配对裁决 |
| `packages/shared/src/paired-devices/session.ts` 的 `isPairedDeviceWorkspaceIdentity` | 身份是否属于对端工作区（§3.7） |
| `packages/ui/src/hooks/useModelFactsServices.ts` | 模型与额度事实的服务归属唯一出口（§3.7） |

## 6.1 设置页管理与统一配对码（2026-11-30）

- 配对管理集成到「设置 → 远程设备」正文，复用页面布局、设备行与状态样式；侧栏「管理设备」
  直接导航到该设置分区。已有 SSH/WSL/Docker 管理与升级语义保留，配对电脑不进入 Source 升级流程。
- 打开设置页时自动显示本机配对码，不需先点生成。邀请码由 Main 进程在系统凭据中唯一保存；设置页卸载、重进、重渲染、应用重启和中继重启都复用同一码。只有用户点「刷新配对码」才轮换邀请码并使旧码失效。
- 邀请码长期有效、可重复发起配对；每一次配对申请仍必须由目标电脑用户明确批准。中继只持久保存邀请码哈希到目标设备的路由映射，目标 Main 再校验邀请码。中继地址与附近设备放入折叠的连接选项。
- 新码 `ZP3-` 自包含 LAN 路由/稳定令牌与可选 relay 码，复制内容与展示值一致。生成时同时注册两条
  路由，界面不让用户选择承载。解析旧 ZP1/ZP2 与旧 relay 短码；升级后旧目标端内存令牌已失效，配对需使用新 ZP3。旧客户端不能读取新 ZP3。
- Main 的系统凭据是稳定邀请码令牌的唯一事实源。刷新时轮换令牌并同步更新中继邀请码；LAN 和
  relay 请求都携带同一令牌，目标 Main 校验通过后仍逐次要求用户批准。令牌不进日志；入站确认在 Root 只挂载一份。
- 消费端先尝试 LAN，仅在尚未发送申请的 TCP 连接不可达时改走 relay；一旦已发送申请，
  拒绝、无效响应、审批超时均为终态，不跨链路重复弹申请。relay 返回设备必须与统一码设备一致。
- 无 relay 时同一种 ZP3 码仍可用于可达 LAN；无可用路由明确失败。刷新后旧码不得建立配对；未知格式不发网络请求。不改变配对完成后的 owner/lease、会话与两种投递语义。

```text
设置页挂载 → Main 读取系统凭据邀请码（首次时生成）→ 展示一个稳定 ZP3 码
点击刷新 → Main 轮换令牌并更新中继哈希路由 → 新旧码交替
输入 ZP3 → LAN 可达？→ 校验稳定令牌 → 用户批准
                  否 → relay 转交同一令牌 ────────┘
侧栏管理 → settings intent → 远程设备页；UI 不持有第二份配对事实
```

验收：设置页首次加载自动显示一份配对码；离开再进入、应用/中继重启、重复读取和多次成功配对都保持相同，手动刷新才变化；刷新后旧码不可用；每次申请仍需批准；侧栏管理进入设置而非弹窗；一份复制动作；成功添加后设备只出现一次；改名/移除
即时同步；Root 只有一份入站批准；LAN/relay/无 relay、拒绝、重复申请、手动刷新后旧码拒绝、旧码输入分别验证。
覆盖深浅主题、中英文、窄窗口；切换至远端会话后仍管理本机设备。新增 App 单测不作为入口，
用浏览器/E2E 与可重复的真实传输场景验证。

配对批准时序：收到配对帧后结束连接握手计时，由配对专属 60 秒时限管理批准等待；LAN 和 relay 都先持久化目标端设备目录，再发送批准成功，Renderer 目录刷新只能发生在持久化完成之后。

未配对设备时，侧栏设备菜单也提供「管理设备」入口，导航到设置页完成首次添加。

### 桌面设置页布局约束

- 配对管理是「设置 → 远程设备」正文中的桌面内容，与 SSH/WSL/Docker 连接管理处在同一页面滚动流；不得另开独立弹窗或另造设备入口。
- 本机身份与连接端口保持轻量摘要。稳定配对码区使用二维码和码值操作并列的双栏布局：二维码为辅助视觉（不超过 192px），码值、复制、有效性说明与刷新操作同组呈现。窄窗口时自然折为纵向布局。
- 「添加设备」使用一行码值输入和配对操作；窄窗口允许换行。已配对设备采用紧凑行卡片，设备名、控制端角色、LAN/中继地址、连接状态和移除动作层次清楚，改名入口紧邻设备名，不以大面积深色块或过高留白分隔。
- 连接选项默认折叠。所有表面、文字和边框遵循 `DESIGN.md` 与语义主题 token，在 Zai Light / Zai Dark 下均可读；国际化长文本不得挤压状态和主要操作。
- 本节是展示规则；稳定码所有者、批准流程、连接/重连与设备目录写入语义不变。验收桌面宽窗口、窄窗口、深浅主题及大量已配对设备时的列表密度与操作可达性。

入站 UI 按 `pairRequestId` 隔离裁决中的状态；旧请求完成只清理同一请求，不能清掉后来到达的申请。

### 6.2 仅控制端设备的连接状态（2026-12-09）

**问题**：设置页设备行的状态直接读切换器 store 的 `connectionStatus`，而该表只为可被控设备（`clientRole !== "controller"`）维护——
切换器本就不列出仅控制端设备。手机连入本机并在使用时，设备行仍显示「未连接，会自动重试」；这句话对仅控制端也不成立：
连接由对方发起，本机不会去重试它。

**规则**

| 关注点 | 所有者与约定 |
| --- | --- |
| 入站对端在线状态 | 唯一所有者是 Main 的 `inboundAcceptor`（桌面 `desktopPeers` 与手机 `mobilePeers`）。对端握手并挂到 Host 后视为在线，连接关闭（`closePeer`，含同设备重连替换、撤销、acceptor 停止）后视为离线。 |
| 读取方式 | `listPairedDeviceInboundPeers` 返回快照 `{ deviceIds }`（去重，按 `deviceId`）；`paired-device-inbound-peers-changed` 事件不带载荷，只通知「快照变了」，界面收到后重新读取。界面必须**先订阅、再取快照**：两者之间发生的变化由事件触发的重读覆盖，最坏多读一次；反过来（先取后订阅）会漏掉窗口期里的变化。读取结果带请求序号，迟到的旧快照不覆盖新结果。 |
| 界面口径 | 设备行对 `clientRole === "controller"` 的设备改读入站快照：在其中显示「已连接」，不在其中显示「未连接」。可被控设备继续读切换器 `connectionStatus`，侧栏切换器行为不变。 |
| 平台差异 | 通道为可选能力；Web/远端等未提供时，仅控制端设备不显示状态文案，不得回退成「未连接，会自动重试」。 |

**验收（可重复的运行时场景）**

1. 手机经中继连入并在使用：设置 → 远程设备里该手机行显示「已连接」，状态点为在线色。
2. 手机断开（杀进程或断网）：不重开设置页，该行在连接关闭后变为「未连接」。
3. 先连入手机再打开设置页：行状态直接是「已连接」（打开即读快照，不依赖之后才有事件）。
4. 可被控设备的行状态与侧栏切换器、设备任务计数不因本节改动变化。

**已知边界（未改，未验证）**：这里显示的是传输层连接状态。主窗口关闭而应用未退出（macOS 关窗后常驻）时，手机的会话会被回收，但连接可能仍保持到手机自行断开或重连，期间状态仍为「已连接」。该生命周期问题早于本节存在，不在本次改动范围内。

**验证方式**：工程回归见 `packages/desktop/test/pairedDevicesMultiPeer.test.ts`「入站对端在线状态」；真机场景用
`packages/desktop/test/e2e/remote-control/connection/manual-review/pending/paired-device-controller-status.mjs`（需要一台已配对且能连入本机的手机）。

## 7. 中枢殿中继

| 项 | 值 |
| --- | --- |
| 源码 | `services/device-relay/main.go` + `stun.go`（仅标准库，静态编译单二进制；无 `go.mod`，构建/测试须显式列出文件） |
| 部署 | `aliyun-hz`（47.93.185.158）：`/opt/zcode-device-relay/device-relay`，systemd `zcode-device-relay.service`（动态无特权用户、独立 state 目录、开机自启） |
| 对外 | 经现有 nginx 站点的 `/paired-relay/` 路径转发到 `127.0.0.1:48731`（阿里云安全组未开 48731，所以用 80 端口的路径） |
| 默认地址 | `ws://47.93.185.158/paired-relay/v1/ws`（`DEFAULT_PAIRED_DEVICE_RELAY_URL`） |
| 覆盖 | 设置里填中继地址（存系统凭据密文 `paired-devices:relay-url:v1`；留空=显式关闭）；或环境变量 `ZCODE_PAIRED_DEVICE_RELAY_URL` |
| P2P STUN | drop-in `zcode-device-relay.service.d/stun.conf`：`Environment=RELAY_STUN_LISTEN=0.0.0.0:3480`；阿里云安全组放行 **UDP 3480**。3480 为部署约定，与桌面 `SELF_HOSTED_STUN_PORT`、Android `_selfHostedStunPort` 一致（改端口三端同步）。未配置该变量时 relay 不开 UDP。 |
| 构建 | `cd services/device-relay && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 mise x go@1.27.4 -- go build -trimpath -ldflags "-s -w" -o ../../build/device-relay-bin/device-relay-linux-amd64 main.go stun.go`（与线上历史构建参数一致；新增非测试 `.go` 文件时一并列入） |
| 回滚 | `systemctl disable --now zcode-device-relay`；nginx 站点有 `fenjue-releases.bak-paired-relay-*` 备份；STUN 回滚删掉 `stun.conf` 后 `systemctl restart` |

中继职责严格限定为：设备鉴权与登记（Ed25519 签名挑战，公钥不可经中继替换）、长期邀请码哈希路由、配对申请转交、在线状态、设备间字节流转发、撤销配对。**它看不到 RPC 内容**——转发的字节已经过设备间端到端会话加密。状态文件只存设备公钥、配对关系与邀请码哈希路由。

每台设备对中继保持两条连接，用角色区分：`main`（主进程，接收配对申请与入站字节流）与 `host`（发起出站连接）。同一设备同一角色只保留一条连接，入站消息只投递给 `main`。

字节流必须绑定创建时的两条具体已鉴权连接（发起连接 → 目标 main 连接），而不是只记设备 ID
再按当前在线表查找。另一角色关闭不影响该流；旧连接的迟到 frame/close/disconnect 不得写入、
关闭或继承新连接的流。连接替换后只清理旧连接拥有的流；撤销配对仍按设备关闭双方全部流。
中继服务端不对单设备的并发流数量设硬上限（2026-12-09 移除历史 `maxStreamsPerDevice = 8` 限制），
仅保留单消息/单块大小与配对请求频率的协议安全边界；客户端中继（`relayClient`）按对端 `peerDeviceId`
追踪各条流，收到单设备 `revoked` 通知时仅关闭与该 `byDeviceId` 关联的流，不得误杀其他已连接设备的流。

**中继连接心跳与半开检测（2027-01-02）**：`relayClient` 在当前 WebSocket 收到 `auth_ack` 后视为在线，并每 20 秒发送
`{ type: "ping", clientTs }`，中继原样回 `{ type: "pong", clientTs }`。客户端按已发 ping 时间戳记录未确认项，只有
`pong.clientTs` 与已发戳匹配才确认对应 ping；不匹配或旧连接代次的 pong 不改变当前状态。最早未确认 ping
发出满 40 秒即判定当前连接半开，记录 warning 并终止当前 WebSocket 代次，复用既有物理断开路径：失败挂起
请求与流、`onOffline`、1 s → 30 s 退避重连并重新鉴权。`stop()`、连接换代与异步身份读取均按代次校验，
旧连接的 timer/message/close/error 回调和过期 identity 结果全部丢弃；首次建连失败（含身份读取失败）也进入
同一退避重试。配对申请的审批等待时限不改。工程回归见
[pairedDevicesMultiPeer.test.ts](../../packages/desktop/test/pairedDevicesMultiPeer.test.ts)。

```text
A.main（配对/入站）     A.host ── stream ── B.main
   ↓ 断开                ↑                  ↑
仅清理自己的流       创建时连接所有者，不随 online 表换代
```

回归包括：关闭未参与流的角色；同角色替换后旧连接迟到清理；其它角色伪发 frame/close；真正
端点断开后通知对端；双方 main/host 同时在线的双向转发；撤销后所有代际流均关闭。

冒烟测试：`node services/device-relay/smoke-test.mjs <relay-ws-url>` 与 `smoke-roles.mjs`（两个模拟设备，覆盖鉴权、伪造签名、未配对拒绝、长期码重复配对与刷新失效、流转发、关流、撤销、离线通知、双角色）。

### 多产品共用（2026-12-23）

中继不再是焚诀专用：一源（`yiyuan`）的手机和行渊服务端也连这同一个实例，按产品隔离命名空间。焚诀客户端零改动。

- **`auth` 新增可选字段 `product`**（`^[a-z][a-z0-9-]{0,31}$`）。不带 = `zcode`（焚诀），**状态键保持裸 deviceId，与改造前逐字节一致**（设备、配对、邀请码、在线、nonce 全部沿用）；其它产品的键形如 `yiyuan:<deviceId>`，线上所有消息里只出现裸 deviceId，中继在边界按**发送方自己的产品**加/去前缀——焚诀设备寻址不到一源设备，反之亦然，隔离不靠额外检查。
- **带产品的 auth 用 v2 签名载荷** `zcode-paired-relay-auth/v2\n{product}\n{deviceId}\n{nonce}\n{timestamp}`，产品名签进去：截获的焚诀 auth（桌面默认明文 `ws://`）改个 `product` 重放不认。不带产品的仍是 v1。
- **产品白名单** `RELAY_PRODUCTS`（逗号分隔；未设置时只放行 `zcode`，与多产品前的部署一致）。中枢殿用 drop-in `/etc/systemd/system/zcode-device-relay.service.d/products.conf` 设为 `zcode,yiyuan`，回滚删掉该文件即可。
- **设备 ID 形状**（`feat/20261223-relay-device-id-binding`，已测试、未部署）：任何产品的设备 ID、`stream-open`/`revoke`/`pair-sync` 的目标 ID、客户端自选的 `streamId`/`pairRequestId` 都不能含内部键分隔符（`:` `|` `<` `>`、空白、控制字符），否则能在缺省命名空间里占到别的产品的键；缺省产品**不限制长度和字符集**（生产状态里有 58 台冒烟留下的 64 位十六进制身份，`appVersion=test`），非缺省产品必须是 32 位十六进制且**首次登记时等于登记公钥的摘要**（`sha256(SPKI DER)[:16]` hex），防止用自己的钥匙冒用别人的 ID。`streamId` 与 `pairRequestId` 在内存表里也按产品隔离键（`handlePairResolve` 查找与删除必须用同一个作用域键——测试抓过一处查找改了、删除没改的误删）。
- **邀请码属于创建它的产品**：别的产品的设备拿到码不能配对，码不被消耗、不转交。
- 部署记录：2026-12-23 21:49 换上多产品版本（`device-relay.bak-20261223-214542-pre-products`，状态备份同目录），焚诀 503 台设备键不变、在线 4 秒内回连；一源行渊以 `product=yiyuan` 登记。当前 Go 回归命令见 §11.5，新增 `stun.go` 与 `p2p_test.go` 也必须列入文件参数。
- 一源侧的实现与配对方式见一源仓库 README「公网中继」；它不做端到端加密（两条腿都是 wss，明文只在 nginx/中继进程内存），焚诀流内仍保持 E2E。

## 7.1 开关

- 桌面端默认开启入站监听，固定端口 47310；端口被占用时自动换系统分配端口（配对码里带实际端口）。`ZCODE_PAIRED_DEVICES_INBOUND_PORT` 可覆盖。
- 局域网发现（mDNS/DNS-SD，服务类型 `_zcode-paired._tcp`，依赖 `bonjour-service`）：广播本机直连端口并浏览同网段设备；同时用来刷新已配对设备的当前局域网地址（换网/换 IP 后直连仍可用）。组播被网络屏蔽时只是发现不到，不影响配对码与中继。桌面之间与手机端都接入同一服务类型，发现结果写入候选表（§4「局域网地址是候选」）。
- 桌面按接口每分钟重建 Bonjour 浏览器并发起查询，覆盖首次丢包和仅 A 记录改变的场景。保留发布实例，关闭接口时停止浏览。发现列表优先新响应，连续两轮没有响应的旧候选退出发现列表，不撤销配对。
- **macOS「本地网络」权限是 LAN 直连与发现的前提（2026-12-29）**：macOS 15+ 对同一子网（on-link）目的地实施本地网络隐私策略，未授权应用的 `connect` 立即 `EHOSTUNREACH`（表现为 `No route to host`），未连接 UDP 的 `sendTo` 不受拦，经网关/隧道的流量也不受拦——所以 LAN 探测恒为 `lan=x`、bonjour-service 收不到同网段设备，而 ICE 仍可经可路由候选或 srflx 建立 P2P，界面显示「P2P 直连」。打包产物通过 `electron-builder.config.js` 的 `mac.extendInfo` 声明 `NSLocalNetworkUsageDescription` 与 `NSBonjourServices`（`_fenjue-paired._tcp` / `_zcode-paired._tcp`）以触发系统授权弹窗；dev runtime 由 `devElectronAppBundle.mjs` 写入同一组 key。用户拒绝授权时行为与无权限一致（只影响 LAN 承载，不影响中继与 P2P），排查口径见 §8「同局域网显示 P2P」。
- **macOS 打包与开发副本须隔离可执行文件身份**。在本机 macOS 26 上，`UserEventAgent` 按 PID 找到焚诀后，又按 Mach-O `LC_UUID` 把请求归给了官方 ZCode（见 §8）。`electron-builder.config.js` 的 `afterPack` 和 `devElectronAppBundle.mjs` 共用 `mach-o-executable-uuid.mjs`，对主程序和各 Electron Helper 按 `SHA-256(bundleId + ":" + 可执行文件相对路径)` 派生确定性 UUID，fat 文件逐 slice 更新。先签 Helper，再签主包，正式签名沿用原流程。验收时用 `dwarfdump --uuid` 对比各入口及官方安装，用 `codesign --verify --deep --strict` 验包。实际授权由系统和用户决定。

### 手机端发现（Android，系统 NSD；2026-12-20 接入）

- **只是候选**：发现结果按设备 ID 写入手机的候选表，可用与否仍只由 1.5 秒握手证明。协议与桌面端广播都不改。
- **只处理已配对的设备**：TXT 的 `id` 不是 32 位十六进制、`product` 不是 `fenjue` 的服务直接忽略，不去解析地址；解析出的设备 ID 不在配对记录里也不产生候选。不扫描网段，不连接未知设备。
- **发现失败不影响流程**：无权限、开着 VPN、系统不支持时只记日志，不改界面与流程；一期的地址通告继续兜底。
- **生命周期**：只在设备列表页可见且应用在前台时发现；退后台或离开页面即停。
- **实现**（原生 Kotlin，不加依赖）：`LanDiscoveryChannel.kt` 通过 `EventChannel` `dev.fenjue.mobile/lan_discovery` 把每条服务交给 Dart，Kotlin 已按 `product` 为 `fenjue`、`id` 为 32 位十六进制过滤，内容为 `{id, name, product, port, hosts}`，`hosts` 只含 IPv4；Dart 侧按同样规则再校验一次。
  - 发现调用：API 33 及以上用带 `NetworkRequest` 的重载，限定 Wi-Fi/以太网（系统跟踪网络变化，不走 VPN 通道）；API 24–32 用旧重载。
  - 解析地址：系统扩展 Tiramisu ≥ 7 用 `registerServiceInfoCallback`（地址变化持续通知）；更早的系统用 `resolveService`，串行执行。
  - 组播锁：系统扩展 < 7 时持有 `WifiManager.MulticastLock`；之后系统为前台应用自动处理。
  - 权限：`ACCESS_NETWORK_STATE`、`CHANGE_WIFI_MULTICAST_STATE`，均为普通权限。
  - 同一台电脑按网卡各广播一条，手机把同一设备 ID 的多条结果合并进候选表。
- **已知边界**：手机开着 Clash 一类 VPN 时能否发现，取决于系统实现，需真机确认；不能发现时回落到「中继 + 地址通告」。targetSdk 升到 37（Android 17）时本地网络访问受限，届时需补 `ACCESS_LOCAL_NETWORK` 或系统选择器流程。
- **Dart 侧**：`lan_discovery.dart` 校验并转换事件；`PairingPage` 按配对记录过滤后调 `PairedDeviceStore.refreshLanCandidates`，候选顺序没变化时不落盘。

### 连接方式的展示（设备列表的 LAN / P2P / relay 图标，2026-12-20 起）

- **语义**：只在一台设备**当前有连接**时标明这条连接走的是 LAN（`lan`）、P2P（`p2p`）还是 relay（`relay`）；没有连接不显示，不根据地址或候选推测。它是「方式」不是「状态」，不用成功/警告色。
- **桌面端**：设备切换器里的设备都是本机主动连出去的，绿点表示这条出站连接在线。`connectPairedDevice` 在成功时带出 `transport`（`@zcode/shared/paired-devices` 的 `PairedDeviceTransport`），Host 把它记在当前这条物理连接上，`readConnectionStates` 只在 `online` 时投影到远程项目目录主机条目的 `transport` 字段。该字段与 `connectionStatus` 一样是实时只读投影，**不落盘、不是连接实例的第二所有者**；连接换代时更新，断开后不再带出。入站连接（别的设备连进本机）的传输方式不上这个列表。
- **图标**：两个成对的自绘图形，`size-3.5`、中性色。**LAN**——两个设备节点一条直线相连；**P2P**——同样两个节点，以交叉弧线表示直达；**relay**——中间增加中转节点、两段折线与两道短弧。桌面端悬停显示本地化文字。
- **手机端**：见 `docs/mobile/flutter-android-implementation.md`「连接方式的展示」。

### 局域网发现的接口与生命周期

- Main 的 LAN discovery manager 唯一持有广播/浏览实例与候选地址投影；Renderer 只订阅并读取。
- 监听 `bonjour-service` 实际发布的 `up`、`srv-update`、`txt-update`、`down`。重复广播不重复通知；名称、端口或地址变化才使投影失效。
- 只对承载组播的非内部、非链路本地 IPv4 网卡分别绑定 mDNS 收发，不能依赖系统默认组播路由。**排除点对点与无链路层地址的接口**（`netmask` 为 `255.255.255.255` 的 `/32` 隧道如 WireGuard、`mac` 为 `00:00:00:00:00:00` 的虚拟网卡）：这类接口不转发组播，绑定后每次轮询都会报 `interface unavailable`（WireGuard 向 `224.0.0.251` 发送返回 `errno 126 ENKEYREJECTED`，2026-12-27 实测），排除后它们不参与发现也不产生告警。实例名与服务 DNS 主机名包含接口标识，使用独立的应用域名，不能借用系统主机名发布地址记录；避免同一设备跨接口广播冲突及干扰系统 Bonjour 名称。每 5 秒核对接口清单，只为增删的接口启停实例。
- 优先选择报文来源中已被广播声明的同网段 IPv4；其次选择该接收网卡同网段的声明地址。不能用第一个 A 记录把 VMware/VPN 地址当成物理 LAN 地址。
- 同一设备的不同接口候选按接收接口/服务实例隔离，列表按设备 ID 合并；一个接口退出不能删除其它接口仍存在的候选；候选按地址稳定排序。
- 发现列表只是地址候选，不代表连接已认证或设备在线。由 Bonjour 的 up/down 与接口增删维护生命周期；不把首次 up 时间当作心跳并在五分钟后误删仍存在的服务。停止时清理实例、候选和监听的网络轮询。
- 不改 owner/lease、配对批准、实际连接 admission，desktop-continuous 与 web-remote-replayable 均继续走原连接注册表。

```text
本机 IPv4 接口清单 → Main discovery manager → 每接口 Bonjour
                                              ↓ up/update/down
                                 接口+服务候选 → deviceId 合并 → UI / LAN endpoint 更新
```

验收：原实现真实 mDNS 广播能被库看到却不会进入列表；修复后两台机器互见、直连端口可达。覆盖多接口地址选择、重复/更新/下线、单接口退出与停止重启；已有配对与中继连接保持可用。不修改系统防火墙、VPN 或路由配置。

## 7.2 配对关系登记（`pair-sync`）

中继只给**它自己记录为已配对**的两台设备转发字节流（`handleStreamOpen` 先查 `isPaired`）。配对关系有两个来源，缺一不可：

| 来源 | 何时写入 |
| --- | --- |
| 经中继的配对申请 | `pair-resolve` 接受时，由中继直接写入（原有流程，不变） |
| 局域网配对 | 两端在**各自**持久化对端记录后，向中继发 `{ type: "pair-sync", targetDeviceId }` |

规则：

- **两侧都声明才生效**。中继在内存里记「谁声明过与谁配对」；收到 A→B 的声明时，只有 B→A 的声明已存在才写配对表并清掉两条声明。这样任何一台已鉴权的设备都不能单方宣称与别人配对，防骚扰的门禁不放松。
- 声明表不落盘。设备在每次中继鉴权成功后把本机配对目录**全量**重新声明一遍，中继重启或设备重连都能恢复；某端当时离线，等它上线声明后关系自然补齐。
- `revoke` 同时删除配对关系与两个方向的声明。
- 中继未开启（本机未配置中继地址）时不声明，也没有中继可用，行为一致。

## 7.3 自动保活

已配对设备**不需要手动连接**：控制端 Host 对配对目录里的每台设备维持一条连接，断线后自动重连。

### 7.3.1 所有者与事件顺序

```text
控制端 Host（windowRemoteConnectionRegistry）            目标端
  connectPairedDevice(target) ───────────────────────────▶ 握手
  handle 就绪：connection / services / 订阅 state:projects
  注册表：entry.state = online
        │
        │ 对端重启 / 断网 / 中继掉线
        ▼
  物理连接 onClose ──▶ 注册表 handleConnectionClosed(recoverable: true)
        │              entry.state = disconnected, closePhase = recovering
        │              （注册表等 onDidReconnect；不会复用其它条目顶替）
        ▼
  迷你管理器：退避重连 1s → 2s → … → 30s
        │  失败：继续退避（不通知注册表，条目保持 recovering）
        │ 成功：替换 connection → 重建 services → refreshResourceTelemetry
        │       → 清 lastNotifiedRecoveryAttempt → 重新订阅 state:projects
        ▼
  通知 reconnectListeners ──▶ 注册表 handleConnectionReconnected
                              entry.state = online，断开的 session 换到新连接
```

不变量：

- **物理连接的唯一所有者是迷你管理器**；注册表只持有 handle（逻辑租约），不主动重连配对设备。
- **`recoverable: true` 的前提是有人真的重连**。只有当该连接被显式释放（`dispose` / 取消 / 撤销配对 / Host 关闭）时，才向注册表报终态。
- 重连期间条目保持 `recovering`：对端项目的读取会得到「离线」而不是「不存在」，UI 显示「正在连接」而不是空列表。
- 退避上限 30 s；没有重试次数上限（对端可能关机很久），但每次重试前检查连接是否已被释放。
- **周期探测的定时器与物理连接同一所有者**（2026-12-27，§4「周期探测与切换」）：由 Host 配对分支持有，连接在线时每 5 分钟探测一次，handle 释放时清理；同一时刻只跑一轮（探测进行中跳过），切换进行中或退避重连进行中不切换。被切换顶掉的旧连接按连接代次忽略其 `onClose`；换代替办（services / 遥测 / 订阅 / 注册表会话替换）由重连与切换共用同一个函数，避免两处漂移。transport 投影（§7.1）在新连接接通时按既有路径更新，切换后图标随之变化。
- **会话活性由当前会话自己证明（2026-12-29）**：连接在线期间，控制端 Host 在 `connectPairedDevice` 建好的**已认证会话**上每 10 s 调一次轻量 RPC（`system.info`，只返回 homedir / platform）做心跳，单次 15 s 内**没有任何回包**才计一次失活；成功回包、RPC 错误回包都说明对端会话仍在处理请求，不计。**连续 2 次**失活即 `socket.destroy()`，走与物理断线完全相同的 close 处理：`client.dispose()` 拒绝所有挂起 RPC、释放配对 WSL 投影、`onClose` 进入退避重连瀑布（上面的事件顺序不变）。连接关闭即停止心跳；判定只触发一次。规则与依据：
  - **为什么周期探测不能代替**：当前连接在 P2P 上时占着对端唯一的协商槽，探测不能实测自己（§4 第 2 条），只能把它按「可用」处理；若当前 DataChannel 半开（对端换网、NAT 映射失效、对端进程消失），`readyState` 一直是 open，**没有任何 close / error 事件**，周期探测与物理 close 两条路都发现不了。
  - **为什么是会话内 RPC 而不是 wire 级 ping**：已认证会话的帧协议只认 `hello` / `control` / `data` / `probe`，新增 ping 帧会被旧对端当作非法帧断连（`paired-device.session.expectedFrame`），两端必须同时升级；`system.info` 是会话内已有、桌面控制端 attachment（完整服务面）可调的通道，对旧对端无需任何协议变化。旧对端没有该通道时回快速错误，按「有回包」处理，不会误断。
  - **为什么不误杀健康连接**：心跳帧与业务 RPC 共用发送队列，大传输时会被堵在队尾。P2P 用户态队列上限 8 MiB + SCTP 512 KiB，中继无上限；单次 15 s 按「8.5 MiB 积压在 ≥ 570 KiB/s 的链路上能排空」取，且要**连续两次**（≥ 50 s）才销毁，慢链路上的大传输不会被误断；代价是静默失活最长约 50 s 后才被发现，期间经该连接的 RPC 仍会挂起，随后由 `client.dispose()` 以连接销毁错误结束。
  - **日志**：每次超时记 `paired device session heartbeat timeout { deviceId, transport, consecutiveTimeouts }`，销毁记 `paired device session unresponsive, reconnecting`（scope `paired-device-session`）；目标端成功回包的 `rpc:call system.info OK` 降为 debug（与心跳同数量级），失败仍是 warn。
  - **入站侧不在范围内**：目标端（acceptor）的入站 attachment 不做心跳；对端换网后本机残留的入站 attachment 要等控制端重连时被 `superseded` 或进程重启。
- **首次连接失败同样重试**（4.0.7 真机缺陷）：启动时对端恰好不在线（关机 / 正在更新），首连只试一次就失败；注册表把条目标成 `failed`，而 `resolveEntry` 只排除 `disconnected`，之后每次 `connectHost` 都复用这个已失败的条目，**再也不发起网络连接**。修复：配对分支的首连也进同一个退避循环，连接 promise 在接通前保持 pending（调用方都没有超时；注册表条目停在 `connecting`，UI 显示「正在连接」）。连接被释放（signal 中止）时立即停止重试并抛出，等待中的定时器由 `dispose()` 取消，不留悬挂的 promise。
- **永久错误不重试**（4.0.8 真机缺陷）：退避重试只对「瞬时」失败有意义（对端离线、网络抖动、握手超时）。`connectPairedDevice` 的四类失败无论重试多少次结果都不变：目标设备不在配对目录（`paired-device.notPaired`）、目标串非法（`paired-device.target.invalid`）、目标就是本机自己（`paired-device.selfTarget`）、中继明确拒绝（`paired-device.relay.NOT_PAIRED` / `.REVOKED`）。首连循环遇到它们必须立即抛出，不进退避循环——否则一条残留条目会让 Host 以 30 s 间隔永久重试（4.0.8 真机：本机目录里有一条指向自己的条目，`notPaired` 每 30 s 重试一次直到进程退出）。
- **永久错误清单的三次扩充**（2026-12-20，方案 §8.4 D1）：`PERMANENT_CONNECT_ERROR_PATTERNS` 在四类之外补入 ① `paired-device.handshake.productMismatch` 与 `paired-device.handshake.badSignature`——只在**本端**校验对端 hello 失败时出现（对端先回了 hello 的方向）；② 前缀 `paired-device.handshake.rejected.`——目标端经拒绝帧回传的七类原因（§4「握手拒绝回传原因」），整体重试结果恒定。②是在 ①之后发现的：仅补 ①对最常见的方向（发起端主动连桌面目标端）不起作用，因为那一侧的目标端此前根本不回传原因。
- **重连循环与首连循环对永久错误一视同仁**（2026-12-20，方案 §8.4 D1）：此前只有首连循环遇到永久错误会立即抛出；断线后的重连循环 `runPairedReconnect` 对任何失败都只记日志然后 `continue`，**根本不查是不是永久错误**。现改为：重连循环遇到永久错误时按终态上报（`notifyClose({ recoverable: false })`，与被显式释放时同一条路径），注册表把条目置为终态、通知其上的会话关闭，不再自动重试。终态不等于永久放弃：`resolveEntry` 不复用 `disconnected + terminal` 的条目，用户下一次切换到该设备或打开其任务时会新建连接（隔离实例实测：终态后 `connectHost` 发起新连接并在 7 ms 内拿到拒绝原因；重新配对获批后 4/4 恢复）。桌面端没有任何自动路径会重新连接一个已终态的配对主机（只有启动时的批量重连与目录变化会），这是有意的选择——终态后的自动重连属于恢复策略的设计范围，不在这里引入。**在线期间**的低频探测已于 2026-12-27 引入（§4「周期探测与切换」），它只针对已在线的连接换承载，不会复活终态条目。
- **修复前的行为与实测对照**（方案 §8.4 D1，留作回归基线）：目标端拒绝握手时不写任何字节直接关流，发起端只能看到局域网握手超时后回落中继的结果——中继不可达时 `paired-device.relay.notConfigured`，中继可用时 `paired-device.stream.closed`——两者都是对端真掉线时也会出现的瞬时错误，不能进永久清单。隔离实例实测（同机双实例，基线包）：目标端目录删掉发起端后重启，目标端 Main 每轮记 `inbound session failed … error=paired-device.handshake.notPaired`，发起端 Host 同一轮记 `reconnect attempt failed … error=paired-device.relay.notConfigured`，退避 10 s / 26 s 持续重试，每轮还多付约 10 s（局域网握手里限加中继连接尝试）。ROG-9 真机 12 月的 4763 次 `handshake.productMismatch`（目标端）与 5911 次 `connect failed, retrying`（发起端）是同一现象的两侧。**修复后同一场景**：发起端在目标端拒绝后 4 ms 记 `reconnect stopped: permanent error … error=paired-device.handshake.rejected.notPaired`，此后零重试。
- **不接受指向自己的配对目标**：`connectPairedDevice` 在查配对目录之前先比较目标 deviceId 与本机 deviceId（`getOrCreateDeviceIdentity`），相等直接抛 `paired-device.selfTarget`。自指条目唯一的来源是目录残留（见下一条），不值得一次凭据解密 + 中继往返去确认。
- **残留配对主机由切换器清理**：撤销配对只删凭据里的配对记录与该设备的 Host 连接，**不**删 remote-projects 目录里的主机条目；对端整目录同步（`pair-sync` 全量重声明）也不触碰本地目录。切换器 `reload` 因此承担清理：目录里 `isPairedDeviceServerTarget` 的主机，凡设备已不在配对列表的，一律 `removeHost`（吞掉 `remote-project.authoritative-host`——主机下仍有项目行时该调用拒绝删除，此时保留条目并继续按永久错误处理连接失败）。这同时清掉历史上已经产生的自指条目。

- **断线重连**在 `host/index.ts` 配对分支的连接回调内（`runPairedReconnect`）：按退避重连 1 s → 2 s → … 上限 30 s，与 `relayClient` 的 `RECONNECT_BASE_MS / RECONNECT_MAX_MS` 一致。重连逻辑必须操作该回调闭包里的 `connection` / `services` / `reconnectListeners`，所以不另起文件。
- **启动保活复用已有机制**：Host 本地服务就绪后的 `runStartupReconnectBatch` 会对 remote-projects 目录里所有 `kind === "server"` 的主机调 `connectHost`，配对设备就在其中。前提是配对设备进了目录——由切换器在重读配对目录时对**尚未登记或地址变了**的设备调 `saveHost`（幂等，按字段比较避免每次刷新都触发目录变更广播）。
- **目录变化的通知**：没有跨进程的「配对目录变化」IPC。配对管理弹窗是唯一写入入口，它在配对/撤销/改名并重读后 bump store 的 `directoryVersion`，切换器据此重跑 `reload`（补登记 + 刷新连接状态）。
- 重连成功后做与 Source Server 的 Manager 重连回调相同的 5 件事（`host/index.ts` 的 `managerReconnectSubscription`）：替换 `connection` → 重建 `services` 集合 → `refreshResourceTelemetry()` → 清 `lastNotifiedRecoveryAttempt` → 通知 `reconnectListeners`；并**重新订阅** `state:projects` 广播（它绑在当前连接的 `broadcastService` 上，不重订阅则对端项目变化不刷新侧栏）。
- 恢复流程复用连接注册表现有的 `handleConnectionReconnected / replaceDisconnectedSessions`。为此配对连接断开时向注册表报 `recoverable: true`（注册表据此把条目置于「恢复中」等重连）——这与 Source 一致；**前提是必须有人真的去重连**，否则条目永久卡在恢复中（见 §9）。
- `sync()`：Host 启动时、配对目录变化（新增配对 / 撤销）时调用；撤销时断开该设备。
- 入站侧（目标端 acceptor）不变。

**Main 侧配对服务的落点（2026-12-19，行为等价抽取）**：上述入口逻辑原先内联在 `main/index.ts`，现集中在受管模块 `desktop-paired-devices` 的 `pairedDeviceService.ts`。这是[四端互联方案](../../documents/方案设计/焚诀四端互联架构重构方案.md) §6.1「先隔离、再换协议」的第一步，**只挪位置不改行为**：

- 服务对象是 acceptor、监听端口、局域网发现、Main 角色中继客户端、邀请码凭据与入站审批队列的唯一所有者；入口不再持有任何配对状态。
- 挂载仍在模块求值期执行（早于 `app.whenReady()`），与抽取前一致；`will-quit` 仍只停发现与 acceptor，不停中继客户端（既有行为，未在本步修）。
- 取「主窗口」的三种既有口径（入站挂载与审批弹窗用 `BrowserWindow.getAllWindows()[0]`，手机会话用排除 CUA 指示窗的取法）原样保留，本步不统一。
- 手机 v2 入站会话依赖入口的 `pairedMobileWorkspaces` / `pairedMobileManagers`，且被官方远控的扇出与工作区同步共用，本步留在入口，经依赖注入交给服务。
- 现存缺陷不随抽取修复，逐项记在四端互联方案 §8.4：`paired-device.handshake.productMismatch` 被当作瞬时错误无限重试、局域网发现用快照整条覆盖记录、中继批准回执缺 `productId`、手机申请缺 `productId` 且 `appVersion` 硬编码。

### 7.3.2 配对目录的跨进程一致性

配对目录存在系统凭据密文里，**写入只发生在 Main 进程**（配对、撤销、改名）；Host 进程只读（连接时查对端公钥、自动保活时列出要维持连接的设备）。目录在每个进程里带一份**进程内缓存**，因此：

- Host 侧**不能信任长驻缓存**。每次连接前、每次为自动保活列目录时，必须经 `reload()` 丢弃缓存并从凭据文件重读（`loadMany` 只读一个 JSON 并解密一次，成本可接受）。
- 修复依据：此前 Host 的缓存在进程内永不过期。Host 启动后新配对的设备，Host 查不到公钥 → 连接报 `paired-device.notPaired`；撤销同理。真机未暴露只因每次新配对后恰好重启过应用。
- Main 进程是唯一写入方，自己的缓存始终是最新的，不需要 reload。

设备切换器和配对管理弹窗固定使用本机 base services 的项目目录，不跟随当前会话 attachment。
启动批量重连可能早于 Renderer 补登记：切换器保存新增/地址变更的主机后，必须通过既有
`remote-projects.connectHost` 请求注册表确保连接，不能只等下一次启动。该请求不阻塞目录刷新，
重试仍只归 Host 连接管理器所有。切换器先订阅 `state:projects` 再读取目录，事件触发串行刷新；
刷新期间到达的事件合并为后续一次读取，不能漏掉连接从 connecting 到 online 的最后一次变更。
卸载或 effect 换代后旧读取不得写回连接状态。验收包括启动时对端离线、稍后上线、访问远端会话
后再重启对端：状态点与侧栏应自动恢复，不能依靠打开管理弹窗或重启控制端刷新状态。

注册表在物理连接恢复时，先写入 `entry.state = online` 和索引，再通过已有
`onConnectionChanged` 发布状态变化，然后恢复各 logical workspace。即使该连接没有会话，
或某个会话恢复失败，项目目录也能读到物理连接已上线；同一 online 代际的 logical 重试不重复
发布物理状态变化。2026-11-30 真机确认过漏发：重启 Windows 后 Mac 的项目 RPC 已成功，
但侧栏仍是 offline，必须手动刷新才恢复。

### 7.3.3 项目变更通知的单跳传播

项目与任务的事实仍由所在设备的 Local Host 所有。`state:projects` 是读取失效通知，
不能把从对端收到的通知重新解释成本机项目发生了变更。

```text
A 的本机项目变更 → A 广播 state:projects → B 的连接订阅
                                           ↓
                              B 发布带 remoteInvalidation 标记的通知
                                           ↓
                              B 的 UI 重读；A 不再转发该通知
```

- 连接层转发对端 `state:projects` 时，在 payload 标记 `remoteInvalidation: true`。
  已有该标记的消息不再次转发；本机原始变更仍保持现有 payload 与写入路径。
- 不引入计时去抖、业务缓存或第二个项目事实源。桌面仍为 `desktop-continuous`；
  手机的 `web-remote-replayable` snapshot、恢复与队列语义不变。
- 每条物理配对连接只登记一个项目广播订阅；重连前释放旧订阅、成功后订阅新连接，
  通用 URL Server 分支不得再覆盖配对连接的订阅句柄。
- 回归场景：双端互相连接且打开对端会话，只发送一次项目变更通知；20 秒内不得持续
  产生元数据 RPC（允许首屏、正常索引及一次失效重读）。空闲持续连接至少 10 分钟，
  两端均可读对端项目/任务；再重启一端，另一端不重启即可恢复读取。

2026-11-30 的修复前真机证据：双向连接后发送一次通知，十多秒内 Windows 标题读取
触发约 2.8 万次 `getTaskMeta`；单向连接时没有该增长。断线后旧请求大量失败，
恢复工作区目录连续 30 秒超时。实际调用栈落在 `useIndexedTaskMeta` 的广播监听。

### 7.3.4 配对 RPC 初始化帧的交付屏障

握手就绪只证明密文流可用，不代表 RPC 的消费者已注册。对端 hello 与 Initialize 可以在同一次
字节读取中到达；由连接适配器唯一持有已解密、尚未交付的有序帧，不保存业务快照或任务队列。

```text
hello + Initialize → 密文解码 → 适配器缓存
                                 ↓
                    MessagePortProtocol 注册端口监听
                                 ↓（此时不能清空缓存）
                    ChannelClient 注册 protocol.onMessage
                                 ↓
                    开放交付并按原顺序清空缓存 → RPC 可读
```

不通过计时延后掩盖竞态，也不在连接后另发业务探测作为补救。首连与重连使用同一屏障，之后的
实时帧直接投递。验收包含双端冷启动、热对端下控制端重启、保留控制端时目标重启；均须真实
双向读取项目与已有会话，不能仅凭物理 online 判定成功。桌面 continuous 与手机 replayable
仍保持既有投递边界，此缓存只存在于配对桌面传输初始化阶段。

hello 已接收但连接尚未返回给 owner 的阶段，流仍可能关闭（目标 Host 冷启动未就绪）。
连接函数必须拒绝该尝试，不能返回已销毁的 transport；失败尝试只由调用方现有首连/重连循环
重试。`onClose` 只通知已发布连接的 owner，不为尚未发布的失败尝试另起一条重连循环。
关闭时及时释放握手计时器；消费者注册与缓存交付完成后，再确认流存活并发布连接。

### 7.3.5 配对撤销传播（Main → 本机 Window Host，2026-12-31）

Main 是配对目录的唯一写入方。三条撤销路径都必须在本地记录删除落盘后，把失效传播到**本机存活的 Window Host**：

- 设置页 `RemovePairedDevice`（本地移除）；
- Main 中继客户端收到的远端 `revoked`；
- 本机入站 acceptor 收到的、已通过验签的 LAN `revoke` 帧。

规则与不变量：

- **只通知本机 Window Host**：入口经 `getLocalHostProcesses` 注入 `windowHostProcessMap.values()`，不广播给其它设备、手机或远控连接。
- **先使配对目录失效，再通知**：先删除凭据中的配对记录（admission 唯一事实源失效），再发 typed process 消息，避免「先关连接、后删记录」之间的重连窗口。Main 作为客户端移除时，向中继发 `revoke` 也放在本机记录删除之后。
- **消息与确认**：Main → Host 发送 `HostMessageTypes.PairedDeviceRevoked`，载荷为 `{ requestId, deviceId, pairedAt }`；`pairedAt` 是被删除配对记录的代次标识。Host 处理完后回 `HostResponseTypes.PairedDeviceRevokedResult { requestId, deviceId, closed }`，按 `requestId` 与 `deviceId` 关联；Main 并发等待所有存活本机 Host 的确认（有界超时，Host 退出或超时只记日志，不阻塞本机撤销完成）。
- **Host 先 reload 再关闭**：Host 收到通知后先 `createPairedDeviceStore().reload()` 丢弃进程缓存，再调用唯一入口 `closeHostPairedDevice` 关闭该 peer 的 ordinary P2P owner（`hostP2P.closePeer`）。Host 自己的 `RelayClient` 的 `onRevoked` 也复用同一入口，直接收到中继撤销时同样清理。
- **代次隔离**：Host 处理带 `pairedAt` 的撤销时比较当前配对记录。若同一 `deviceId` 已有 `pairedAt` 不同的新记录（已重新配对），说明事件属于旧一代，忽略关闭并回 `closed:false`，不得关闭新配对的一代；否则关闭并回 `closed:true`。
- **范围**：本阶段只关闭 ordinary `hostP2P.closePeer`。release-upload 的 association、在途 CONNECT、negotiation 与 run descriptor 关闭属于后续 release 模块适配点，接入同一 invalidation 入口时补充，当前不创建占位实现。
- **其它配对行为不变**：acceptor 入站接入/替换/断开、中继流关闭、普通 LAN/relay 连接生命周期与既有重试策略保持原状。

## 7.4 验证入口（`__testActions`）

配对设备的运行时验证与 E2E 需要**从渲染层直接调到对端服务**。`window.__testActions` 在构建期开关 `VITE_ZCODE_E2E_STORE_BRIDGE=1` 下注册（production 包默认不注册），在其中提供：

| 动作 | 作用 |
| --- | --- |
| `connectPairedDeviceHost(deviceId)` | 等价于侧栏为该设备确保连接：`remote-projects.connectHost`，返回连接状态 |
| `readPairedDeviceTree(hostId)` | 经 `projectService.readTree({ hostId })` 读对端项目树，原样返回（不做展示层过滤） |
| `openPairedDeviceTask(hostId, taskId)` | 按对端任务的 identity 打开对话，返回首屏消息数 |

这些入口只做「调用 + 原样返回」，不替被测逻辑做任何判定；E2E 与可重复运行时场景据此断言。**不要用 `window.zcode.connectRemote` 做重连验证**：它带 `requestId` 幂等与 `reusedConnection` 语义，会复用现有连接而掩盖「没有真正重连」的问题。


## 8. 验证状态

### 2026-12-31：配对会话按承载累计字节（实现，真实流量待采集）

- 控制端 owner 在认证后的统一会话帧边界累计发送/接收字节；Desktop 与 Android 均按物理连接实例分别汇总 LAN、P2P、relay，会话存活时每 1 小时写一条累计快照（`trigger=interval`），断开时再写最终摘要（`trigger=close`）。同一 `connectionId` 的记录是累计值，不重复相加。P2P 尝试另记录成功/失败、受限原因码与耗时。
- 计数是逻辑会话数据字节，发送计原始会话帧长度、接收计解密后帧长度；不等于 wire bytes、relay 服务字节或云计费流量。只统计发起端，避免双端重复相加；不落盘、不进 UI。
- 静态验证：`pnpm typecheck` 通过；`pnpm lint` 1452 warnings / 0 errors；`pnpm architecture:check --changed` 0 violations；`flutter analyze --no-pub` 无问题。没有新增或运行测试。
- **未验**：每小时快照改动尚未随客户端发布并采集长时间真实连接；尚不能给出 P2P/LAN/relay 字节占比或修改 RTT 选路、ICE deadline 的依据。

### 2026-12-29：连接代次、探测证据归属与已认证会话心跳（修复，待真机复验）

- **现象（4.2.10-a.5 真机）**：① ROG-9 → Mac 每 5 分钟记 `p2p=48 transport stuck`，随即 `project.host-offline`，不断自断重连；Mac 日志里 21:04 / 21:09 / 21:14 / 21:19 四轮 `p2p` 均为 48。② Mac 回家后连公司 ROG-9 能列出项目但打不开；Android 连 Mac 后首页与项目信息加载不出来。③ Mac↔550w（Linux）的 P2P 连接 19:19:18 切到 P2P 后再无任何入站数据，21:14:26 手机触发配对 WSL 投影时 xingyuan（4 ms）与 ROG-9（1.9 ms）都回了快照，唯独 550w 没有任何 `readDirectory` 记录；`pairedWsl.project` 对所有在线对端 `Promise.allSettled`，一条不回包就让手机首页、侧栏与 `connectHost` 关键路径上的 `readDirectory({ includePairedWsl })` 永久挂起。
- **根因 1（切换 / 探测）**：`host/index.ts` 配对分支在当前 P2P 没有缓存 RTT 时另建连接探测，把候选连接的失败算进当前连接的失败次数并直接销毁当前连接，计数还跨重连保留；有缓存时反复使用同一个历史 RTT（`p2p=48` 数小时不变，证明当前 P2P 从未被实测）。切换时若旧连接先关闭会跳过状态更新，新连接随后失败时可能跳过恢复。
- **根因 2（活性）**：当前 P2P 占着对端唯一的协商槽，周期探测不能实测自己，只能按「可用」处理；DataChannel 半开时没有 close / error 事件，于是静默失活的连接永远被当作在线。此前文档把「P2P 真断开由 `close` 触发重连」当作已知边界，真机证明这条边界正是首页挂死的直接原因。
- **修复 1**：连接代次只在握手成功后提交（`closedBeforeCommit`），候选探测不再计入当前连接，当前 P2P 由 `includeUnmeasuredCurrentP2p` 补成「可用、延迟未知」候选，僵死只看当前承载本轮实测失败，计数随成功 commit 清零；切换由当前连接 owner 串行，旧连接先关时仍只启动一次恢复（§4 第 2、4、5 条已按实现改写）。
- **修复 2**：`pairedDeviceConnection.ts` 新增 `createPairedSessionHeartbeat`，在已认证会话上每 10 s 调 `system.info`，单次 15 s 无回包计一次失活，连续 2 次 `socket.destroy()` 走既有 close 处理与退避重连（§7.3.1「会话活性由当前会话自己证明」）；`rpcLogLevel.ts` 把 `system.info OK` 降为 debug。不改 wire 协议，两端可分别升级。
- **测试**：[pairedDeviceTransportPolicy.test.ts](../../packages/desktop/test/pairedDeviceTransportPolicy.test.ts) 新增 2 条（当前 P2P 无测量按可用参与选路、不判僵死；已有测量 / 非 P2P 不补候选）；新增 [pairedDeviceSessionHeartbeat.test.ts](../../packages/desktop/test/pairedDeviceSessionHeartbeat.test.ts)（5 条：连续两次超时只触发一次并停止、任意回包清零计数、快速错误回包不计失活、同步抛错按有回包、stop 后不再发起），已登记 `scripts/engineering-test-files.json`。配对设备相关 8 个测试文件 44 条全过。
- **过程中推翻的方案**：曾给 `paired-wsl/index.ts` 的快照读取加「父连接关闭即结束」的修复并配测试，核对 `ChannelClient.dispose()` 后确认 socket close 时已会 reject 所有在途 RPC，生产路径上 pending 不会悬挂——测试场景（只 release 不 dispose client）不代表生产路径，已整体回退，不保留误导性代码。
- **未验**：修复包尚未在真机运行。需两端安装后验证：Mac + ROG-9 跨多个 5 分钟周期探测不再 `transport stuck` 自断、Mac（家）打开 ROG-9 项目、Android 首页加载；日志关注 `paired device session heartbeat timeout` / `unresponsive, reconnecting` 之后是否接 `reconnect`，以及慢链路上大文件传输期间是否出现误断（timeout 日志里 `consecutiveTimeouts` 应止于 1）。

### 2026-12-28：公网 P2P 打洞不通的网络根因与 STUN 端口改 3480（生产已部署）

- **现象**：Mac（家）↔ ROG-9（公司）配对只能走 relay（45–50ms），每 5 分钟探测 `p2p=x`。
- **误判纠正**：用 `stun.cloudflare.com` 等域名做 NAT 判定会得到"两端对称 NAT"的假结论——这些域名在两端都解析到 `198.18.x.x` fake-IP（透明代理隧道），映射自然不同。只用国内真实 IP 的 STUN（miwifi/bilibili/hitv）复测：两端同一 socket 对多个目标映射一致，且发往中枢殿 `51821` 的源口 == STUN 映射口（中枢殿 AF_PACKET 抓包见证）→ **两端原始 NAT 都是 cone**。
- **真正根因（公司侧）**：550w 内 OpenWrt VM 的 WAN 原来是 QEMU user 网络 slirp。slirp 对 UDP 每个目标流新开一个宿主 socket（宿主 `ss -lunp` 可见大量 qemu UDP 口），对外即对称 NAT；OpenWrt `conntrack` 证明 TL-WDR7661 与 OpenWrt masquerade 都保留端口。已于当日把 VM WAN 改为 macvtap 直连 `enp2s0`（VM 内 `eth2`，光猫 DHCP），用户无感；细节见个人知识库与 ssh skill `550w-openwrt.md`。
- **再一轮误判纠正（同日）**：曾得出"公司光猫对 UDP 3478 改写源端口"的结论，是测量 bug（PowerShell 对 byte 做 `-shl` 截断导致端口解错）+ 测试时 Mac/ROG 交替复用同一源口触发 OpenWrt masquerade 端口冲突避让（同一出口 IP 同一 5 元组冲突时第二条流换端口，正常 NAT 行为）。修正解析后实测：ROG 对 3478 与 3480 的 STUN 映射均 == 本地口（54472→54472 …），**光猫无 3478 特例，公司侧 cone + 保留端口**。
- **改动（保留）**：STUN 端口定为 **3480**（部署约定，非因光猫）：桌面 `SELF_HOSTED_STUN_PORT = 3480`（`p2p.ts`）、Android `_selfHostedStunPort = 3480`（`device_p2p.dart`）、relay drop-in `stun.conf` → `RELAY_STUN_LISTEN=0.0.0.0:3480`。协议/schema 不变。
- **生产部署（2026-12-28 09:20:59）**：按 `go 1.27.4 / GOOS=linux GOARCH=amd64 CGO_ENABLED=0 -trimpath -ldflags "-s -w"` 构建 `main.go stun.go`，sha256 `dc58b28324c1550936796100e26c817ba9fc3be36a94df7b9dc2ee39ef00146d`；备份 `device-relay.bak-20261228-pre-p2p`、`state.json.bak-20261228-pre-p2p`（同目录）；state 前后均 523 设备 / 29 对 / 4 码；监听 `48731`（TCP）与 `3480`（UDP）；本机 `127.0.0.1:3480` Binding 应答 32 字节 `0x0101`；切换后 9 个客户端已回连。首次部署因加 drop-in 后未 `daemon-reload` 触发自动回滚（旧版恢复、active），补 `daemon-reload` 后重做成功。回滚：删 `stun.conf` → `daemon-reload` → 拷回备份二进制 → `restart`。
- **公网验证（2026-12-28）**：阿里云安全组已放行 UDP 3480；Mac 与 ROG 查 `47.93.185.158:3480` 均有应答（~25ms），映射端口 == 本地端口（两端此时都在公司网内，Mac 在公司 192.168.2.106）。**跨网打洞实验（2026-12-28）**：Mac（公司 192.168.2.106，映射 `125.46.158.21:57729`，端口保留）↔ 行渊（家，映射 `171.11.4.1:14037`，CGNAT、端口被改写但映射对目标一致）互向对方 STUN 映射地址发包 40 秒，两端各收到 71 个包，**双向直连成功**。**`werift` 公网 DataChannel（同日）**：两端用焚诀自带的 `werift` 各建 `RTCPeerConnection`（`iceServers=stun:47.93.185.158:3480`），只交换 srflx 候选（排除局域网/WireGuard 路径），DataChannel 建立并完成 ping/pong；对照 3478：Mac 侧 5.044 秒收不到任何 srflx 候选（3480 为 64ms），而客户端协商总时限 5 秒，这就是 4.2.9 仍走中继的直接原因。Mac↔ROG 跨网互打待 Mac 回家后再测；桌面/Android 新端口需随下一版发布，真机 P2P 未验。
- **修复 responder `unhandledRejection`（2026-12-28）**：Mac 与行渊生产日志反复出现 `[main] unhandledRejection: {"terminal":false,"name":"PairedDeviceP2pError"}`。根因：`createState` 为每个协商创建 `result` Promise，发起方 `connect()` 返回并 await 它，但响应方（main）从不消费——入站流经 `onIncomingStream` 交给 acceptor；协商超时/ICE 失败时 `closeState` 调 `rejectResult`，这个无人 await 的 Promise 就变成进程级未处理拒绝。修法：`createState` 内对 `result` 挂一个只做兜底的 `catch`，`result` 本身原样返回，发起方的 await/拒绝语义不变。回归：`pairedDeviceP2P.test.ts` 新增「responder 收到无法解密的 data 信号 → terminal 失败」场景，监听 `process.unhandledRejection` 断言计数为 0；变异验证去掉修复后该用例红（`expected 1 to be +0`）。
- **多网卡 ICE 候选预算（2026-12-29）**：ROG-9 运行 4.2.10-a.1 仍报 `candidateLimitExceeded`。同机用 `werift@0.29.4` 实测 ROG-9 每份 SDP 有 9–10 条 ICE candidate（Wi-Fi/有线/VPN/虚拟网卡 + srflx），Mac 有 4 条；只交换 srflx candidate 的跨网 DataChannel 约 0.5 秒建立并完成 ping/pong，证明根因是客户端硬上限 8，不是 NAT 或接口本身。修复：Desktop/Android 同步上限为 128，所有 ICE 实现发出的候选按原序保留、不静默截断；仍受 64 KiB UTF-8 SDP、128 KiB signal payload 与 5 秒协商 deadline 约束。候选数量或 SDP 字节超预算是非 terminal connectivity/resource failure，清理后走一次现有 relay 回退；签名、身份、产品、AEAD 和协议错误仍 terminal。不会关闭或忽略 VPN/虚拟网卡，也未改变 relay wire schema。
- **验证**：`pairedDeviceP2P.test.ts` 7/7（含 9/64/128 候选接受、129 候选与 >64 KiB SDP 非 terminal、认证结构错误仍 terminal；把上限变异回 8 后新用例红）；`flutter analyze` 与既有 P2P relay contract test 通过；`pnpm typecheck` 通过；`pnpm lint` 1452 warnings / 0 errors（基线）；`architecture:check --changed` 0 violations。Go relay 未改，本轮未重跑 Go 回归。
- **切换承载后远端项目报 `ChannelClient is disposed`（2026-12-29）**：Mac 连接 ROG-9 的 00:59:55 日志显示 `paired device transport switched {"from":"relay","to":"p2p"}`，之后 01:17:12 打开该设备项目时 `system.info` / `git.getRepositorySummary` / `setting.get` 等全部 `FAIL ConnectionClosed: ChannelClient is disposed`，渲染器 `v4 conversation store connect failed`。根因：切换只替换 connection/services 并通知 `reconnectListeners`，但旧连接 `onClose` 按连接代次被忽略，注册表条目与会话仍停在 `online`（未进入 `disconnected/recovering`），`handleConnectionReconnected` 只替换 disconnected 会话；00:32 建立的 attachment 因此继续持有旧 services 的 `RemoteServiceAccess`/ChannelClient，切换末尾 `previous.dispose()` 后逐条失败。修复：`switchPairedTransport` 在替换 connection/services 前先 `notifyClose({ recoverable: true })`，让注册表把会话置为 disconnected、移除旧 attachment，再由既有换代替办按新连接重建 logical session/attachment（与普通配对重连同路径）。未新增 wire 协议；当前运行包需新构建验证。
- **同局域网显示 P2P 而非局域网直连（2026-12-29，Mac↔行渊在家）**：Mac 与行渊同在 `192.168.60.0/24`，探测却是 `lan=x`、连接走 P2P。逐层排除：行渊 OpenWrt VM 无 wireless/隔离配置，`firewall.lan input/forward=ACCEPT`，宿主 `br-owlan` 端口 `isolated off`、nft 无 drop；行渊→Mac `60.190:47311` TCP 通、ping 4–9ms；在行渊 `enp3s0` 抓包看到焚诀 ICE UDP（Mac:56837 ↔ 行渊 43847/50081）双向到达，**但 Mac 发起的 TCP SYN/ICMP 从未到达**。同一台 Mac 从焚诀进程树内 `nc 60.3:47311` 0.005s 即 `No route to host`，用 `launchctl` 脱离焚诀执行则 60.3:47311、60.174:10000、ping 全通；经网关的 `192.168.1.3:47311` 与隧道 `10.9.0.6` 在进程树内也通。这是 macOS 本地网络隐私策略（只拦 on-link、立即 EHOSTUNREACH、未连接 UDP 不拦）的特征；焚诀 Info.plist 缺 `NSLocalNetworkUsageDescription`，系统从不弹授权。修复：`electron-builder.config.js` 的 `mac.extendInfo` 与 dev runtime plist 补 `NSLocalNetworkUsageDescription` + `NSBonjourServices`（§7.1）。若列表中已有焚诀，可手动允许。缺少条目时另查下述 UUID 冲突。
- **Mac 与 550w 同网段仍走 P2P（2026-12-29）**。4.2.10-a.2 已含用途声明，仍出现 `lan=x` 与 `No route to host`，设置中没有焚诀。系统日志依次出现 `found bundle id dev.fenjue.app by PID`、`found bundle id dev.zcode.app by UUID`、`Found bundle ID: dev.zcode.app`。`dwarfdump --uuid` 确认两款应用主程序 UUID 均为 `4C4C44AF-5555-3144-A1E7-7E571B4F50E9`，普通 Helper 也相同。重建缓存后仍重现。独立 UUID 的测试应用触发了自己的授权提示并成功连接，但实验也改变了包名与路径。真实焚诀须再验证系统归因、授权和 LAN 探测。没有焚诀条目时无法手动切换。

### 2026-12-27：配对 Windows 的 WSL 项目被 Provider Provisioning 拦住（修复）

- **现象**：Mac 选中 ROG-9 后，侧栏能看到投影出的 `desktop`（Ubuntu）项目，但显示「暂无任务」，打开时弹出 `Provider Provisioning 首次同步失败 (failed; target-call-failed)`；日志随后大量 `project.readTree FAIL project.host-offline`（a.3 12:05 与 a.4 12:18 均复现）。
- **根因**：配对 WSL 投影目标是 `{ kind: "server", url: "paired-wsl://<父设备 hostId>/<Ubuntu sourceId>", serverId: "<Ubuntu sourceId>" }`（保留 Ubuntu Source 的 UUID 身份）。`desktopRemoteSessions.ts` 的 `connect` / `reconnect` 用 `isPairedDeviceServerTarget(target)` 跳过配对目标的 Provider Provisioning 登记，但该函数只识别 `paired-device://`，`paired-wsl://` 返回 false，于是仍登记并等待 `initialSync`；首次同步打到配对 WSL 隧道（`exposePairedWsl` 的 channel 白名单不含 `ProviderProvisioningTarget`）被拒，映射为 `target-call-failed`，触发 `connect-remote` 发布屏障失败并立刻销毁刚 `remote-connected` 的 session（日志显示失败前 `project.readTree OK (150.4ms)`，数据通路本身正常）。`acceptPreparedProjectWorkspace` 另有一处无条件登记，同一路径同样会失败。
- **修复**：`packages/shared/src/paired-devices/session.ts` 新增 `PAIRED_WSL_URL_SCHEME` 与 `isPairedDeviceProvisioningExcludedTarget`（同时覆盖 `paired-device://` 与 `paired-wsl://`；不改 `isPairedDeviceServerTarget` 的既有语义，侧栏 host 分类与 WSL 父设备筛选不受影响）；`desktopRemoteSessions.ts` 三处 Provider Provisioning 登记点统一用它排除。`paired-wsl/index.ts` 构造 URL 改用共享 scheme 常量。
- **设计归属**：配对 WSL 项目的模型配置归所属配对设备（§3.7），由该设备自己的 Host 同步给 Ubuntu Source；控制端不向其下发 Provider Provisioning。
- **测试**：新增 `packages/shared/test/pairedDeviceProvisioningTarget.test.ts`（配对设备与配对 WSL 目标排除，普通 server / wsl / ssh 不排除；并锁定 `isPairedDeviceServerTarget` 对 `paired-wsl://` 仍为 false，防止误改 UI 语义），登记 `scripts/engineering-test-files.json`。
- **未验**：真机复验需两端安装修复包后选中 ROG-9 → 打开 `desktop`（Ubuntu）项目，确认任务列表恢复、可新建对话、无 `Provider Provisioning 首次同步失败` toast、无 `project.host-offline` 循环；`acceptPreparedProjectWorkspace`（web remote / 手机导航路径）本次日志未走到，仅代码层一致修复。

### 2026-12-27：周期探测与传输自动切换

- **范围**：§4「周期探测与切换」全部 6 条；新增探测帧（`probe` / `probe-ack`）、`probePairedDeviceTransport`、`connectPairedDevice({ transport })`（指定承载失败不降级）、纯决策 `chooseDesiredTransport`、Host 配对分支的 5 分钟定时器与 `switchPairedTransport`。
- **测试**：新增 [pairedDeviceProbeFrame.test.ts](../../packages/desktop/test/pairedDeviceProbeFrame.test.ts)（3 条，真实 `startInboundPairedDeviceAcceptor`：probe → 回显 nonce 并半关闭且不 attach、nonce 不合法回 `malformed`、探测后再发 hello 不被当作会话）与 [pairedDeviceTransportPolicy.test.ts](../../packages/desktop/test/pairedDeviceTransportPolicy.test.ts)（8 条：门槛、优先级、不可用排除、延迟未知不被换掉、向下降级、无可用承载、僵死判定）。配对设备相关 6 个测试文件 45 条全过。
- **变异验证**：门槛常量改为 0 → 策略测试 3 条红（门槛、中继略快不换、不可用排除）；门槛去掉后其余仍绿，说明门槛被精确覆盖。
- **未验**：Host 配对分支的定时器与切换流程嵌在 `host/index.ts` 闭包里（方案 §8.4 D8），没有单测；真实两机间的探测延迟口径、切换时会话恢复体验、目标端入端列表在探测期间是否零抖动、P2P 承载上的切换，都需要修复包在两台真机上运行后以日志确认（关注 `paired device transport probe` / `transport switched` / `transport stuck`）。

### 2026-12-27：探测测量挂起与无组播接口 mDNS 告警（修复）

- **现象**：两端装 4.2.8-a.3 运行 40+ 分钟，无任何 `paired device transport probe` 日志，Host 无探测用新建连接（自动切换完全没工作）；同时行渊每轮 5 s 轮询报 `[paired-devices][lan] interface unavailable { code: 'ENKEYREJECTED', errno: -126, syscall: 'send', address: '224.0.0.251', port: 5353 }`。
- **根因 1（探测）**：`packages/desktop/src/host/pairedDeviceConnection.ts` 的 `measureProbeRtt` 把 `stream.off` 取成独立 const 再调用（`off("data", onData)`），丢失 `this` → 收到 `probe-ack` 后在 `finish()` 里抛 `Cannot read properties of undefined (reading '_readableState')`，`resolve(result)` 永远执行不到；被 `onData` 的 try/catch 吞掉后 `settled` 已为 true 不再重入，Promise 永不 settle，`transportProbeInFlight` 恒为 true，此后每轮直接 return。既有测试只覆盖目标端 acceptor 回显与纯决策，漏了发起端测量。
- **根因 2（mDNS）**：`packages/desktop/src/main/paired-devices/lanDiscovery.ts` 的 `availableInterfaces()` 把点对点虚拟网卡也交给 Bonjour（原逻辑只降 priority）。逐网卡向 `224.0.0.251:5353` 组播实测：物理/桥接接口正常，仅 WireGuard 接口 `zhongshudian`（`10.9.0.6/32`，AllowedIPs 仅 `10.9.0.0/24`）返回 `errno 126 ENKEYREJECTED`。
- **修复**：① `measureProbeRtt` 改为在 `stream` 上调用移除方法（保留 `this`），`stream.write` 同步异常也转为失败结果；导出该函数供发起端测试。② `availableInterfaces()` 过滤掉 `/32` 点对点与 `00:00:00:00:00:00` 接口，去掉已无作用的 priority 排序字段。属焚诀筛选问题，不改 WireGuard 配置。
- **测试**：新增 [pairedDeviceProbeRtt.test.ts](../../packages/desktop/test/pairedDeviceProbeRtt.test.ts)（真实 TCP socket：对接 acceptor 的 probe → probe-ack 成功并测得 rtt；目标端不回包超时；目标端关流按 closed 失败；目标端回拒绝帧按 unexpectedFrame 失败），已登记 `scripts/engineering-test-files.json`。

### 2026-12-27：本地记录缺 `productId` 的旧配对在 P2P 版本后互相拒绝（修复）

- **现象**：Mac（`10.9.0.2`）与 ROG-9 升级到 4.2.8-a.1 后，配对设备连接各自记 `paired-device.p2p.pairingChanged`，12-26 10:28 起每 30 s 重试（Mac 120+ 次、ROG-9 420+ 次），终端 SSH 正常。
- **根因**：记录的 `productId` 是 2026-12-20 才加的可选字段，此前落库、以及 D4 修复前经中继回执落库的记录都没有该字段。P2P 打洞（`c03e88bd`）的三处记录读取都走 `isPairedDeviceProductCompatible(local, record.productId)`，缺省被解析成「官方 zcode」，焚诀↔焚诀旧配对两端互判不兼容。没有迁移逻辑。
- **修复**：新增 `resolvePairedDeviceRecordProductId(record.productId, localProductId)`（`packages/shared/src/paired-devices/contract.ts`），只用于两处本地记录读取（`pairedDeviceService.resolvePeer`、`host/pairedDeviceConnection.resolvePeer`）：缺字段按本机产品解析。**对端实时自述（配对申请、会话 hello）的 fail-closed 不变**——跨产品防护不依赖记录层，端到端握手仍校验对端 hello 的 `productId`。
- **测试**：[pairedDeviceProductGate.test.ts](../../packages/desktop/test/pairedDeviceProductGate.test.ts) 新增 1 条（记录缺字段按本机解析、显式异产品原样返回、hello fail-closed 保持）；产品门禁三文件 44 条全过。
- **未验**：真实旧记录上的运行时恢复——需修复包在两端运行后确认 `pairingChanged` 停止且连接建立；在此之前临时恢复手段仍是撤销后重新配对（新记录带 `productId`）。

### 2026-12-20：握手拒绝原因回传与中继回执产品归属（方案 §8.4 D1 / D4）

- **范围**：D1（目标端拒绝握手不回传原因）与 D4（中继批准回执缺 `productId`）修复；顺带修 D6（退出时不停中继客户端）。协议变更只有一处：新增握手阶段的拒绝帧（§4「握手拒绝回传原因」），向后兼容。
- **测试**：新增 [pairedDeviceHelloReject.test.ts](../../packages/desktop/test/pairedDeviceHelloReject.test.ts)（13 条：wire 契约、`complete*` 抛带码错误、真实 acceptor 写出拒绝帧、`rejected.*` 判为永久错误）与 [pairedDeviceRelayReceipt.test.ts](../../packages/desktop/test/pairedDeviceRelayReceipt.test.ts)（5 条：发起端对回执的产品校验、目标端批准记录经 `pair-resolve` 透传）；[pairedDeviceRetryPolicy.test.ts](../../packages/desktop/test/pairedDeviceRetryPolicy.test.ts) 补「目标端拒绝时发起端实际拿到的错码不得被判为永久」。Dart 新增 [hello_reject_test.dart](../../apps/fenjue-mobile/test/paired/hello_reject_test.dart)（5 条）。既有 [pairedDevicesMultiPeer.test.ts](../../packages/desktop/test/pairedDevicesMultiPeer.test.ts) 的撤销竞态断言由「握手前断开」改为「带原因被拒（`revoked`）」——行为有意改变，核心不变量不变。
- **变异验证**（每处都被精确抓到）：目标端改回 `destroy()` 不写帧 → 写帧的 3 条全红；映射表改子串匹配 → 1 条红；`complete*` 退回裸 `.parse` → 2 条红；永久清单去掉 `rejected.` 前缀 → 1 条红；Dart 去掉拒绝分支 → 1 条红。
- **黄金样例同步**：`relayApproval` 现在带 `productId`（与 LAN 回执同值），`_knownBoundaries` 里两条已修复的陈述改写；三端合同测试对更新后的样例全过（TS 26、Go 3 + 子测试、Dart 3）。
- **隔离实例（同机双实例，基线包 vs 修复包）**：
  - **修复前的对照**（基线→基线）：目标端目录删掉发起端后重启，发起端每轮记 `error=paired-device.relay.notConfigured`，退避 10 s / 26 s 持续重试。
  - **修复包→修复包**：配对与握手 4/4；同一场景下目标端拒绝后 **4 ms** 发起端记 `reconnect stopped: permanent error … error=paired-device.handshake.rejected.notPaired`，此后 3 分钟**零**重试。终态不锁死：用户再次 `connectHost` 发起新连接（目标端出现新的 `paired-inbound-2`）并在 7 ms 内拿到拒绝原因；重新配对获批后 4/4 恢复、读到项目树。
  - **修复包→基线**与**基线→修复包**：配对与握手各 4/4；阶段 C 中发起端仍记 `relay.notConfigured` 并继续重试，与修复前行为一致。**两端可以分别升级**，不需要同时更新。
- **未验**：Android 端只有单元层证据（未打包、未在真机或模拟器运行）；中继承载上的拒绝帧未实测（隔离实例的中继指向不可达地址，只走了局域网直连）——中继路径上 `RelayStream.write` 后紧跟 `end()`，两条消息经同一连接按序发出，设计上可达，但没有运行时证据；`productMismatch` / `badSignature` / `malformed` 三类原因有单测（真实 acceptor 写帧）但没有隔离实例场景（异构产品的测试包造不出来，见下）。
- **过程中自己造成的错误**：① 用 `ZCODE_ENV=test ZCODE_FENJUE_IDENTITY=1` 想造异构产品对端，构建后才发现非 production 环境身份一律是 Preview，产物与基线相同（有意的 fail-closed），白构建一次；改为同产品两实例触发目标端同一段拒绝代码。② 只跑了新建的测试文件就宣布通过，回归总确认时才发现既有的 `pairedDevicesMultiPeer` 因行为改变而红——改共享代码后必须跑所有依赖它的测试。③ 透传用例靠系统钥匙串，整文件跑时超时；改为在任何 import 之前用 `vi.hoisted` 给凭据密钥。④ 更新黄金样例时差点把中继回执的 `productId` 写成 `zcode`，而样例里批准端声明的是 `fenjue`；断言拦下后改为取 LAN 回执的同值。

- **发版**：桌面端修复随预览版 `4.2.5-a.1` 上线——`current-preview/macos-arm64` 与 `current-preview/linux-x64` 与 `current-preview/windows-x64` 均已 promote 并远端复核 `[gate] ok`（2026-12-20）；stable 通道三端仍为 `4.2.4`，不含这些修复。Android 侧修复随线上版 `0.1.16+21` 发布（`current/android-arm64`，同日；真机增量更新未验）。应用内从旧预览版升级到 `4.2.5-a.1` 的实际路径未走。经过见 [变更记录](../../documents/变更记录.md) 同日「预览版 4.2.5-a.1」一节。
### 2026-12-20：配对申请与回执的跨语言黄金样例（焚诀四端互联架构重构方案 §8.3 施工前准备）

- **样例**：[paired-devices-contract-vectors.json](../../packages/shared/test/fixtures/paired-devices-contract-vectors.json)。四条配对申请（桌面 v1 带产品、旧桌面 v1、手机 v2、手机 v2 缺角色）、LAN 与中继两种批准回执，`checks` 段逐条记录现行行为的期望值。身份由公开测试种子派生，不含私钥。
- **合同测试**：TypeScript [pairedDevicesContractVectors.test.ts](../../packages/desktop/test/pairedDevicesContractVectors.test.ts)（26 条，在工程回归清单内）与 Go [contract_vectors_test.go](../../services/device-relay/contract_vectors_test.go)（3 个顶层 / 10 个子测试，随 `go test main.go stun.go main_test.go contract_vectors_test.go fault_boundary_test.go product_test.go p2p_test.go` 运行）读同一份文件。改任一端的线格式、签名载荷或校验规则前，先改样例并让两端同时通过。
- **钉住的现行边界**：`productId` 不进入签名载荷，篡改后签名仍有效；`clientRole` 与 `displayName` 受签名保护；LAN 回执带批准端 `productId`、中继回执原本不带（2026-12-20 修复 D4 后两条路径一致，样例已同步）；中继 `requester` 结构体无 `productId` 字段；手机申请不带 `productId`，焚诀门禁因此拒绝。
- **首跑发现（方案 §8.4 D11）**：对 `platform=android` 且无 `clientRole` 的申请，Go 的签名函数直接返回不合法，TypeScript 的签名函数返回 v1 载荷且验签通过，拒绝只在 [LAN acceptor](../../packages/desktop/src/main/paired-devices/inboundAcceptor.ts) 的调用方检查里。运行时两条路径都拒绝，但门禁不在签名函数内，单独复用它做校验会漏掉。样例的 `checks.signatureValid` 按语言记录这一差异。
- **Dart 侧（2026-12-20 补）**：[contract_vectors_test.dart](../../apps/fenjue-mobile/test/paired/contract_vectors_test.dart) 读同一份样例，用样例的公开种子构造身份，断言申请对象 `jsonEncode` 后与样例逐字节相同、签名值相同——三端的 Ed25519 实现对同一载荷签出同一结果，至此有三份证据。LAN 与中继两处手写的申请构造合并为 [pairing_request.dart](../../apps/fenjue-mobile/lib/paired/pairing_request.dart)，行为等价：外层信封的键、事件顺序均未变；`requestedAt` 的取值从「签名之后」变为「签名之前」，该字段不进签名、无任何一端校验新鲜度，无可观察影响。运行：在 `apps/fenjue-mobile` 下 `flutter test`（此前该工程没有测试目录）。
- **未做**：错误分类与代次仍是提案（§10、§11）。

### 2026-12-19：Main 入口等价抽取（§7.3.1「Main 侧配对服务的落点」）

- **改动**：`main/index.ts` 里内联的配对逻辑（acceptor 依赖接线与端口回退、邀请码凭据、Main 角色中继客户端、局域网发现与地址回写、配对码生成、入站审批队列、全部配对 IPC）移入 `main/paired-devices/pairedDeviceService.ts`。入口 4530 → 4075 行，只保留构造、`mount()`、`will-quit` 里的 `dispose()` 与留在入口的 `onMobileSession`。
- **等价性（机械核对）**：被搬动的代码由脚本从 `main/index.ts` 的原文按行取出，只做五类显式替换（`onMobileSession` 改依赖注入、`windowHostProcessMap` 查找改依赖注入、`logger` 改 `deps.logger`、`will-quit` 改 `dispose()`、两条启动语句收进 `mount()`）。原块与新位置的 `PlatformChannels` 引用（13 个不同通道，其中 10 个注册 handler、其余为向 renderer 发事件）、`[paired-devices]` 日志串与错误码、凭据键、环境变量、超时与数值常量、全部声明逐一比对一致。
- **门禁**：`pnpm typecheck` 退出 0；`pnpm lint` 1450 warnings / 0 errors（与基线一致，改动文件零诊断）；`pnpm architecture:check --changed` 0 违规。架构检查首次抓到一处本次引入的循环依赖（新文件从 barrel 导入兄弟模块，barrel 又导出新文件），已改为模块内直接相互导入、barrel 只对外。
- **工程回归**：`pairedDevicesMultiPeer` 6 条 + `pairedDeviceProductGate` 10 条全过；`go test -race` 中继 9 项与 `go vet` 通过。**这两组不覆盖被搬动的接线代码**，只说明 acceptor、加密层与中继未受影响。
- **运行时探针（本机隔离，一次性，未入库）**：用仓库自带 `tsx` 直接加载磁盘上的 `pairedDeviceService.ts`，`electron` 由解析钩子替换为桩；临时数据根 + 文件密钥，中继指向回环不可达端口，入站用系统分配端口。真实凭据库未被写入（修改时间早于探针运行），仓库未被污染。7 项全过：
  1. 构造时恰好注册 10 个配对 IPC handler，服务自身不挂 `app` 生命周期；
  2. `mount()` 无窗口时绑定端口成功，中继保持离线，零错误日志；
  3. 配对码生成、落盘到隔离凭据库、重读复用、刷新轮换；
  4. 设备目录的列表、改名、撤销经真实 store 落盘；
  5. 未认证的 TCP 探针连入不接入；
  6. 端口被占时回退到系统分配端口并记录日志；
  7. `dispose()` 幂等并释放端口。
- **变异验证**：对真实源码做三处改动后探针均失败，且各自只让对应项失败——通道名接错 → 第 1 项失败；配对码不再复用 → 第 3 项失败；`dispose` 不停 acceptor → 第 7 项失败。首次对「去掉一个 handler」的变异写成了语法错误，那次失败不计入证据，已用语法正确的变异重做。改动后文件恢复，与原件逐字节一致。
- **真机运行时验证（2026-12-20，隔离实例，一次性脚本未入库）**：用 `ZCODE_ENV=test VITE_ZCODE_E2E_STORE_BRIDGE=1 ZCODE_DESKTOP_DIST_DIR=dist-paired-verify pnpm bundle:desktop -- mac arm64` 在干净环境构建 macOS 包；`ZCODE_ENV=test` 下产品身份固定为 Preview（`dev.zcode.app.preview`，仓库不允许生成连测试后端的焚诀包）。在本机起两个隔离实例互为对端，各自独立的 userData、数据根、文件密钥与入站端口（47320 / 47321），中继指向回环不可达地址。真实凭据库未被写入。三组场景全过：
  - **单机设置页 5 项**：面板唯一、码为 ZP3、码内端口等于配置端口、离开重进码不变、刷新轮换并持久化；邀请码与设备身份落在隔离凭据库。
  - **两实例配对 5 项**：发起方经 `requestPairedDevicePairing` 发起，目标方弹出审批（「配对请求设备…请求与本机配对」），批准后双方目录互列对方，记录带对端 deviceId 与公钥。目标方 Main 日志：`pair request device=… accepted=true`。
  - **配对后 6 项**：经配对通道读到对端项目树（`peer-project-A`）；改名持久化；撤销后对端从目录消失、`listPairedDeviceInboundPeers` 变空、此后对端每次重连都被 `paired-device.handshake.notPaired` 拒绝（退避 2s→6s→16s），且不可能无人批准就重新配对。撤销时中继不可达，本地撤销照常完成。
  - 被搬动的代码路径逐段有运行时证据：acceptor 接线（目标方日志 `peer attached device=… session=paired-inbound-N`，MessagePort 已挂到窗口 Host）、邀请码校验、入站审批队列、`savePeer`、全部 IPC handler。
- **过程中查清的两个环境问题（均非产品缺陷）**：
  - 同机双实例用配对码里的 LAN 地址连不上：本机 TUN 接管了本机的局域网与 WireGuard 地址，形成「TCP 连上、字节到不了」的假连接，发起方等满 65 秒报 `paired-device.pair.timeout`。与 §4 记过的 Clash TUN 假连接同一现象。改用回环地址（显式 `host`/`port`）后一次通过。跨机真机场景不受影响。
  - Windows 隔离包首次未能在 ROG-9 打出：补丁同步后 prepare 与 build 全部通过（编译产物 `out/main/index.js` 含 `createPairedDeviceService`、不含旧的内联函数），electron-builder 解包时被 360 主动防御拒绝——`EPERM … win-unpacked.tmp\d3dcompiler_47.dll`，与 §9 已知现象一致。未绕开；360 关闭后同一流程完整出包（见下）。
- **跨平台真机验证（2026-12-20，mac↔Windows，隔离实例，一次性脚本未入库）**：Windows 包在 ROG-9 主检出用同一份补丁构建（完整 prepare + build + electron-builder，退出码 0；`win-unpacked` 3002 个文件，`out/main/index.js` 含 `createPairedDeviceService` 1 次、旧的内联函数 0 次）。两端均为 Preview 身份、独立的 userData / 数据根 / 文件密钥，中继指向回环不可达地址。两台机器时钟相差约 5 秒，下列时间以 Mac 时钟为准。
  - **Windows 入站端口冲突回退在真实系统上触发**：隔离实例配置的 47321 被占用，日志 `default port unavailable, falling back to an OS-assigned port: listen EADDRINUSE: address already in use 0.0.0.0:47321` → `inbound acceptor listening port=58852` → `advertising interfaces=7 port=58852`。此前只有本机探针的证据。
  - **配对 5 项**：Mac 经 SSH 隧道连到 Windows 的入站 acceptor 发起，Windows 弹出审批，批准后 Mac 收到 `platform=win32` 的设备记录，双方目录互列，记录带 deviceId、公钥与端点。Windows 日志 `pair request device=… accepted=true`。
  - **配对后 6 项过 5 项**：Mac 读到 Windows 的项目树（`peer-project`，`rootPath` 为 Windows 路径）；Windows 的入站快照里有 Mac；Mac 侧改名持久化；Windows 撤销 Mac 后入站列表变空，此后 Mac 每次重连都被 `paired-device.handshake.notPaired` 拒绝。
  - **未过的 1 项暴露一个既有缺陷，不是抽取引入**：「确保连接」在撤销后重新配对的场景下报 `远程连接当前不可用，remoteSessionId=host-connection`。已对照源码与两端日志查清成因——配对连接被对端撤销后按可恢复断开处理，Host 注册表条目停在恢复中，后台循环按指数退避重连（上限 30 秒），重新配对被批准不会唤醒它；`connectHost` 命中恢复中的条目时立即失败、不等待。审批通过后约 19 秒内 `connectHost` 两次失败（1.3ms / 0.8ms），`project.readTree` 连续十次 `project.host-offline`，直到保活循环的下一次重试接通才恢复。读对端项目树那一项之所以通过，是脚本轮询等到了恢复之后。出问题的代码全在 `host/`（本次零改动）；详见方案 §8.4 的 D10，未修。
  - **直连被防火墙挡住**：Mac 直接连 Windows 的入站端口不通（同机 2222 与 50810 可达、入站端口超时），属 Windows 防火墙未放行新端口。未改防火墙，改经 SSH 隧道完成；防火墙对首次监听的提示行为未验。
- **仍未验证**：
  - 产品身份：以上全部在 Preview（`productId: zcode`）身份下完成，默认端口走的是 47310 一侧的常量逻辑。焚诀身份（`fenjue`、默认端口 47311）与 `fenjue`↔`fenjue` 的产品门禁没有运行时证据，只有类型检查覆盖。
  - 中继：只验证了「连不上」与「中继不可达时撤销仍完成」。鉴权、`pair-sync`、经中继的配对与开流均未验证。
  - 打开对端历史会话：未验。隔离实例未登录、无可用模型，`createLocalTaskForTest` 报「当前没有可用的模型供应商和模型」，对端没有可打开的任务。读对端项目树已验。
  - 侧栏设备切换器的 UI 交互（下拉选择、状态点、任务计数）未验；本次经测试入口直接调用服务。手机 v2 会话（留在入口的 `onMobileSession`）未验。
  - 局域网发现的 mDNS 广播内容未验（日志仅见 `advertising interfaces=2 port=47320`）。

### 2026-12-09：仅控制端设备的连接状态（§6.2）

- 现象：手机经中继连入并在使用，设置 → 远程设备里该手机行仍显示「未连接，会自动重试」。
- 根因（代码核实）：设备行状态直接读切换器 store 的 `connectionStatus`，而切换器只为可被控设备维护该表（`clientRole === "controller"` 被显式剔除）；并且 `inboundAcceptor` 只在桌面 v1 分支触发 `onPeerAttached`，手机 v2 分支接入后不触发任何通知，主进程也没有把入站在线状态送到界面的通道。
- 修复：见 §6.2 的所有者与约定。
- 验收场景：见 §6.2 的四条。
- 验证结果：门禁通过（`pnpm typecheck`；`pnpm lint` 0 error 且改动文件无诊断；hooks 专项扫描 `PairedDevicesDialog.tsx` 0 条；`pnpm architecture:check --changed`；工程回归「入站对端在线状态」3 条 + 原有 3 条全过）。渲染层 `desktopPlatform.ts` 不在类型检查门禁内（`window.zcode` 无全局声明），三处签名只做了人工核对。**四条真机场景均未验证**（改动未构建、未装机）。

### 2026-12-09：多设备并发互联（解除连接数量限制）

- 现场根因（2026-12-08/09）：Mac（`f401da62…`）与另一台已配对桌面设备（`4543d186…`）同时保活连接 ROG-9；ROG-9 的 `inboundAcceptor` 仍保留全局单槽位 `active`，导致两边每 ~3 秒互相 `reason=superseded` 挤下线（会话号刷至 23376+），控制端 UI 表现为反复重试。
- 全链路审计补齐：
  1. `inboundAcceptor.ts`：`active` 单槽位改为按 `deviceId` 键控的 `desktopPeers` Map，无数量上限；仅同 `deviceId` 重连时 `superseded` 替换其旧连接；补齐桌面 v1 握手 `await` 后的 `admissionEpochs` / `socket.destroyed` 撤销竞态校验。
  2. `services/device-relay/main.go`：移除 `maxStreamsPerDevice = 8` 并发流上限，保留帧大小、频率与鉴权边界。
  3. `relayClient.ts`：每条流记录 `peerDeviceId`，收到单设备 `revoked` 时只关闭该设备的流，不再清空全部在线设备的流。
  4. `host/index.ts`：`onProjectDisplayOrder` 收窄为仅 `local` attachment 可写，避免多台远端控制端改写目标机排序。
- 验收场景：
  1. 工程回归（`packages/desktop/test/pairedDevicesMultiPeer.test.ts` + `services/device-relay/main_test.go`）：多台不同 `deviceId` 桌面控制端并发接入无上限且互不 `superseded`；同 `deviceId` 重连仅替换自身旧连接；单设备撤销只断开目标设备且拦截在途竞态；中继单设备 >8 条（16 条）并发流正常收发与独立关闭；`relayClient` 收到单设备 `revoked` 不断开其他设备的流。
  2. 真机验收（待中继部署与两端升级后补录）：Mac 与另一台已配对桌面设备同时连接 ROG-9，均稳定 online、无跨设备 `superseded` 日志；单端断网重连不影响另一端；撤销单台测试设备不影响其余在线设备。

### 2026-12-07：对端工作区的额度与套餐身份以对端为准

- 现象：切到对端任务后，模型弹层里的剩余额度是对端任务却显示控制端的额度。起初还怀疑模型列表也是控制端的。
- 定位结论（两端日志 + 两端供应商配置比对，2026-12-06 23:42 那次打开对端任务）：
  - 模型列表、档位、默认模型**已经来自对端**。控制端 Host 记录 3 次 `model-selection.getView`（104 / 108 / 109 毫秒），对端同刻一一对应应答（1.5 / 2.6 / 29.6 毫秒）；同一时刻控制端的 `usage-stats.getCodingPlanResetStatus`（128 毫秒）在对端没有对应记录。两端供应商配置几乎相同（都是 ptteng、MiniMax、DeepSeek、BigModel 与登录账号的「BigModel 个人」），所以列表肉眼分不出是谁的。
  - 读控制端的是：额度、套餐身份、账单折扣、供应商域（§3.7）。
- 修复：见 §3.7 的所有者与边界。
- 验收场景：
  1. 两端登录不同账号（或额度不同），切到对端任务，模型弹层的剩余额度与对端本机应用一致、与控制端不同。
  2. 对端任务触发额度不足类错误时，额度横幅按对端额度显示。
  3. 关掉对端焚诀：额度显示不可用或报错，不显示控制端的额度；恢复后自动回来。
  4. 回归：本机工作区、远程 SSH 工作区的额度、套餐身份显示不变；侧栏底部用量摘要仍是控制端的。
  5. 日志：切到对端任务时控制端出现 `[model-facts] 服务归属` 为 `paired-device`，回本机时为 `controller`；对端日志出现 `usage-stats.*` 应答。
- 验证结果：门禁通过（`pnpm typecheck`；`pnpm lint` 0 error 且改动行无诊断；`pnpm architecture:check --changed`）。五个场景**均未验证**（改动未构建、未装机）。

### 2026-12-06：局域网假连接回落中继

- 已确认原因：控制端所在 Mac 开着 Clash TUN 且不在目标局域网时，到目标 `192.168.2.110:47310` 的 `connect` 0 毫秒「成功」，写入握手后约 5 秒被代理关闭，Host 日志每 35 秒一条 `paired device connect failed, retrying {"error":"paired-device.stream.closed"}`（连续 300 次以上）。旧实现只在连接阶段报错或超时才回落中继，所以每轮重试都走不到中继。
- 证据：中继服务器回环口抓包 75 秒内没有任何新连接、鉴权或 `stream-open`；Mac 上重试时刻出现经 TUN 到目标端口的「已建立」连接；脚本复现「经 TUN 连接 0 毫秒成功、发数据后 5 秒收到关闭，绑定物理网卡则如实超时」；同一网络下 WebSocket 升级到中继返回 101。
- 修复：局域网承载以「1.5 秒内收到对端 hello」为可用判据，未达成即回落中继（§4）。
- 验收场景：
  1. 控制端不在目标局域网、TUN 开启，切换到目标设备——约 2 秒内经中继接通，不再出现 `stream.closed` 循环。
  2. 同上但中继地址被清空——返回明确错误，不挂起。
  3. 控制端在目标局域网内——仍走直连，握手时限内完成。
  4. 目标端更新后反向连接控制端——同样恢复。
- 验证结果（2026-12-06 23:12）：
  - 构建：macOS 与 Windows 4.0.26 均在各自主源码目录从提交 `1d0e4e79` 构建，两端 `app.asar` 均能查到新错误码 `paired-device.lan.handshake.timeout`。
  - 发布：两端已经内网 HTTPS 发包通道上线，公网 `current` 入口均为 4.0.26；按清单 URL 整包下载的 SHA512 与清单一致、Range 206、签名用 App 内置公钥验签通过。
  - 运行时场景 1（2026-12-07 按日志补记，部分验证）：控制端 Mac 4.0.26 自 23:00 前运行，升级前日志里 `paired device connect failed, retrying {"error":"paired-device.stream.closed"}` 每小时约 100 条，最后一条在 23:00:29，此后两小时内一条没有；23:42–23:50 在对端任务上的读取（文件树、任务、模型目录）均由对端应答。**「约 2 秒内接通」的耗时与「确实经中继」没有直接证据**（日志里没有找到接通用时记录）。
  - 运行时场景 2：**未验证**（需要清空中继地址）。
  - 运行时场景 3：**未验证**（需要回到办公室局域网）。
  - 运行时场景 4：**未验证**（需要目标端装上 4.0.26 后反向连接）。

### 2026-12-06：手机端局域网假连接回落中继

- 问题与桌面端同因：`apps/fenjue-mobile` 的 `session_page.dart` 只在 `LanByteStream.connect` 抛错时回落中继；`lan_pairing.dart` 连上后等 65 秒「批准配对」，假连接下表现为卡 65 秒后配对失败。
- 修复（§4 手机端条目）：`EncryptedDeviceStream.connect` 新增 `handshakeTimeout`，握手里限内没收到 hello 抛 `HandshakeTimeout`，握手完成前连接关闭或传输出错抛 `HandshakeConnectionClosed`；`session_page.dart` 对局域网承载用 1.5 秒握手里限，且只对这两个类型回落中继。`requestLanPairing` 在申请发出后一个字节都没收到就断开（关闭或重置）时返回 `null`，由 `main.dart` 原有逻辑回落中继配对。
- 验证结果（临时 `flutter test`，跑完已删，未留测试文件）：握手前连接被关闭 → `HandshakeConnectionClosed`；连上但对端不回话 → 约 1.5 秒 `HandshakeTimeout`；正常握手约 230 毫秒完成；身份不匹配与首帧非握手 → `FormatException`（不回落）；配对未收到字节即断开 → `null`；配对收到字节后断开 → 抛错。`flutter analyze` 改动文件无诊断。
- **未验证**：`session_page.dart` 里「捕获后改走中继」的接线没有测试覆盖（需要真实中继）；手机开着 VPN 的真机场景未验。已作为 Android **0.1.12+17** 于 2026-12-07 00:51 经内网 HTTPS 发包通道上线（公网入口 0.1.12，清单签名、整包 SHA256、Range 206 均通过；新包 Dart 产物含 `HandshakeTimeout` / `HandshakeConnectionClosed`）。
- 测试过程中顺带确认：对端以 `destroy()` 断开时本端收到的是连接重置（`onError`）而不是 EOF，所以握手前的传输错误也归入回落类型。

### 2026-11-30：局域网发现修复

- 已确认原因：实际依赖 `bonjour-service@1.4.4` 发出 `up/srv-update/txt-update`，应用却监听不存在的 `service/serviceChanged`。真实 mDNS 对照为「原始库看到测试设备、应用目录为空、通知为零」；修正后应用目录与通知均正常。
- 多网卡原因：Windows 默认组播未走实际 LAN；显式指定 LAN 接口的临时广播立即被 Mac 收到。广播首个 A 记录也可能属于虚拟网卡。现按接口绑定组播成员/发送路由、通配地址接收，并在接收接口同网段内选择已声明地址。
- 生命周期：重复广播不重复通知；TXT/SRV 更新、按服务下线、多候选去重、停止重启、旧接口迟到回调，以及不因首次 up 后五分钟误删的隔离运行时场景通过。网络接口轮询只负责增删接口，不作为设备心跳。
- 服务 DNS 主机名独立于系统主机名；观察到原广播期间 Mac 系统主机名不断追加编号，独立服务域名后的最终双端回归期间主机名保持不变。
- Mac/Windows 最终预览包已构建、安装，签名/EXE 与 asar 一致性检查通过。两端 Main 发现列表均包含对方；发现出的 LAN 端口可 TCP 连接；两端设置页均实际显示对方且不重复。
- `pnpm typecheck`、`pnpm lint`（0 errors / 1466 既有 warnings）、架构检查（0 violations）、目标文件格式与 diff 检查通过。
- 验证入口：`packages/desktop/test/e2e/remote-control/connection/manual-review/pending/paired-device-discovery.mjs <Mac CDP> <Windows CDP>`。本地运行时证据保存于忽略目录 `packages/desktop/.e2e-artifacts/lan-discovery-20261130/`。下文旧版本「本机不可用」为历史观测，当前两端验收已通过。


### 2026-11-30：双向广播回环与重连状态

- 修复双向 `state:projects` 回传，以及配对连接重复登记广播订阅。
- 切换器/管理弹窗固定走本机 base services；补登记后请求既有注册表连接，并订阅状态变更串行刷新。
- 物理连接恢复 online 时发布注册表状态变化，目录刷新不再依赖后续用户操作或业务事件。
- 两端以 4.0.9 本地验证包应用修复，安装路径与数据根保持原值；没有发布新版本或切换更新清单。
- `mise.toml` 指定的 Node 24.14.0 下 `pnpm typecheck` 通过；`pnpm lint` 为 0 errors / 1466 warnings；
  修改的两个 React 文件专项 Hooks 扫描为 0 条诊断；架构检查 0 violations；修改文件格式检查通过。
- 止环补丁的首次 10 分钟连续观察通过；最终包的单次通知回归与 Windows 晚启动/再次重启恢复通过。
  Windows 重启前后 Mac 主进程和 Window Host 的 PID 均未变化；两端可以继续读取对端项目与任务树。
- 最终包连续观察 601 秒：未进入重连、无残留离线提示；元数据请求合计为两端 10 / 8 次，
  项目广播计数保持 2 / 2，没有持续增长。长测脚本末尾曾因界面切回本机而以 exit 1 结束，
  该原始失败日志保留，不标为整段脚本通过。改为从切换器的本机 base services 查询 Host 注册表
  与对端项目 RPC 后，补做的 20 秒完整脚本（前后双向 RPC）通过；切回本机不会释放后台连接。
  证据目录：
  `packages/desktop/.e2e-artifacts/paired-device-stability-20261130/`（本机忽略产物，不提交用户运行数据）。

可重复运行的双端回归（两端已配对，Host 已连接；观察期间允许切回本机）：

```sh
node packages/desktop/test/e2e/remote-control/connection/manual-review/pending/paired-device-stability.mjs \
  <Mac-CDP端口> <Windows转发CDP端口> 600
```

脚本在真实 MessagePort 出站计数元数据 RPC，发送一次项目失效通知，并断言广播/查询不会持续增长、
选择对端时侧栏无残留离线提示、观察前后对端 RPC 可读。重启一端时保留另一端 Host，恢复后再次运行该场景；
不能手动连接、刷新管理弹窗或重启控制端来代替自动恢复。此文件仍是 manual-review/pending 的真机
验收入口，没有据此声明全量桌面 E2E 或手机恢复链路均已通过。

### 2026-11-30：历史会话冷恢复与 RPC 初始化

- 旧 Windows 包冷启动后，Mac 打开已有会话可复现 `Request workspace is not owned by this CLI`；
  热 runtime 命中曾通过，不能作为冷恢复证据。
- 修复配对适配器的两处语义错误：realpath 仅登记出站别名，不能覆盖请求路径；已登记的配对
  identity 解包后与 workspacePath 相同且无 remoteSessionId 时，恢复本地路径 fallback。
  只改 realpath 仍失败；只向 CLI 补传带冗余显式 identity 的 workspace 又触发
  `project.session-lineage-invalid`，该中间方案已撤回。最终不改 Host/CLI 归属守卫。
- 双端真实文件系统探针通过：Windows 正斜杠请求/原生路径、Mac 符号链接、重复 resolve、
  出站身份与普通文件路径；未知身份、不同路径的显式身份和 remoteSessionId 保持隔离。
- 冷启动还复现了物理 online、项目 RPC 永久等待：hello 与 Initialize 同批到达时，旧适配器
  在 ChannelClient 注册前同步投递并丢失 Initialize。现在由连接适配器在消费者注册后交付。
- Mac 以真实 TCP、真实加密握手和真实 RPC 执行临时隔离场景（仅身份目录使用内存 fixture）：
  hello + Initialize 同次写入，旧连接实现超时且服务端收到 0 次请求；修复实现成功完成请求。
  修复后重复 10 次均成功。该场景位于本机忽略产物，不新增 App 业务单测。
- 双端最终验证包已安装并核对产物一致性，Mac 签名验证通过；双向冷启动历史会话读取与输入框
  就绪通过，无归属、冷恢复错误和残留离线提示。没有向模型发送消息。
- 后续长测约 135 秒捕获真实重连，广播/元数据没有风暴；继续确认中继按设备 ID 清流会跨角色、
  跨连接代际误伤。`main_test.go` 的 6 个连接隔离测试中旧实现 5 个失败，修复后全部通过
  `go test -race`，`go vet` 通过；真实 WebSocket 冒烟与新增无关角色换代回归通过。
  中继已部署连接归属修复并保留旧二进制，服务重启后两端应用不重启即可恢复双向会话读取。
- 又一轮观察到 250 秒后因 SSH 调试转发退出、CDP 超时而失败，原日志保留；这不能标为完整长测
  通过。验收入口增加 `--local <本机CDP端口> 600`，两端分别本地采样，排除 SSH 观测通道依赖。
  独立观测曾完成双端 10 分钟，但随后的 Mac 单端重启又暴露了握手发布竞态，不能据此结束验收。
- 最终补上连接发布屏障：hello 后同批关流必须拒绝；尚未发布的失败尝试不触发 owner 的 onClose，
  只走调用方既有重试。隔离运行时场景确认旧实现会接受已关闭连接且通知 owner，新实现拒绝并且
  不通知 owner；原真实 TCP 初始化场景再次重复 10 次成功。双端已安装包含该修复的包。
  保持 Windows 主进程不变、重启 Mac 后，双向历史会话和输入框恢复通过。
  这一轮最终包独立观测通过：Mac 600.9 秒、Windows 601.1 秒，各采样 120 次；均无重连或
  离线提示，前后对端项目/任务 RPC 可读。两端各发送一次项目失效通知，元数据调用累计 2 / 1，
  广播计数 4 / 2，未持续增长。单端重启测试中 Windows 主进程保持不变。
- Node 24.14.0 下 typecheck、lint（0 errors / 1466 warnings）、架构检查（0 violations）通过。
  补充的 CLI continuous/replayable 回归未能启动：子工作区依赖已缺失的
  `@zcode/model-option-map@workspace:*`；没有恢复已移除模块或改动依赖清单。手机恢复链路未做真机验收。
  证据目录：`packages/desktop/.e2e-artifacts/paired-device-history-20261130/`（本机忽略产物）。

可重复运行的只读冷恢复回归（不向模型发送消息；会展开设备侧栏目录）：

```sh
node packages/desktop/test/e2e/remote-control/connection/manual-review/pending/paired-device-history-open.mjs \
  <Mac-CDP端口> <Windows转发CDP端口> <Windows任务id> <Mac任务id>
```

脚本同时检查历史行、输入框就绪、归属/冷恢复错误与离线提示，并要求成功状态持续至少 3 秒。

中继工程回归（独立 Go 入口，不属于 App 业务单测）：

```sh
go test -race services/device-relay/main.go services/device-relay/stun.go services/device-relay/main_test.go services/device-relay/contract_vectors_test.go services/device-relay/fault_boundary_test.go services/device-relay/product_test.go services/device-relay/p2p_test.go
go vet services/device-relay/main.go services/device-relay/stun.go services/device-relay/main_test.go services/device-relay/contract_vectors_test.go services/device-relay/fault_boundary_test.go services/device-relay/product_test.go services/device-relay/p2p_test.go
```

### 2026-11-29：4.0.4 真机 + 4.0.5 门禁

- `pnpm typecheck`、`pnpm architecture:check --changed`、全仓 `pnpm lint`（0 错误）、新增文件 `oxfmt --check`：通过。
- 端到端加密（往返、重放、伪造签名、身份不匹配、超大帧）：脚本实测通过。
- 中继冒烟测试（公网地址，经 nginx）：`smoke-test.mjs` 与 `smoke-roles.mjs` 全部通过；`pair-sync` 六条新用例（§7.2）连跑三轮通过，中继服务端已部署 pair-sync 版本。
- **真机实测（Mac ↔ ROG-9，4.0.4）**：界面配对入口与配对弹窗出现；局域网码与中继码配对均成功；ROG-9 → Mac 局域网直连连接成功（`connectHost OK`）；Mac → ROG-9 经中继配对后连接成功（见 §9 两条：局域网配对不经中继登记、Windows 防火墙挡直连）。
- **4.0.5 新增（门禁级）**：侧栏「已配对设备」页 E2E（入口位置/激活态互斥/页面渲染）；中继 pair-sync 冒烟。
- **未验证 / 已知限制**：
  - **配对连接上的「列对端项目 → 登记 → 展开任务 → 打开对话」链路**：每一环都复用 SSH 远程现成代码，但在配对连接上从未完整跑通，4.0.5 真机验收的第一项。
  - **局域网发现在本机不可用**：这台 Mac 有 Clash TUN 与 WireGuard 隧道，组播报 `EHOSTUNREACH 224.0.0.251:5353`。代码路径只验证了「能启动、失败时不影响其它功能」，需在正常家庭/办公网络上用两台真机验证。
  - ROG-9 经更新器重启时 47310 被旧实例占用（入站监听回退随机端口，中继不受影响）；Windows 防火墙未放行入站端口（Mac→ROG-9 只能走中继）。
  - 断线重连；ICE / NAT 打洞直连：未做（按方案排在后续）。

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
| 连接报「Provider Provisioning 首次同步失败」 | 控制端连上后向对端下发模型配置，目标端按设计拒绝；配对 Windows 投影出来的 WSL 项目（`paired-wsl://`）曾因只按 `paired-device://` 判定而漏过跳过逻辑 | 配对设备与配对 WSL 目标均不登记 Provider Provisioning（`isPairedDeviceProvisioningExcludedTarget`，2026-12-27） |
| 测试实例的设备信息接口永久挂起 | 临时签名的应用访问 macOS 钥匙串被系统弹窗挡住 | 测试实例设 `ZCODE_CREDENTIAL_SECRET_FILE` |
| 改名/撤销返回成功但列表不变 | 每个调用点各建了一份带缓存的「配对设备目录」，写入与读取落在不同缓存 | 改为进程内单例（`createPairedDeviceStore`） |
| 中继鉴权总是失败 | 服务端解析 Ed25519 SPKI 公钥的 DER 偏移写错 | 逐字节比对固定的 12 字节前缀 |
| 中继鉴权在服务器侧通过，客户端却收不到回帧 | WebSocket 握手劫持来的读写器带缓冲，写帧后没有刷新 | 每帧写完后 `Flush()` |
| 经中继配对时发起方把「已批准」判为不合法 | 中继在这条消息里回了空 `requestId`，而契约要求至少 8 字符 | `requestId` 改为可选，结果只靠 `pairRequestId` 关联 |
| 经中继的通道刚建好就断（`ChannelClient disposed`） | 中继把同一设备的第二条连接当成重复上线并踢掉第一条；而每台设备按设计有 main / host 两条连接 | 连接带角色，同一角色才替换，入站只投递给 main |
| 正式安装后侧栏没有「已配对设备」入口（无报错、无日志） | 渲染层的 `platform` 不是 preload 的透传，而是 `createDesktopPlatform()` 逐个手工映射的；配对的 11 个方法只在 preload 和 `IPlatformService` 里加了，这一层没加，入口组件判断 `listPairedDevices` 为空后直接不渲染 | 在 `createDesktopPlatform()` 补齐映射；新增 bridge 的检查清单是四层：preload → shared 接口 → `desktopPlatform.ts` → Main 的 handler；「打包产物里能搜到字面量」不能证明入口会渲染 |
| 真机 Mac→ROG-9 握手超时（ROG-9 端零入站痕迹，中继侧 `NOT_PAIRED`） | 局域网码配对不经中继，中继配对表没有这对关系，`handleStreamOpen` 的 `isPaired` 拒绝；客户端把流类 `error` 只打到 stderr，握手方只能等 15 秒超时 | 新增 `pair-sync`（§7.2，两侧声明才登记）+ 流错误上抛为 `paired-device.relay.<code>`、握手前流关闭立即失败 |
| 局域网码配对的两台设备走中继被拒（配对明明成功） | 同上一条的中继侧：中继只知道「经中继配对」的关系 | 同上 |
| Mac 直连 ROG-9 的入站端口（47310/回退端口）全部不通 | Windows 防火墙未放行；连接自动回退中继——中继路径不受影响，但直连优先的延迟多 1.5 秒 | 真机验收时按需放行；本版不做防火墙配置 |
| 设备页恒显示「此设备上没有已有项目」（对端明明有项目） | 页面按 `project.hostId === 配对 hostId` 过滤；但 `readTree({hostId})` 已经路由到那一台主机，返回的是**对端自己的**项目树，项目的 hostId 是对端主机 id（配对设备侧是 "local"），过滤把它们全丢掉 | 不按 hostId 过滤：`readTree({hostId})` 的返回天然只属于那一台主机 |
| 两端算出的 workspace identity 不一致 | 身份 authority 由「被访问设备」决定（`paired-device-<目标端 id>`），但目标端原先用**对端** id 派生，两端 authority 相反 | scope 增加 `localDeviceId`（本机 id），目标端按它派生 |
| 对端重启后控制端连续报「远程连接当前不可用，remoteSessionId=host-connection」（1–4 ms 内失败） | 连接断开时向注册表报 `recoverable: true`，注册表把条目置于「恢复中」等 Source Server 的 Manager 重连；配对设备没有 Manager，条目永久卡在恢复中，之后每次连接都复用这个死条目，根本不发起网络连接（`windowRemoteConnectionRegistry.ts` 的 `resolveEntry` 复用条件包含「恢复中且保活」） | 配对分支自己重连（§7.3）。注意：`recoverable: true` 的**前提是有人真的去重连**；曾改成 `recoverable: false` 是错的，已撤回 |
| 「添加到项目列表」成功后侧栏仍看不到对端的任务 | `mergeProjectTrees` 只收 `directory.entries` 里登记过的远端项目，且按 `task.hostId === hostId` 过滤任务；配对设备项目的 hostId 是对端自己的 `local`，任务全部被丢弃 | 配对设备走单独分支：绕过 entries 门槛、项目与任务统一赋控制端 hostId（§3.6） |
| 启动时对端不在线，之后对端上线了，控制端仍一直显示离线（日志只有一条 `URL Server startup reconnect failed {"error":{}}`） | 首连失败直接抛给调用方，重试循环只挂在「连上之后的断开」上；注册表对失败条目置 `failed`，`resolveEntry` 复用条件只排除 `disconnected`，死条目被永久复用 | 首连进同一个退避循环，promise 保持 pending 直到接通或被释放（§7.3） |
| Host 启动后新配对的设备，Host 连接时报 `paired-device.notPaired` | 配对目录写入只发生在 Main 进程，Host 只读；Host 的目录缓存进程内永不过期，看不到之后新增/撤销的配对。真机未暴露只因每次新配对后恰好重启过应用 | store 增加 `reload()`，Host 连接前重读（§7.3.2） |
| 控制端界面打开目标端会话必报 `fault.connection.handshakeRequired`（目标端日志成串 `subscribeSessionsIndexV4 FAIL (0.0ms)`，126 连败） | hello/clientHello 无 workspace 参数，被第一跳 connection scope 就地消费；目标端桌面 Host 的入站 scope 按 terminal-client 创建，要求转发连接上先 hello——hello 永远到不了 | 配对入站附件的 scope 以 `trusted-host-relay` 创建（§4.1），与 server-core 对受信中继同语义 |
| 目标不在配对目录（如目录里的自指残留条目）导致连接每 30 s 永久重试（4.0.8 真机：`notPaired` 重试 50+ 次不停止） | 4.0.8 把首连改进退避循环时没有区分瞬时/永久错误；`notPaired` 这类重试结果恒定的错误被无限重试 | 永久错误立即抛出不重试；连接前比较目标与本机 deviceId，自指直接 `paired-device.selfTarget`（§7.3） |
| 撤销配对 / 自指残留后，远程目录里的配对主机条目永远留下，每次启动都白连一次 | 撤销只删凭据记录与连接，不删 remote-projects 目录条目；`pair-sync` 全量重声明也不触碰本地目录 | 切换器 reload 时把「配对主机但设备已不在配对列表」的条目 `removeHost`（§7.3） |
| 隔离实例停在登录页，渲染层的验证入口（`__testActions`）拿不到 | 不是「没登录」：`__testActions` 只在构建期开关 `VITE_ZCODE_E2E_STORE_BRIDGE=1` 下注册，production 身份的包不注册；且 E2E 身份是 `ZCODE_ENV=test` | 隔离验证包必须用 `ZCODE_ENV=test VITE_ZCODE_E2E_STORE_BRIDGE=1` 构建，并在两个窗口各点一次「跳过登录」 |
| 用 `window.zcode.connectRemote` 验证重连，结果 PASS 但无效 | 它带 `requestId` 幂等与 `reusedConnection` 语义，会复用现有连接，没真正重连 | 验证入口走 `remote-projects.connectHost`（§7.4） |
| 验证脚本里任务相关的断言「全部通过」但其实什么都没验 | 对端树里 0 个任务时 `every()` 对空数组恒真 | 空数据记 FAIL 并注明「空验」，不记 PASS（`step0a.mjs`） |
| 控制端开着 Clash TUN 且不在目标局域网时，切换设备永远连不上，日志每 35 秒一条 `paired-device.stream.closed`（2026-12-06 真机，连续 300+ 次） | TUN 就地应答连接请求，到目标局域网地址的 `connect` 0 毫秒成功；回落中继只认「连接阶段报错或超时」，于是每轮重试都停在一条注定被代理关闭的假连接上，请求从未到达中继 | 局域网承载以「1.5 秒内收到对端 hello」为可用判据，未达成即销毁并回落中继（§4；验收见 §8 2026-12-06） |

## 10. 错误分类（草案，2026-12-20）

> 状态：**现行行为盘点 + 分类草案，未实施**。承接[焚诀四端互联架构重构方案 §8.3](../../documents/方案设计/焚诀四端互联架构重构方案.md) 施工前准备里「冻结错误分类的规格」一项。本节只记录与提案，不改任何代码；落地前需评审。每条现状都能追到源码位置。

> **评审结论（2026-12-20，逐条回源码复核）**：现状盘点基本成立，七处不一致 E1–E7 全部能在源码里找到依据；发现并更正了三处盘点错误，对提案有一条保留意见。
>
> - **更正的盘点错误**：① 桌面字面量总数是 54 不是 52（`pair.*` 14 不是 13，`relay.*` 9 不是 7）；② 中继是 **7 个码**不是 9——初稿表头与表体自相矛盾，表体一直是对的；③ §10.4 第 3 条「Dart 侧没有测试入口」已过时，`apps/fenjue-mobile/test/paired/` 现有两个测试文件。
> - **分类维度可用，并被一次真实修复检验过**：D1（目标端拒绝握手不回传原因）按本节分类是 `source: peer` / `stage: session` / `class: permanent 或 incompatible`。修复前的错码 `relay.notConfigured`、`stream.closed` 之所以无法归类，正是因为它们是 `source: local` 的瞬时错误**顶替**了对端的判定——这印证了 §10.3「属性由产生者填写」的必要性：原因必须来自做出判定的那一端，不能由发起端猜测。新的 `paired-device.handshake.rejected.<reason>` 即为此而设。
> - **保留意见（§10.4 第 1 条「现有的 `Error.message` 字符串在过渡期保留，作为 `detail`」）**：过渡期内永久/瞬时的判定仍然是对 `message` 做子串匹配（E5）。实测这个匹配对「以清单项为前缀的未知码」会误判为永久，而 `handshake.rejected.` 前缀项又依赖子串语义。建议过渡期至少把判定改成**前缀白名单 + 已知后缀枚举**（`rejected.` 后面必须是七类之一），而不是无限定地 `includes`；v3 落地时再整体换成按属性判断。
> - **未实施**：§10.3 / §10.4 仍是提案。按方案 §8.3，错误分类的正式冻结要与 v3 协议一并设计。

### 10.1 三端现状

三端各有一套错误表达，互不对应。下表是 2026-12-20 逐个追到产生点的结果，不是字面量计数。

| 端 | 表达方式 | 数量 | 位置 |
|---|---|---|---|
| 桌面（TypeScript） | `paired-device.<组>.<原因>` 字符串，放在 `Error.message` 里 | 54 个不同的字面量（2026-12-20 评审复核，初稿写 52）；另有两类动态拼接（`paired-device.relay.<中继码>`、`paired-device.handshake.rejected.<原因>`） | `packages/desktop/src/{host,main/paired-devices,shared/paired-devices}` |
| 桌面消费中继错误 | 把中继码**原样拼**成 `paired-device.relay.<CODE>` | 10 种形态 | [relayClient.ts](../../packages/desktop/src/shared/paired-devices/relayClient.ts) `handleMessage` 的 error 分支 |
| 中继（Go） | 裸字符串码 + 英文 message，JSON `{"type":"error","error":{"code","message","requestId"}}` | 19 个发射点、**7 个不同的码**（2026-12-20 评审复核，初稿写 9） | [main.go](../../services/device-relay/main.go) 的 `sendError` / `relayError` |
| 手机（Dart） | `StateError` / `FormatException` / `ArgumentError` + 中文文案 | 约 30 个抛出点 | `apps/fenjue-mobile/lib/paired/*.dart` |

**桌面 9 组字面量**（按产生点归档）：

| 组 | 个数 | 含义 | 主要产生点 |
|---|---|---|---|
| `pair.*` | 14 | 发起配对失败（码无效、已过期、被拒、签名错、产品不符、传输不可用等） | `pairingClient.ts`、`inboundAcceptor.ts` |
| `relay.*` | 9 | 本机中继客户端状态（未配置、离线、断开、已停止、超时、地址无效）加两个消费中继码的点（`relay.NOT_PAIRED`、`relay.REVOKED`） | `relayClient.ts`、`pairedDeviceConnection.ts`、`pairedDeviceService.ts` |
| `handshake.*` | 8（另有 `unsupportedProtocol` 与动态的 `rejected.<原因>`，2026-12-20 随 D1 修复新增） | 端到端会话握手失败（签名错、身份不符、产品不符、已撤销、未配对、超时、格式错） | `deviceSessionCrypto.ts`、`inboundAcceptor.ts`、`pairedDeviceConnection.ts` |
| `session.*` | 4 | AEAD 流的帧错误（重放、计数器耗尽、期望帧类型不符） | `deviceSessionCrypto.ts`、`inboundAcceptor.ts`、`pairedDeviceConnection.ts` |
| 入站 acceptor 自身 | 7 | 未启动 / 已启动 / 无可用 Host / 入站队列溢出 / 手机不可用 / 角色缺失 / 控制端不得挂桌面 attachment | `inboundAcceptor.ts`、`main/index.ts` |
| 目标与身份 | 6 | 目标串无效、目标就是本机、不在配对目录、身份变更需先撤销、工作区不可用 / 缺路径 | `pairedDeviceConnection.ts`、`pairedDeviceStore.ts`、`pairedDeviceWorkspaceIdentity.ts` |
| `lan.*` | 2 | 局域网直连超时、局域网握手超时 | `pairedDeviceConnection.ts`、`pairingClient.ts` |
| `frame.tooLarge` / `receiveQueueOverflow` / `stream.closed` | 3 | 帧过大、接收队列溢出、流被关闭 | `frameCodec.ts`、`inboundAcceptor.ts`、`pairedDeviceConnection.ts` |
| `rename.*` | 2 | 改名时目标不在目录、名称为空 | `pairingClient.ts` |

**中继 7 个码与 19 个发射点**（2026-12-20 评审复核：初稿表头写 9，表体一直是 7 行，表头有误）：

| 码 | 发射点数 | 含义 |
|---|---|---|
| `AUTH_FAILED` | 7 | **一个大杂烩**：旧连接被新连接顶替、手机申请缺签名角色、申请签名无效、连接已不是当前代际、首条消息不是 auth、auth 格式错、鉴权失败 |
| `PROTOCOL` | 7 | 消息格式错、未知消息类型、批准缺设备记录、流 ID 重复、帧过大 |
| `TARGET_OFFLINE` | 2 | 配对目标离线、开流目标离线 |
| `PAIR_CODE_INVALID` | 1 | 配对码无效或过期 |
| `PAIR_CODE_EXPIRED` | 1 | 配对申请未知或已过期 |
| `NOT_PAIRED` | 1 | 开流时双方未配对 |
| `RATE_LIMITED` | 1 | 配对申请过于频繁 |

### 10.2 已查实的不一致

每条都追到了产生点与消费点。它们是分类草案要解决的问题，**尚未修复**。

| 编号 | 现状 | 依据 | 影响 |
|---|---|---|---|
| E1 | **用户看到的是内部码**。桌面配对失败的提示是 `配对失败：{error}`，`{error}` 直接填入 `result.error`，即 `paired-device.pair.rejected` 这类原始码 | [PairedDevicesDialog.tsx](../../packages/ui/src/paired-devices/PairedDevicesDialog.tsx) 调用 `requestPairedDevicePairing` 的失败分支；i18n `pairedDevices.add.failed`（zh：`配对失败：{error}`） | 用户无法据此判断该怎么做（换码？等对方上线？升级版本？） |
| E2 | **手机把所有原因折叠成一句话**。中继回的 `error.code` 被读出后未保存；配对失败一律「配对请求被中继拒绝」，开流失败一律「中继拒绝建立设备连接」 | `apps/fenjue-mobile/lib/paired/pairing_client.dart`、`relay_stream.dart` 的 error 分支 | 方案 §8.2 第 5 行记录的现象；「码过期」「对方不在线」「版本太旧」在手机上无法区分 |
| E3 | **`AUTH_FAILED` 一码多义**。7 个发射点含义互不相干，只有英文 `message` 能区分 | §10.1 中继表 | 按 `code` 做策略（重试 / 阻断 / 提示升级）必然误判；D1「`productMismatch` 被当作瞬时错误」是同类问题的另一处 |
| E4 | **桌面为三个中继从不发出的码做了处理**。`relayErrorSchema` 枚举 10 个码，中继只发 7 个；`TARGET_UNKNOWN`、`REVOKED`、`INTERNAL` 从未出现在中继源码里。其中 `paired-device.relay.REVOKED` 还列在「永久错误不重试」清单中 | [relay.ts](../../packages/shared/src/paired-devices/relay.ts) 的 `relayErrorSchema`；[pairedDeviceConnection.ts](../../packages/desktop/src/host/pairedDeviceConnection.ts) 的 `PERMANENT_CONNECT_ERROR_PATTERNS`；中继撤销走的是 `revoked` 消息而不是 error | 清单里有一条永远不会命中；真实的中继错误是否被正确判为永久，需逐个核对 |
| E5 | **「永久 / 瞬时」按子串匹配**。`isPermanentPairedDeviceConnectError` 用 `message.includes(pattern)` 判断 | 同上 | 与 E3 叠加：`paired-device.relay.AUTH_FAILED` 这个动态串不在清单里，被顶替、签名错、连接失效全部当瞬时错误重试。反向问题同样存在（2026-12-20 评审探测）：以清单项为前缀的未知码会被误判为永久，例如 `paired-device.notPairedXYZ`；而 D1 修复加入的 `handshake.rejected.` 前缀项恰恰**依赖**子串语义去匹配七种原因。所以不能简单改成整串相等——v3 应改为按结构化属性判断（§10.3），不再对字符串做匹配 |
| E6 | **手机端缺少对应码**。Dart 只有 8 个 `paired-device.*` 码（帧与会话层），其余全部是裸文案；同一语义在两端名字不同（桌面 `pair.expiredCode` ↔ 手机 `配对码已过期`） | `apps/fenjue-mobile/lib/paired/*.dart` | 无法做跨端一致的用户提示，也无法按码统计 |
| E7 | **重放保护与注释不符（已修复，2026-12-20）**。此前中继只校验 auth 的时间戳窗口，不记录 nonce；用测试证实同一条 auth（同 nonce、同签名）重放被接受，重放者拿到 `auth_ack` 并顶掉原连接 | 修复前：`handleAuth` 仅比较 `msg.Timestamp` 与当前时间，`nonce` 在全文件只出现在结构体与签名载荷两处。**修复后**：中继在内存里记录每台设备已用的 nonce，保留 `authWindow`（5 分钟）加余量；验签通过后才记录，重复即拒。测试 `TestAuthReplayWithSameNonceIsRejected` 及四条护栏（合法重登仍顶替、记录按设备隔离、伪造签名不消耗 nonce、过期记录被淘汰），另有两个冒烟脚本与真实 WebSocket 重放端到端 5/5 | **已于 2026-12-20 14:09 部署到中枢殿**：线上二进制 sha256 `d579a7ff…`（由 `143d260e` 构建；部署前先确认线上跑的是 `0b02ef3b`——用相同参数重建的结果与线上二进制逐字节一致，所以上线的只有这一个提交的改动）。停启在同一秒内完成，8 条既有连接全部重连；生产探测 6/6（经公网 nginx 入口原样重放被 `AUTH_FAILED` 拒、换角色重放同样被拒、原连接不受影响、新 nonce 的合法重登通过），部署后除探测外零 auth 拒绝。回滚：`/opt/zcode-device-relay/device-relay.bak-20261220-pre-d12`，state 备份 `/var/lib/private/zcode-device-relay-state.pre-d12-20262012.json`。修复前的影响面：桌面默认中继地址是明文 `ws://` 经 80 端口 nginx 转发（§7），且[自建中继 TLS 文档](../../docs/mobile/self-hosted-relay-tls.md)写明「旧桌面 WS 入口保持兼容」，链路上的 auth 可被截获重放；手机端强制 WSS 不受影响。修复是纯服务端的，两端客户端无需改动（它们本来就每次生成 16 字节随机 nonce 并签进载荷）。**残余风险**：nonce 记录不落盘，中继重启后清空——但时间戳窗口把可重放范围限制在签发后 5 分钟内，重启窗口内的重放风险可接受，如实记录 |

### 10.3 分类维度（提案）

每个错误用一组正交属性描述，而不是把语义塞进一个字符串。属性由**产生者**填写，消费者按属性决策，不再解析文案。

| 属性 | 取值 | 决定什么 |
|---|---|---|
| `source` | `local` / `relay` / `peer` / `runtime` | 错误是谁判定的；`peer` 与 `relay` 的断言可信度不同 |
| `stage` | `dial` / `auth` / `pair` / `approve` / `stream-open` / `stream` / `session` / `workspace` | 在哪一步失败；决定是否换路（LAN ↔ 中继） |
| `class` | `transient`（重试有意义）/ `permanent`（重试结果恒定）/ `incompatible`（版本或产品不匹配）/ `unauthenticated`（对方未证明身份） | 是否重试、是否退避、是否阻断、是否提示升级 |
| `retryable` | 布尔，由 `class` 推导 | 重连循环的准入 |
| `action` | `wait` / `re-pair` / `upgrade` / `re-enter-code` / `none` | 给用户的下一步；UI 文案按它选，不按码翻 |
| `detail` | 自由文本，仅供日志 | 不进 UI |

**`class` 的判定规则**（草案）：

- `unauthenticated`：签名无效、身份不符、公钥不匹配、重放。**未认证的关闭不得据此吊销或永久锁死设备**（方案 §4 原文），只限频。
- `incompatible`：产品不符、协议版本低于本地下限、缺必需能力、旧手机缺签名角色。**可信的不兼容才进入长期阻断**；中继单方回的 `AUTH_FAILED` 不算可信，需带可验证原因。
- `permanent`：目标不在配对目录、目标是自己、已撤销、码无效、码已过期且已确认过期。
- `transient`：对端离线、网络不可达、握手超时、中继未配置 / 离线 / 断开、被顶替、限频。

### 10.4 迁移约束（提案）

1. **产生者只发结构化错误，消费者只读属性。** 新增错误一律带 `source / stage / class / action`；现有的 `Error.message` 字符串在过渡期保留，作为 `detail`。
2. **中继的码拆到一码一义。** 至少把 `AUTH_FAILED` 拆成 `superseded` / `roleRequired` / `badSignature` / `staleConnection` / `authFailed`；`PROTOCOL` 同理。拆分须与 v3 的新入口一并设计（方案 §6「中继先提供并行的新入口」），旧入口的码不动。
3. **三端共用一份码表。** 与[黄金样例](../../packages/shared/test/fixtures/paired-devices-contract-vectors.json)同样的做法：码表是单一事实来源，三端各自的合同测试断言「本端产生的每个错误都在表里、表里本端会遇到的每个错误都有处理」。 Dart 侧的测试入口已具备（2026-12-20 起 `apps/fenjue-mobile/test/paired/`，`flutter test`）：现有 `contract_vectors_test.dart`（配对申请黄金样例）与 `hello_reject_test.dart`（握手拒绝帧），可直接扩成码表合同测试。
4. **UI 按 `action` 选文案。** E1 与 E2 一起解决：桌面不再把原始码塞进提示，手机不再折叠原因。
5. **不在本草案里做的事**：不修 D1–D11 中的任何一项（它们各自单独立项）；不改 E7 涉及的重放保护；不新增权限相关错误（本期不做细分权限）。

## 11. 连接代次与授权代次（草案，2026-12-20）

> 状态：**现行语义盘点 + 缺口 + 提案，未实施**。承接[焚诀四端互联架构重构方案 §8.3](../../documents/方案设计/焚诀四端互联架构重构方案.md) 施工前准备里「冻结连接与授权代次的规格」一项。本节只记录与提案，不改任何代码。现行语义由 [fault_boundary_test.go](../../services/device-relay/fault_boundary_test.go) 的 `TestGeneration*` 钉住。

> **评审结论（2026-12-20，逐条回源码复核）**：现行语义盘点成立，五个缺口 G1–G5 全部能在源码里找到依据；发现并更正了一处事实错误，并新增一处盘点遗漏的缺口 G6。
>
> - **更正**：G3 初稿写「两条撤销路径都有 5 分钟时间窗口」，错。只有 LAN 路径有（`handleIncomingRevoke`）；中继路径的 `revoked` 消息只有 `{ type, byDeviceId }`，桌面收到即删、无任何校验，也**没有代次**。风险仍低的原因不是窗口，而是中继只向当时在线的连接发一次、不重放——「迟到」只可能来自传输延迟。G3 已按此改写。
> - **盘点遗漏的一个缺口，已登记为 G6（中继转发的撤销未经对端签名）**：LAN 路径的撤销要验对端设备私钥的签名，中继路径却只凭中继转发的 `{ type: "revoked", byDeviceId }` 就删本地记录，桌面不做任何独立验证。**边界要划清**：普通第三方利用不了——中继要求首条消息是 auth，所有控制消息（含 `revoke`）都只在鉴权后分发，`byDeviceId` 取的是鉴权过的连接身份（[main.go](../../services/device-relay/main.go) 913–955 行，已核）。真正的暴露面是方案威胁模型里「可能失陷的中继」：失陷的中继可以对任意一对已配对设备伪造撤销，后果是双方互删记录、需重新人工批准才能恢复，属拒绝服务而非越权。修法是撤销通知由撤销方设备签名、桌面验签（LAN 路径已有的做法），中继只做转发。
> - **提案本身没有异议**：连接代次显式化、授权代次进签名载荷、`pair-sync` 要求同代次，与方案 §3「撤销优先，迟到确认不得恢复授权」一致，能关闭 G1 / G2 / G4。G6 的修法与授权代次天然契合（撤销通知带 `grantGeneration` 且被签名覆盖），应并入同一轮 v3 设计。
> - **未实施**：§11.3 / §11.4 仍是提案；线格式与签名载荷的改动属于 v3 协议设计。

### 11.1 现行语义

**协议里没有任何显式的代次字段。** 配对申请、设备记录、中继消息、会话握手里都找不到 `generation` / `epoch` / `grantId` / `revokedAt`。方案 §2 要求的「连接代次隔离迟到回调，授权代次隔离旧许可」在现行实现里分别由两套隐含机制承担，而且只有连接代次是健全的。

| 层 | 现行机制 | 语义 | 是否健全 |
|---|---|---|---|
| 中继的连接代次 | `online[设备\|角色]` 存的是 `*device` **指针**；流用 `st.A` / `st.B` 持有创建它的连接 | 同设备同角色重登换一个新 `device`，旧指针在所有判定里自然失效：旧连接不能开流、不能发帧、不能关流，旧连接的迟到断开不碰新代际的流 | 是 |
| 桌面注册表的连接代次 | `transitionEpoch` 计数器 + `closePhase`（`none` / `recovering` / `terminal`） | 每次状态转换加一，用来丢弃过期的异步结果 | 是；但配对连接在「恢复中」时 `connectSource` 立即失败而非等待（§8.4 D10） |
| 授权（配对关系） | 中继 `state.Pairs` 里的一个布尔值；两端本地一份设备记录 | **没有代次**。撤销 = 删布尔值 + 删记录；重新配对 = 再写一次。无法区分「新授权」与「迟到的旧声明」 | **否**，见 §11.2 |
| 授权的时间戳 | 设备记录里的 `pairedAt` | 只是展示用的配对时间，不参与任何判定 | 不适用 |

**中继侧已由测试钉住的行为**（`TestGeneration*`，6 个）：

| 测试 | 钉住的现行行为 |
|---|---|
| `StaleConnectionCannotFrameOrCloseReplacementStream` | 旧连接的 frame 与 close 都碰不到新代际的流 |
| `StreamIsOwnedByCreatingConnection` | 流属于创建它的连接；该连接被顶替并断开时流关闭、对端收到 `stream-close` |
| `RevokedPairIsReestablishedByTwoLatePairSyncs` | 撤销后双方各发一次 `pair-sync`，配对关系被重新登记 |
| `RevokedPairSurvivesSingleLatePairSync` | 只有一方声明时不恢复；但该侧声明**驻留** |
| `OfflineRevokedDeviceReconnectsWithSingleClaim` | 离线被撤销的设备重连并声明，不会自行恢复；撤销清掉两个方向的声明 |
| `RepairAfterRevokeRequiresNewApproval` | 重新走配对申请并批准，配对关系恢复（唯一的合法恢复路径） |

### 11.2 已查实的缺口

| 编号 | 缺口 | 依据 | 真实风险 |
|---|---|---|---|
| G1 | **撤销不留痕**。`handleRevoke` 删除 `Pairs` 与两侧声明后，中继不再记得这对设备曾被撤销。此后双方只要各发一次 `pair-sync`，配对关系即恢复，不经任何批准 | `handlePairSync` 只看此刻两侧是否都声明；`TestGenerationRevokedPairIsReestablishedByTwoLatePairSyncs` | 到达该状态需要**两端本地都还留着对方的配对记录**。撤销是双向删除的（对端在线时收 `revoked` 消息后删本地记录），所以正常流程走不到。需要一端没收到撤销（离线）且另一端也因故仍留有记录。属**没有护栏**，不是日常会触发的缺陷 |
| G2 | **单侧声明会驻留**。一方迟到声明后，这条声明一直留在中继，等对端将来任意一次声明即配成 | `TestGenerationRevokedPairSurvivesSingleLatePairSync` 断言 `pairClaims` 保留 | 与 G1 同源。驻留没有过期时间，中继重启才会清空：`state` 结构只有 `Devices` / `Pairs` / `RelayCodes`，`saveLocked` 只编码 `s.state`，`pairClaims` 从不落盘 |
| G3 | **撤销与重配无法区分**。设备记录只有一个 `pairedAt`，撤销后重新配对得到一条与之前无法区分的记录；入站撤销按设备 ID 找到记录就删，不核对这条记录是不是签发撤销时的那一条。迟到的撤销通知会把**新**的配对删掉 | [handleIncomingRevoke](../../packages/desktop/src/shared/paired-devices/pairingClient.ts)（LAN 路径）：验签、校验时间戳，按 `deviceId` 找记录后 `store.remove`；中继路径的 `revoked` 消息只有 `{ type, byDeviceId }`（[relay.ts](../../packages/shared/src/paired-devices/relay.ts)），桌面 `onRevoked` 收到即删、无任何校验 | **两条路径的防护不同**（2026-12-20 评审复核；初稿写「两条都有 5 分钟窗口」，错）：LAN 路径有 5 分钟窗口（`handleIncomingRevoke` 第 263 行），窗口外自动失效；**中继路径没有窗口、也没有代次**，但中继只向当时在线的目标连接发一次 `revoked`（[main.go `handleRevoke`](../../services/device-relay/main.go)），不持久化、不重放，所以「迟到」只可能来自传输延迟，重配要在那之间完成并获批，实际风险低。中继侧对 `revoked` 的处理有 `TestRevokeNotifiesEveryTargetRoleBeforeStreamClose` 覆盖顺序，不覆盖代次；桌面侧无自动化测试 |
| G4 | **「已撤销」不落盘**。中继的撤销只删内存与状态文件里的 `Pairs`，不留任何记录；中继重启后连「曾被撤销」都没有 | `state` 结构只有 `Devices` / `Pairs` / `RelayCodes` | 与 G1 同源：重启后迟到声明同样能恢复。`loadState` 只恢复 `Devices` / `Pairs` / `RelayCodes`，其余从空开始 |
| G5 | **桌面端没有授权状态**。`pairedDeviceRecordSchema` 没有 `revoked` / `generation` 字段；撤销就是删记录 | [contract.ts](../../packages/shared/src/paired-devices/contract.ts) | 方案 §3「撤销先持久化本地失效记录，阻止新请求」在现行实现里不存在。撤销后对端立刻重新发起配对会再次弹出审批——这是仅剩的护栏 |
| G6 | **中继转发的撤销未经对端签名**（2026-12-20 评审新增） | 中继的 `revoked` 消息只有 `{ type, byDeviceId }`，不带签名、时间戳或代次（[relay.ts](../../packages/shared/src/paired-devices/relay.ts)）；桌面 `onRevoked` 收到即 `store.remove`，无任何校验（[pairedDeviceService.ts](../../packages/desktop/src/main/paired-devices/pairedDeviceService.ts)）。对照 LAN 路径：`handleIncomingRevoke` 验签 + 5 分钟窗口 | 撤销的完整性完全寄托在中继上。普通第三方利用不了（中继先鉴权后分发），暴露面是「可能失陷的中继」（方案 §1 威胁模型）：可对任意已配对设备伪造撤销，致其互删记录，需重新人工批准——拒绝服务，非越权。中继侧 `TestRevokeNotifiesEveryTargetRoleBeforeStreamClose` 覆盖顺序，不覆盖来源真实性 |

### 11.3 提案

**连接代次（connection generation）**

现行中继的指针身份语义是健全的，问题在于它是**隐含**的：桌面注册表用自己的 `transitionEpoch`，中继用指针，两端对不上，也没有任何信息随消息传递。提案：

- 每条经认证的连接由**目标端**（acceptor / 中继）分配一个单调递增的 `connectionGeneration`，在会话握手与中继 `auth_ack` 里回给发起方。
- 此后该连接上的所有消息（开流、配对控制、撤销、指令）都携带 `{deviceId, connectionGeneration}`。接收方丢弃代次不匹配的消息——**等价于**现在中继的指针比较，但显式、可记录、可跨进程。
- 桌面注册表的 `transitionEpoch` 是**本地**实现细节，不上线格式。接入时以 `connectionGeneration` 为准重新映射。
- 连接代次**只**隔离迟到回调，不授予任何权限：新代次不能继承旧代次的流、审批或租约（与现行 `stream` 按连接持有一致）。

**授权代次（grant generation）**

这是现行实现完全缺失的部分。提案：

- 配对记录增加 `grantGeneration`（正整数）与 `revokedAt`（可选）。`grantGeneration` 由**批准方**在批准时分配，取值 = 该设备上一条记录的 `grantGeneration + 1`；首次配对为 1。
- 撤销**不再删记录**，而是写入 `{revokedAt, revokedBy}` 并保留 `grantGeneration`。设备目录成为授权的账本：能回答「这台设备上一次被撤销是何时、第几代」。
- 撤销通知携带被撤销的 `grantGeneration`。接收方只在本地记录的代次**等于**该值时执行撤销；小于则说明本地已经是更新的授权，忽略；大于说明通知超前，记录并待对账。
- 配对申请携带 `previousGrantGeneration`（发起方视角的本地上一次授权代次，首次为 0）。批准方据此决定新代次，并在回执里带回。**双端各自持久化后才生效**，与方案 §8.3 的配对事务时序图一致。
- `pair-sync` 声明携带 `grantGeneration`。中继只在两侧声明**同一代次**时登记配对关系，且拒绝代次小于它记录过的该设备对的最大已撤销代次。这一条直接关闭 G1 / G2 / G4。
- 方案 §3「禁止 A 经 B 自动取得 C 的配对权限」由代次的作用域保证：`grantGeneration` 是**每一对设备**独立的计数，不跨设备。

**与 v3 协议的关系**：两个代次字段进入 §4 所说的「认证覆盖完整协商结果、双方身份和新鲜挑战」——即代次必须被签名覆盖，不能像 `productId` 那样成为不受保护的自述（见[黄金样例](../../packages/shared/test/fixtures/paired-devices-contract-vectors.json) `_knownBoundaries`）。

### 11.4 与现行行为的衔接

| 现行 | 提案 | 迁移 |
|---|---|---|
| 撤销 = 删记录 | 撤销 = 写 `revokedAt`，记录保留 | 存量记录没有 `grantGeneration`，按 1 处理且视为未撤销；首次撤销时补写 |
| `pair-sync` 不带代次 | 带代次，且中继拒绝已撤销代次 | 旧端发的不带代次，中继按 v1 规则处理（与现行一致），不给 v3 待遇；方案 §4「禁止向旧帧硬加字段」 |
| 迟到撤销靠 5 分钟窗口 | 靠代次比对，窗口保留作为第二道防线 | 无需迁移 |
| `pairedAt` 仅展示 | 保留，仅展示 | 无变化 |

**不在本草案里做的事**：不实现上述任何一项；不修 G1–G5；代次字段的线格式与签名载荷的改动属于 v3 协议设计（方案 §4），须与配对事务（§8.3 时序图）一并评审。

### 11.5 测试入口

本节与 §10、§8.2 的现行行为由以下测试钉住，运行方式（在 `services/device-relay` 下）：

```
mise x go@1.27.4 -- go test -count=1 -race main.go stun.go main_test.go contract_vectors_test.go fault_boundary_test.go product_test.go p2p_test.go
```

共 30 个顶层测试、10 个子测试。

| 文件 | 内容 |
|---|---|
| `main_test.go` | 原有 9 个：撤销顺序、连接换代、角色隔离、多流 |
| `contract_vectors_test.go` | 跨语言黄金样例（与 TypeScript 读同一份文件），3 个 |
| `fault_boundary_test.go` | §8.2 五行故障边界（含对照）7 个 + auth 重放保护（D12 修复）5 个 + §11 代次语义 6 个 |

中继没有 `go.mod`，测试文件须逐个列在命令里；新增测试文件时同步更新本节与[变更记录](../../documents/变更记录.md)。`gofmt -l` 与 `go vet` 对同一组文件运行。
