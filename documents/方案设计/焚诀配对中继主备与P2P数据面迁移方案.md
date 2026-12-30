# 焚诀配对中继主备与 P2P 数据面迁移方案

> 状态：复审修订版，待评审，未实施。核对日期：2026-12-30；源码基准：`main@4977fa28`。本文描述目标架构，不代表行渊、阿里云或客户端已具备主备、复制或切换能力。
>
> 目标：①正常情况下由行渊运行配对中继主服务，阿里云保留固定公网入口、STUN 与故障备用；②配对设备的文件/RPC 数据尽量走 P2P，减少阿里云带宽并提升速度。本文只讨论 `services/device-relay` 与配对设备的数据通路，不迁移 Web Server、Source Server、任务运行时或发布对象存储。

## 1. 复审结论

**方向可行，但切流必须由实测收益门槛决定。** 行渊位于 CGNAT 后，客户端仍需先到阿里云公网入口；阿里云再经 WireGuard 把 WebSocket 转给行渊。P2P 成功时，文件数据绕开两台 relay；P2P 失败时，字节流经阿里云转到行渊、再从行渊回阿里云发给对端，阿里云带宽消耗会高于当前阿里云本机 relay。

推荐按两步推进：

1. **先在当前阿里云 relay 上测 P2P 文件数据面**，用真实附件/文件字节、哈希、传输耗时与 relay 字节计数，得到代表性设备组合的 P2P payload 占比和速度。此阶段不移动 relay，不改变生产路由。
2. **只有通过收益门槛后，才把主 `device-relay` 迁到行渊**，阿里云保留公网入口、唯一 epoch/提交协调、STUN 和完整备用实例。首期整个多产品 relay 实例作为一个单元迁移，不尝试按产品拆流量。

| 业务目标 | 迁移后能做到 | 限制与准入条件 |
| --- | --- | --- |
| 重要 relay 服务平时不运行在阿里云 | 正常 active `device-relay` 在行渊；阿里云留低流量入口/协调、STUN 与 standby | 阿里云仍是所有客户端的公网接入点和 failover 节点；阿里云整体不可用时，现有单 URL 客户端无法建立新 relay 连接 |
| 减少阿里云带宽 | 成功 P2P 的 payload 不经过阿里云；主服务进程和正常控制处理迁到行渊 | fallback 经过代理到行渊再返回阿里云，约为当前本机 relay 的两倍云端转发字节；实测 P2P payload 占比需高于约 50% 才有纯字节量 break-even，目标建议 ≥90% |
| 传包更快 | P2P 成功的配对设备传输不受阿里云 relay 带宽上限约束 | P2P 建连失败仍回退 relay；行渊上行、端点 ISP 与 UDP 可达率仍会限制速度；非配对公网下载不在本方案内 |

如果阶段 0 的 P2P payload 占比低于 break-even，**不执行主 relay 迁移切流**：继续使用阿里云 relay，只保留/验证 P2P 直传，避免为了把服务进程挪走而让多数传输更慢、云流量更大。用户若仍优先要求核心进程离云，可在评审时明确接受这一性能代价。

本方案仍在阿里云保留公网入口、epoch/commit 协调器、备用 relay 和配对状态副本。它表示正常 relay 服务进程迁到行渊，**不等于彻底没有关键控制组件或配对元数据留在云上**。若“重要服务不上云”也禁止协调器和状态副本驻云，则“两节点自动 failover + 阿里云公网入口”不满足该字面目标；需增加独立第三方 witness/控制点，或把故障提升改为人工确认，另行评审。

## 2. 当前实现与事实边界

### 2.1 Relay、状态和产品范围

- 代码位于 `services/device-relay/main.go`、`services/device-relay/stun.go`，Go 标准库单进程实现。
- 仓库部署记录为 `aliyun-hz`；现有客户端公网 URL 为 `ws://47.93.185.158/paired-relay/v1/ws`，nginx 转发至 `127.0.0.1:48731`。现场端口与配置必须在实施前复核。
- 同一 relay 实例按 `RELAY_PRODUCTS` 接纳多个产品命名空间，当前部署记录包含 `zcode,yiyuan`。首期按**整个实例、全部已启用产品命名空间**作为同一迁移/复制/故障单元。nginx 无法在 WebSocket 的应用层 auth 帧到达前按 product 安全分流；不做产品拆分，不删改现有白名单。
- 当前 relay 同时承担设备鉴权/在线登记、持久邀请码哈希路由、配对申请、`pair-sync`、撤销、P2P 信令和 fallback 字节流转发。P2P 信令有签名和 AEAD；relay 不保存 RPC 业务内容。
- 当前 JSON 状态文件含设备公钥/资料、配对关系、长期邀请码哈希；`saveLocked()` 通过临时文件再 rename，但目前不返回落盘错误。`handleAuth`、`handlePairSync`、`handlePairResolve`、`handleRevoke` 等在当前实现中于全局锁保护下修改状态并调用 `saveLocked()`。改成网络同步复制前必须拆出明确的状态事务，不能在 `s.mu` 下等待 WireGuard 往返。
- 在线连接、角色连接、pair claims、短期码、待处理申请、relay streams、P2P capability、auth nonce 与 P2P signal replay cache 都含进程内状态。失败切换后端点重连并重声明；安全相关 replay 状态不能因重启就无策略清空，见 §5.2。
- 客户端当前只配置一个 relay URL，没有主备发现/探活协议。首期保持公网 URL 不变，由阿里云入口选 active backend。

### 2.2 P2P 与文件数据

现行配对承载顺序为 LAN → P2P DataChannel → relay byte stream。DataChannel 打开后仍必须完成既有设备签名握手，成功后才允许 Host attachment；签名、身份、产品、角色、撤销或协议拒绝是终态，网络/资源预算失败按既有规则只回退一次 relay。STUN 是 binding-only，部署端口约定 UDP `3480`。

配对附件路径已改为控制端读字节、经配对通道上传、目标端物化；理论上连接走 P2P 时该字节通道承载文件数据，但必须用真实传输计数与 relay 侧计数交叉证明。设备列表显示 `p2p` 只能证明物理连接建立时的 transport，不能单独证明某次完整文件传输所有字节都走 P2P。

### 2.3 网络边界

网络记录显示行渊通过 WireGuard 加入阿里云 `10.9.0.0/24`，历史地址为 `10.9.0.6`，家侧 CGNAT。Mac ↔ 行渊 的 UDP 打洞实验成功，只证明端点间 ICE/P2P 可行；不证明公网客户端能直接进入行渊 TCP/WebSocket。实施前现场确认 WG 地址、路由、MTU、失联检测、行渊上行与高峰稳定性。

## 3. 目标架构与数据路径

### 3.1 正常及故障架构

```mermaid
flowchart LR
    C[控制端<br/>Mac / Windows / Android]
    T[目标端<br/>配对设备与 Host]

    subgraph Cloud[阿里云：公网边缘、协调器与备用]
        E[公网 nginx<br/>固定 relay URL]
        G[入口代理<br/>只路由当前 active epoch]
        Q[持久 epoch 与 commit index<br/>单一协调权威]
        B[standby device-relay<br/>已提交状态副本]
        S[独立 STUN Binding<br/>UDP 3480]
        E --> G
        Q --> G
        Q --> B
    end

    subgraph Home[行渊：正常 active]
        W[WireGuard 接口<br/>地址待现场核实]
        X[主 device-relay<br/>全部产品命名空间]
        D[主状态与安全 replay journal]
        W --> X
        X --> D
    end

    C -->|固定 URL 的 WebSocket| E
    G -->|active epoch 指向行渊| W
    X -->|prepare / commit 状态复制| B
    X <-->|standby 写入确认与 epoch lease| Q
    C -.->|STUN UDP 查询| S
    C <-->|P2P 建成：文件与 RPC 字节直传| T
    C -.->|P2P 失败：经公网入口 fallback| E
    G -.->|行渊被 fence 后 active 切到云| B
```

阿里云是公网入口与 failover 所在点；行渊是正常 relay active。P2P 成功的数据不会经过二者。fallback 仍经过阿里云入口，且因 relay 在行渊会多一次云↔行渊往返。

### 3.2 流量路径和云带宽 break-even

设 `p` 为代表性观察窗口内**经字节计数确认的 P2P payload bytes / 配对传输 payload bytes**。只比较 relay payload，不含很小的 STUN/信令和监控开销：

- 当前云 relay：每 1 字节 fallback payload 大约让云入口收 1 字节、发 1 字节。
- 行渊 relay + 阿里云入口代理：每 1 字节 fallback payload 大约让云入口收 2 字节、发 2 字节（客户端→云→行渊以及行渊→云→对端）。
- 因此新方案云端 relay ingress/egress 总字节量约为旧方案的 `2 × (1 - p)`。粗略 break-even 是 `p > 50%`；实际门槛须从监控定义和端点计数核算，并计入控制连接、TLS/WS frame、重连与代理额外开销。

| 流量 | 旧：relay 在阿里云 | 新：主 relay 在行渊 | 是否达到目标 |
| --- | --- | --- | --- |
| 控制、在线登记、P2P 信令 | 客户端 ↔ 阿里云 relay | 客户端 ↔ 阿里云入口 ↔ 行渊 | 主要是服务进程迁出；云仍承载入口与信令流量 |
| STUN Binding | 客户端 → 阿里云 UDP 3480 | 客户端 → 阿里云独立 UDP 3480 | 低流量保留在云；不承载文件字节 |
| P2P 成功的数据 | 控制端 ↔ 目标端 | 控制端 ↔ 目标端 | 数据不经过阿里云或行渊 relay |
| P2P fallback | 客户端 → 阿里云 relay → 对端 | 客户端 → 阿里云 → WG → 行渊 → WG → 阿里云 → 对端 | 新方案可能更慢，云端转发字节约翻倍 |
| 行渊失效 | 无此角色 | 客户端经固定 URL 连阿里云 standby | 云带宽承载全部 fallback，应急服务优先 |

**性能决策门槛：**目标 `p ≥ 90%`，且同网络条件 P2P 中位吞吐至少为现有 relay 的 2 倍；绝对最低的带宽准入是基于实测的全局 relay fallback 占比低于 50%。若低于 break-even，停止“行渊 active + 云代理所有 relay”的切流。云 CPU/服务重要性收益可单独评估，不能记成带宽收益。

### 3.3 固定 URL、端口与 WebSocket 生命周期

公网域名/URL 保持现状，客户端不负责主备发现。端口号只作为**候选部署值**，实施前核对监听和防火墙：

| 位置 | 候选监听 | 用途 |
| --- | --- | --- |
| 阿里云 nginx | 现有公网 URL 与 `/paired-relay/` | 客户端固定入口 |
| 阿里云入口代理 | `127.0.0.1:48732`（候选，须确认空闲） | nginx 上游；支持 WebSocket Upgrade、主动应用层健康检查、epoch 路由 |
| 阿里云 standby relay | `127.0.0.1:48733`（候选，须确认空闲） | 被提升后处理新连接；所有产品配置与主实例一致 |
| 行渊 active relay | WG 地址 `:48731`（候选，须确认空闲） | 仅隧道可达，不开家庭公网入站 |
| 阿里云 STUN | 公网 UDP `3480` | 独立运行，与 relay active 切换/重启解耦 |

当前 nginx 上游记录为 `127.0.0.1:48731`。切换顺序必须是：新代理和 standby 先使用空闲候选端口启动并本机验收；更新 nginx 上游到代理；验证公网 WebSocket；最后再停止/迁移旧 relay 监听。不得先抢占旧端口导致生产入口中断。

入口代理的健康检查不能只测 TCP 端口。active relay 提供内网 `/healthz`，只报告 ready、当前 epoch/revision 和关键状态存储是否可服务，不泄漏设备/配对资料。代理切到新 epoch 时，必须关闭指向旧 active 的已有 WebSocket；relay 自身也要因 lease/epoch 失效关闭旧连接，不能只切新连接而让旧主继续处理。

现有桌面默认入口为 `ws://`；本方案保持客户端 URL 兼容，**不增加客户端到阿里云边缘的传输加密**。WireGuard 只保护云与行渊之间的隧道，不能保护客户端到云这段。若威胁模型要求公网链路保密，应另立 WSS 兼容与证书迁移事项，不可声称本迁移解决了该风险。

## 4. 多产品、持久状态和临时状态

### 4.1 整个 relay 实例是首期复制单元

当前 `RELAY_PRODUCTS` 允许多个产品共用一份 relay 实例，且产品字段在 WebSocket auth 消息里。首期将 `zcode`、`yiyuan` 及生产当前启用的全部产品一起迁移并复制；云 standby 使用相同 allowlist、协议兼容与数据 schema。未经单独设计不得把某些产品留在旧实例、另一些走新实例，也不得在切换期同时让两实例独立收写同一产品。

### 4.2 状态分类

| 状态 | 当前落点 | 目标策略 |
| --- | --- | --- |
| 设备公钥与资料 `Devices` | JSON 持久状态 | 完整复制；注册公钥不可由复制覆盖/替换；账号资料更新按 revision 提交 |
| 配对关系 `Pairs` | JSON 持久状态 | 与撤销代次和墓碑一起复制；不能只复制 bool 关系 |
| 长期邀请码哈希 `RelayCodes` | JSON 持久状态 | 复制哈希，不传明文邀请码；变更要幂等且等提交确认 |
| 撤销 tombstone / grant generation | 当前规格记有缺口，尚无现行完整持久代次 | 本方案要求新增，所有 `revoke`、`pair-sync`、配对批准都带并校验单调授权代次 |
| auth nonce replay cache | 当前进程内 | 在有效时间窗口内复制到 standby 并先于 `auth_ack` 持久/确认，或采用经安全评审的等强方案；切换不能清空后立即接受仍在窗口内的捕获 auth |
| P2P signal replay tombstone / TTL | 当前进程内 | 至少在信令有效窗口内同步或在 promotion 时隔离相应旧 negotiation；依靠签名/AEAD/TTL，明确断言和测试 |
| `pairClaims`、在线角色、capability、stream、短期码、待处理配对申请 | 当前进程内 | 不迁移；切换关闭所有 relay 连接，客户端重连后重新声明；短期未完成配对请求需重试 |

不把 STUN 映射或 ICE candidates 放入 relay 状态快照。P2P capability 仅属于新 WebSocket 代次；旧代次关闭后客户端重新声明。现有 auth nonce 在进程重启后清空是已知残余风险；HA 不得默默扩大此风险，必须先确定 replay state 同步/失效策略，并做捕获请求跨 failover 测试。

## 5. 单写者、fencing 与状态提交

### 5.1 单一协调权威与 lease

自动主备不是 nginx upstream 的自动切换选项。首期指定**阿里云入口控制器为唯一 epoch/commit-index 权威**，持久保存单调递增的 fencing epoch、当前 active 节点和最后提交 revision；阿里云仍是轻量但关键的协调组件。其数据必须落盘并 fsync，重启不得回退 epoch。若阿里云协调器/公网入口不可用，行渊不能取得新 lease；lease 到期后主动 fail closed。由于公网入口本身也在阿里云，这类故障下客户端原本也无法重连。

1. 控制器只给一个 relay 节点签发含 `epoch`、有效期、revision 的 active lease。wall clock 不作为唯一边界；relay 用本地 monotonic timer 管 lease，并加时钟漂移/暂停安全余量。
2. 每条 relay WebSocket 在握手时绑定 epoch，并在整个会话中校验 lease。active lease 到期或收到更高 epoch 时，relay 关闭旧 epoch 的所有 WebSocket，拒绝新连接、auth、pair-sync、pair/revoke、P2P signal 和 stream 操作；不能仅由 HAProxy 把新连接切走。
3. 控制器只有在 active 应用健康失败、旧 lease 明确到期且旧 epoch 已被逻辑 fence 后，才 fsync 新 epoch 并提升 standby。切换判据使用应用层 health、复制 revision 和 lease；具体间隔/安全余量先在故障演练测定，本方案不预设 15/5 秒常量。
4. standby 只有在获得控制器签发的新 epoch 后才接受流量和写入。节点重启、WG 分区、旧连接迟到均不允许降低 epoch 或自动夺回 active。
5. 故障检测和 fencing 分工：入口代理保证新连接只去当前 epoch；relay 自身保证过期连接也被关闭；持久状态控制器保证 epoch/revision 不回退。三者都需实现和验收。

这不是 Raft 或多副本 quorum；它依赖阿里云单一持久协调器。该节点是方案明确保留的单点/控制面信任根。若不接受阿里云控制器仍是关键单点，必须另设计三节点/共识协调架构，不能把两节点互 ping 写成高可用。

### 5.2 持久写入事务与不确定结果

当前 handler 会在全局 `s.mu` 下直接变更 map 并调用不返回错误的 `saveLocked()`。实施必须先重构为串行状态写入 owner/事务，不得在全局服务 mutex 下做网络 I/O。事务的可观察规则：

1. 每个状态变更携带稳定 `operationId`（已有 request id 可复用；缺少的协议需增加）和 `epoch`。写入 owner 从当前已提交状态构造 revision `R+1` 的不可变候选，不直接修改 live map。
2. active 与 standby 分别写 pending snapshot/record，完成文件 fsync、原子 rename 和目录 fsync 后回 ACK `{epoch, revision, digest}`。revision、产品命名空间、schema version 必须严格匹配。
3. 阿里云唯一协调器在确认双方 prepare 一致后，将 `{epoch, revision, operationId, digest}` commit decision 原子落盘并 fsync；该记录是该 mutation 的线性化权威。只有确认 commit decision 后，active 将候选发布为 live state 并向客户端确认；standby 按 decision 应用该 revision。
4. **不确定结果 fail closed：**若 active 不知道协调器是否已经提交，不继续处理受该 state key 影响的 auth/pair/revoke/stream 请求，不返回成功；进入 reconcile 状态，按协调器 commit index 拉取已提交 revision。revoke 的受影响 pair 在不确定期间先拒绝新 stream/open，不得因旧 live bool 暂时放行。客户端用同一 `operationId` 查询/重试，避免邀请码重复创建、配对批准重复或撤销结果不明。
5. 未获 commit decision 的 pending revision 不能被 standby 提升；超过时限的 pending 数据隔离留存，不能当已提交快照。故障恢复时只装载协调器最后 commit revision。
6. 写入复制失败时，相关状态变更报可重试失败；当前 active 可继续服务不依赖该 mutation 的已有连接，但与受影响 key 相关的操作由 gate 阻止。若控制器或 revision 状态不一致，relay 整体进入 not-ready，而不是猜测恢复。

以上协议要先用状态机测试覆盖“每一步崩溃/丢包/ACK 丢失”的前后状态；如不准备实现 operation id、commit log、pending snapshot 和恢复协议，不应实施双写自动 failover。

### 5.3 撤销代次与授权安全

配对规格已有撤销不留痕的缺口（D13/G1）：`handleRevoke` 删除关系后，中继无法区分从未配对与已撤销；双方旧 `pair-sync` 都到达时可能重新建立关系。因此：

- 主备上线前，先在配对权威规格定义 `grantGeneration`/撤销墓碑，并冻结 TS、Go、Dart 合同与兼容边界。
- 配对批准创建新代次；撤销持久化更高代次 tombstone；`pair-sync` 必须声明当前代次，低于 tombstone 的声明拒绝。
- relay 只能转发与持久代次一致的 `stream-open`/P2P 信令；撤销 commit 后关闭两端相关 stream、连接或 negotiation，并通知对端。
- 回切、备用提升和旧客户端兼容不能删除墓碑、清零代次或以状态文件回滚恢复旧授权。
- 若旧客户端不携带代次，维持独立的旧版兼容策略并定义退出条件；不能静默给旧协议伪造新授权。

## 6. STUN 与公网入口的独立生命周期

客户端由现有 relay hostname 推导 `stun:<relay-host>:3480`，所以 STUN 首期继续由阿里云公网 UDP `3480` 服务。不要把 UDP 3480 通过普通 UDP 代理转发行渊后仍宣称能正确提供客户端 NAT 映射；代理可能改变服务端观察到的 source endpoint。

当前 `stun.go` 的 server 入口和 `device-relay` 同一二进制/进程启动。新架构要求在阿里云把 STUN 变为独立、长期运行的 STUN-only systemd service（或独立进程），复用 binding implementation；不能让备用 relay 的滚动更新/切主重启中断 STUN。部署顺序：

1. 先在回环地址/测试端口构建并验证 STUN-only 进程，不与生产 UDP 3480 同时绑定。
2. 维护窗口中停旧 relay 的 STUN listener，再立即启动独立 STUN-only 服务绑定公网 UDP 3480；这是短暂切换窗口，期间 ICE 失败按现有逻辑回退 relay。不能让两个进程同时抢占同一 UDP socket。
3. 外部 Mac/Windows/Android 分别验证公网 UDP 3480 Binding 响应、映射端口和 STUN-only 日志；通过后才恢复正常切流/发布。若启动或探测失败，按预案恢复旧 listener，不能停在无人监听状态。
4. 监控 STUN 独立进程；relay failover 不得改 hostname/port 或中断 STUN。

HTTP/WebSocket 入口 HAProxy/等效路由须支持 Upgrade 和长连接，health check 走受限内网 `/healthz`；入口本身、nginx、STUN 与 coordinator 都有独立监控。现行固定 URL 保持不变，客户端按现有连接退避重连。

## 7. 故障与切换时序

### 7.1 行渊失联

```mermaid
sequenceDiagram
    participant C as 客户端
    participant E as 阿里云公网入口/控制器
    participant X as 行渊 active relay
    participant B as 阿里云 standby relay
    participant T as 对端设备

    C->>E: 固定 URL 建立 WebSocket
    E->>X: 按当前 epoch 代理
    C->>X: auth / pair-sync / P2P signal
    C->>T: P2P 成功时数据直连

    Note over E,X: 行渊 relay 或 WireGuard 故障
    E->>X: 应用层健康检查失败
    E->>E: 等旧 lease 到期，持久化更高 epoch
    E->>X: 切断/等待旧 epoch 所有连接失效
    E->>B: 授予新 active epoch，装载最后 committed revision
    C-xE: 原 WebSocket 关闭
    C->>E: 现有客户端按原 URL 重连
    E->>B: 新连接只路由到已提升的 standby
    C->>B: 重新鉴权、pair-sync、P2P capability
    C->>T: P2P 重新协商；失败才走云端 relay
```

P2P 已建立且 DataChannel 未断时，设备间字节可能继续直传；不能据此认为新的信令、重连和 relay fallback 可用。relay 切换不能搬运 WebSocket、已进行中的 relay stream 或未完成配对请求。

### 7.2 行渊恢复与回切

- 云 standby 保持 active，不自动抢回流量。
- 行渊先清理旧 epoch；从阿里云拉取最新 committed state、安全 replay window 和产品配置，验证 schema、digest、授权墓碑与 revision；以 standby 身份 ready。
- 维护窗口中由云控制器签发更高 epoch 给行渊，入口改路由后再验证新连接；不允许两端同时 active。
- 回切失败时云继续 active；不能用行渊旧快照覆盖云端最新 revision。

### 7.3 故障矩阵

| 故障 | 预期行为 | 数据/带宽影响 | 恢复要求 |
| --- | --- | --- | --- |
| 行渊 relay 进程崩溃 | lease 到期后云 coordinator fence 旧 epoch，云 standby 提升；客户端原 URL 重连 | 现有 relay socket/stream 中断；P2P 通道可能继续；fallback 转由云承载 | 行渊只以 standby 恢复，先同步 committed revision |
| WG 分区但行渊进程仍活着 | 代理关闭旧连接；行渊 lease 到期后停止处理旧 epoch；云 standby 接管 | 不允许旧主与云端同时接受 state/stream 操作 | 注入长存活 socket，证明 lease 失效会关连接并拒绝请求 |
| 云 coordinator 暂时不可达 | 行渊 active 到期后 fail closed；不自发转为无协调主 | relay 暂停新 auth/状态变更，公网入口也可能不可达 | 恢复后核对 epoch/commit index，再发新 lease |
| 云 standby/存储不可用 | 不提升无最新 committed state 的副本；主节点对不能确认复制的持久变更 fail closed | 行渊 active 可服务未受影响的已提交 state；持久配对/撤销变更暂不可用 | 恢复 standby，提交滞后 revision 后再允许自动 failover |
| commit decision 已落盘但 ACK 丢失 | 相关 state key gate 住，旧值不再用于新授权/stream 判断；查询 operationId 和 commit index | 调用方可能暂时收到不确定结果 | 按 commit index 应用新 revision；重试复用原 operationId |
| 撤销写入后 failover | 已提交 tombstone/generation 随 revision 一起提升；旧 `pair-sync` 拒绝 | 旧连接与相关 stream/negotiation 关闭 | 不允许通过旧快照或旧客户端重声明复活授权 |
| auth/P2P replay cache 跨节点切换 | 有效窗口内的 nonce/tombstone 已复制或按明确 quarantine 规则拒绝 | 新连接会短暂重新认证；不能放宽签名/时间窗 | 跨 failover 重放测试通过，过期后正常重新连接 |
| P2P 被 UDP/NAT 阻断 | 按现有 5 秒协商预算只回退一次到 active relay | 行渊 active 模式下云转发字节约为当前路径两倍；云 standby 模式由云本机 relay 承载 | 统计 fallback 字节，若超过 break-even gate 不切主 |
| 阿里云公网入口故障 | 现有单 URL 客户端不能新建 relay/STUN 连接 | 已建立的 P2P 可能暂存活；relay 重连不可用 | 恢复云入口；这是首期明确保留的单点，不宣称 HA 覆盖 |
| STUN-only 服务故障 | P2P 新协商可能失败，按现有规则 fallback relay | 文件走 relay，速度可能下降；relay 不可因此被判定状态丢失 | 独立恢复 UDP 3480；不重启/切换 active relay 来间接修 STUN |

## 8. 实测收益与验收门槛

阶段 0 取至少 7 天基线：阿里云 ingress/egress、relay CPU/RSS、连接数、relay stream 字节、P2P 成功连接数和**文件 payload 字节数**、设备组合、文件大小/哈希、速度与失败率。日志不采文件名、内容、密钥、邀请码、SDP/candidates 或端点 IP。

建议 gate：

| Gate | Go 条件 | No-go 行为 |
| --- | --- | --- |
| G0 P2P 字节路径 | Mac↔行渊、Mac↔ROG-9、Android→桌面真实附件/文件以端点计数和 relay stream 计数交叉证明；哈希一致 | 只看到 `transport=p2p` 不算通过；先修/验证真实文件路径 |
| G1 云带宽 break-even | representative 7d P2P payload `p > 50%`，并将测量误差、信令和代理开销计入；目标 `p ≥ 90%` | 低于 break-even 不迁 active relay；保留云 relay，只推进已验证的 P2P 优化 |
| G2 速度收益 | 同设备对、同网络、同文件 relay/P2P 各至少 5 次；P2P 中位速度建议 ≥2 倍，报告中位数/P95/hash | 不以单次快包宣称普遍提速；记录端点上行/ISP 约束 |
| G3 状态正确性 | crash matrix 每个事务点重启后只出现 committed revision；撤销墓碑不丢；重复 operationId 幂等 | 任一不确定写入可能复活旧关系，不上线 failover |
| G4 fencing | WG 分区、旧 socket 存活、控制器重启、时钟偏差下，旧 epoch 不能继续处理任何请求 | 只靠入口摘除新连接不通过 |
| G5 多产品 | 当前所有 `RELAY_PRODUCTS` 产品在同一实例迁移/回滚；跨产品寻址隔离保持 | 任一产品被路由到状态不一致实例即 no-go |
| G6 STUN 与 relay fallback | STUN 3480 切换期间可用；UDP blocked 时单次回退、文件完整、没有重复副作用 | STUN 端口双绑定或 fallback 结果不完整即 no-go |
| G7 故障恢复 | 行渊停止、WG 中断、standby 停止、云入口故障分别验证；明确哪些故障可自动接管、哪些是入口单点 | 不把云入口故障写成被 HA 自动恢复 |

若只评估服务进程迁出、不以带宽下降为 gate，必须在评审记录明确接受：fallback 在阿里云多一趟云↔行渊转发，速度可能变差。

## 9. 分阶段实施与回滚

### 阶段 0：只读基线与数据面验证

不改生产路由、不停止服务：

1. 在现有阿里云 relay 上做 §8 G0 所列跨网文件传输，采集真实 transport payload 字节与 server stream 字节。
2. 取 7 天云带宽、CPU/RSS、relay stream bytes 基线；按 §3.2 公式估算搬到行渊后云带宽变化。
3. 从阿里云与行渊现场确认监听端口、nginx 配置、WG 地址/路由/MTU、行渊上行与 systemd、状态文件版本/大小/恢复备份。
4. 核对生产 `RELAY_PRODUCTS` 与每个产品客户端是否共用固定 URL；首期测试全实例切换。
5. 若 `p ≤ 50%`，停止带宽目标下的 relay 迁移提案；可保留 P2P 实测改进，不按云带宽优化切主。

### 阶段 1：先冻结授权与复制规格

在改代码前更新 `docs/paired-devices/README.md` 与 P2P 规格：`grantGeneration`/tombstone、多产品实例范围、epoch/lease、commit index、operationId、replay state 同步、未知 commit 处理、旧版本兼容。禁止先写 rsync 或 HAProxy 配置绕过协议边界。

### 阶段 2：实现事务/协调器并影子演练

- relay 状态 owner 串行化 mutation；分离 `s.mu` 与文件/网络 I/O；快照写入包含 file fsync、rename、directory fsync、schema version、revision、digest。
- 阿里云 coordinator 持久保存 epoch/active/revision/commit decision；standby 的 pending snapshot 不可被直接提升。
- 实现 §5 的 prepare/commit/unknown recovery 与 operationId；所有请求检查 epoch，旧连接可被主动 fence。
- 同步撤销 tombstone、授权代次和必要 replay security state；其它临时连接/streams 不复制。
- 先在测试端口验证 STUN-only binary；生产 UDP 3480 按 §6 的维护窗口执行单 socket owner 切换。入口代理、cloud standby、行渊 active 则先在候选空闲 TCP 端口影子启动，不接生产流量。
- 以全产品测试身份覆盖：auth 首登/资料更新、pair-sync、pair approval/reject、invite rotation、revoke、P2P signal、stream open/frame/close；每个状态事务阶段注入崩溃/丢包/重复请求/ACK 丢失。
- 演练旧 WebSocket 留存、行渊失联、阿里云控制器重启、阿里云备用不可用、WG 分区和恢复；确认没有双主、没有撤销复活、没有已确认 revision 丢失。

### 阶段 3：灰度生产切流

前置：G0–G7 全通过、G1 云带宽 gate 通过或用户明确接受 fallback 带宽代价、所有产品适配完成、回滚材料复核。

1. 保留旧 `device-relay` 和原状态备份；新 proxy/standby/home relay 用核实过的独立端口并完成本机和公网 Upgrade 测试。
2. 先选自有测试设备，nginx 上游改至入口代理；保持客户端 URL 不变，观察 24h 的 epoch、revision、P2P payload、云带宽和错误率。
3. 扩到全部设备，至少观察 72h。执行停止行渊 relay 和断 WG 两种 failover；生产 revoke/配对确认状态未丢后再算通过。
4. 通过后行渊作为 active、云作为 standby；保留两次恢复演练前的旧程序/状态快照，不删除旧备份。

### 回滚

- 切流前后入口可以在确认云 standby 为最新 committed revision 后切回云 relay；客户端 URL 不变。
- 若当前 active 在云，不能直接让旧行渊状态接管；先将云端 revision 与授权墓碑复制校验，再签发新 epoch。
- 回滚旧二进制前确认旧 schema 读写兼容；不覆盖唯一状态文件，不丢弃历史快照。
- 阿里云 nginx/公网入口、STUN 和 coordinator 同时故障属于当前保留的单点，不属于自动 failover 覆盖范围。

## 10. 接入点与明确非目标

| 路径 | 实施时责任 |
| --- | --- |
| `services/device-relay/main.go` | 当前 relay 状态与连接 owner；新增 epoch fencing、事务写入、commit revision 与撤销代次校验 |
| `services/device-relay/stun.go` | 复用 binding 逻辑，拆出独立 STUN-only 运行入口；云端长期绑定 UDP 3480 |
| `packages/shared/src/paired-devices/relay.ts`、Go/Dart/TS 合同 | operationId、授权 generation/revoke tombstone 兼容策略；不得让旧客户端误获得新授权 |
| `packages/desktop/src/shared/paired-devices/relayClient.ts`、Android relay client | 保持固定 URL；重连后重声明 pair-sync/capability；P2P 与 relay 回退行为不变 |
| 阿里云入口代理、持久 coordinator、行渊 systemd | 多产品同一 active；应用层 health、epoch 和连接 fence；配置与端口现场核实 |

本期不做：公网客户端直连行渊、移除阿里云公网入口、不做 TURN、不迁移其他服务、不把业务队列/会话状态放进 relay、不拆分产品 relay URL、不把健康检查当成 fencing、不以日志 transport 标签代替文件字节证明。

## 11. 待现场验证和评审决策

- 行渊上行、WireGuard 可靠性、端口与系统服务资源；当前地址 `10.9.0.6` 仅为历史记录。
- 阿里云现有 nginx 对长 WebSocket 的超时、连接排空和 Upgrade 行为；新增入口代理是否允许部署。
- 当前全部 `RELAY_PRODUCTS`、客户端 URL 与线上 relay state 文件备份的真实值/格式；不在方案中记录凭据。
- 实际 7 天 P2P 文件 payload 比例与 §3.2 云流量因子；这是决定是否切行渊 active 的硬门槛。
- coordinator 单点是否被接受；如果不接受，应停在方案评审，重新设计协调 quorum，不直接上双节点自动主备。
- D13/G1 授权代次与客户端兼容策略需先落现行配对规格，未完成前不启动切流施工。
