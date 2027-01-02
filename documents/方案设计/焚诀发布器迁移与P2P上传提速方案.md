# 焚诀发布器迁移与 P2P 上传提速方案

> 状态：原方案通过两轮架构/安全与运行时复审；G0a 隔离 POC 已验证 Mac、Windows native、WSL 到行渊的 64 MiB direct P2P → CONNECT → mTLS sink，三端 SHA-256 对账通过。按现有 paired authorization 收敛后的 P1/P2 规格，两位独立 reviewer 初审均为 BLOCKED；已按源码复核结果修订撤销传播、purpose wire/error 分类、controller 门禁及全平台 deadline/cancel 合同，后续修订统一了回退分类、用途标识、租约崩溃处理和双向 credit。架构/安全及运行时/兼容两项独立复审均通过。P1/P2 代码已在隔离环境实现并通过定向回归（见变更记录 2026-12-31「首批实现」）：普通 v1 字节不变，新用途默认关闭，生产发布入口与 publisher 配置未改。行渊已部署独立 staging。Windows 与 WSL 已完成真实 publisher 的公网 P2P 烟测，WSL 由 Linux 侧 Host 发起。G0b 尚未完成，Mac 缺独立跨网环境，Windows 与 WSL 大文件对照和发布工作流收尾进行中。详见变更记录 2027-01-01。预览发布与生产切换分别按验收门禁执行。核对日期：2027-01-01。源分支基准：`main@aaef73cd`。
>
> 本方案解决发布包从构建机上传到 NAS 的链路。现行发布协议和公网下载入口保持为基线；发布器位置、上传数据承载和 CLI 传输适配是本方案的改造范围。

## 1. 结论

**目标方案是“行渊单主发布器 + 与普通会话隔离的配对 bulk association + WireGuard offset 续传回退”。** G0a 已用现有配对 P2P service、设备 hello、可靠 DataChannel、一次性 CONNECT bridge 与隔离 mTLS sink，证明 Mac、Windows native、WSL 可选出 physical host/srflx pair 并搬运 64 MiB；三端各自 source/sink SHA-256 一致，mTLS client 授权通过。Windows 一轮成功耗时约 244 秒，远慢于 Mac/WSL；此前多轮暴露 POC bridge 的队列/关闭问题和一次未解释的 reset。该结果证明可达性与协议适配方向，不证明真实 publisher 发布吞吐、长期稳定性或生产可迁移性。

当前只成立“具备继续实施和测量的路径”，不成立“完整发布已提速”。生产切换须等最终隔离 publisher 门禁（G0b，或条件适用时 G0b-R）通过：同一构建机、同一文件、同一时段比较现行中枢殿 mTLS、行渊 WireGuard mTLS 与受限 bulk fast path，各至少 5 次；Mac/Windows direct fast path 完整成功率均 ≥80%（至少 4/5），fast-path p50 至少有 4 个成功样本且达到各自现行基线 2 倍；包含失败与回退的总时长 p50 不劣于基线，并报告 p95。所有制品摘要、offset 恢复、证书身份与回退行为通过。未通过则保留当前生产 publisher 与 endpoint。

## 2. 已核实事实与性能基线

| 事实 | 证据 | 对方案的影响 |
| --- | --- | --- |
| 当前 CLI 的线上 endpoint 是 `https://10.9.0.1:8443`，上传身份由 mTLS 客户端证书确定 | `docs/desktop/fenjue-release-workflow.md`；`production/cmd/fenjue-release/main.go` | 不能只改服务器位置；CLI/工作流 endpoint 与证书 SAN 必须一起调整 |
| Mac 到 `10.9.0.6` 和 `10.9.0.1` 的路由都走 `utun4` | 本机 `route -n get` 只读检查 | 走 `10.9.0.6` 的普通 TCP/TLS 连接不会自动走 DataChannel P2P |
| SSH 零流上传基准：Mac→中枢殿 64 MiB / 117.40 秒（约 0.55 MiB/s）；Mac→行渊 64 MiB / 134.85 秒（约 0.47 MiB/s） | 本机执行 `dd | ssh ... wc -c`，远端仅计数、不落盘；每条链路单次 | 这不是 HTTPS 发布器基准，也不是 P2P 基准；只证实普通 WireGuard 到行渊没有提速。门禁须重新用真实 publisher staging 重测 |
| G0a 隔离 POC：Mac、Windows native、WSL 各完成 64 MiB P2P → CONNECT → mTLS sink 上传，host/sink SHA-256 一致、clientAuthorized=true；selected pair 均是物理 LAN host + 对端 srflx，未选 `10.9.0.0/24` | §14；Mac route via `en0`，Windows Ethernet `192.168.50.168/24` via `192.168.50.1`，WSL `eth1`，行渊 `enp2s0` | 证明三端 direct data path 可达；仅一轮最终完整通过，Windows 约 0.26 MiB/s，G0b 仍须重复测真实 publisher 与回退 |
| 中枢殿到 NAS RustFS 路由经行渊；历史 50 MiB 测量约 27 MB/s | `documents/方案设计/焚诀独立并存方案.md` §4.6b | 现行 `upload` 的构建机→中枢殿低速段是主嫌疑；迁移后可以省去中枢殿→NAS 的第二次整包传输，但这一段历史测值远快于构建机上传，单迁服务不预期有 2 倍收益 |
| 行渊可连接 NAS RustFS `192.168.60.174:9000`；中枢殿当前 `10.9.0.1:8443` 可连接，行渊该端口尚无发布器监听 | 本机端口探测与 SSH 只读检查 | staging publisher 必须先部署在行渊隔离端口；当前生产服务仍在中枢殿 |
| 发布器在 Go 层只监听 Unix socket；nginx 校验客户端证书并注入 `X-Publisher-Identity` | `production/cmd/publisher/main.go`、`deploy/upload.conf.in`、`deploy/fenjue-publisher.socket` | P2P bridge 不得伪造身份头或替代 mTLS；TLS 应穿过 P2P tunnel 在行渊 nginx 终止 |

### 当前链路

```text
Mac / ROG-9 Windows / ROG-9 WSL
          │ 4 MiB HTTPS/mTLS upload requests
          ▼
中枢殿 10.9.0.1:8443（nginx mTLS + Go publisher + 本地 Root）
          │ seal 时 S3 PUT，经过 WireGuard
          ▼
行渊 10.9.0.6 ── 家庭 LAN ── NAS RustFS 192.168.60.174:9000
```

## 3. 目标架构与边界

```text
                     控制/管理请求（小流量）
Mac / ROG-9 ───────────────────────────────────────┐
   │                                               │
   │ upload HTTPS/mTLS                             │ stage / seal / promote
   │ TLS 原样穿过 loopback CONNECT proxy            │ 直达 10.9.0.6（WireGuard fallback）
   ▼                                               ▼
构建端 Fen Jue Desktop                           行渊 publisher
   ║ 认证的配对 LAN/P2P 通道                        │ nginx：mTLS + Unix socket
   ║ 仅 LAN 或 direct P2P 承载                      │ Root / audit / CAS 唯一所有者
   ║ relay 承载时禁止 fast path                     │ S3 SigV4（本机 LAN）
   ╚═══════════════════════════════════════════════► NAS RustFS

公网客户端下载：原样由中枢殿 nginx → RustFS，不经过发布器。
```

### 3.1 唯一状态所有者

行渊是生产发布器唯一活动实例，独占候选 `Root`、Windows 签名交接状态、`pending-switch.json`、审计目录、候选冻结、封存和入口切换职责。NAS RustFS 继续作为不可变制品和 `current/current-preview` 入口的唯一对象存储。

中枢殿保留发布器安装件和离线恢复材料，但不得与行渊同时接受写请求。发布器 `s.writer` 和 candidate lock 是进程内 mutex；只有 `pending-switch.json` 有启动时 `Recover()` 重放行为，没有跨实例 fencing。candidate/seal 状态依赖本地 Root 与 RustFS sealed marker，不是跨 publisher 的 CAS journal。行渊失效时只允许先停写入口、核对 Root/pending intent/RustFS 后人工恢复唯一 owner；本期不做自动双活或自动主备切换。

### 3.2 身份与加密

1. `fenjue-release` 仍用原 mac-upload / rog9-upload / signer / operator 客户端证书，清单仍由现有 Ed25519 发布密钥签名。
2. P2P bridge 仅提供受限的 loopback HTTP CONNECT 转发；不接触客户端私钥、RustFS S3 凭据或 operator 权限。
3. HTTPS authority 保持 `10.9.0.6:8443`。Go CLI 通过受管 HTTP CONNECT proxy 建立 TCP，但 URL authority 不变，仍由 Go 校验 publisher CA、客户端证书及服务证书的 **IP SAN `10.9.0.6`**；URL 使用 IP 字面量时不发送 DNS SNI，不能把 SNI 写成验收条件。TLS 在行渊 nginx 终止。WG 与 loopback 两个 server block 共用含 `IP:10.9.0.6` SAN 的服务证书；loopback block 是 `127.0.0.1:8443` 的 default server，两个 listener 均须 `ssl_verify_client on`，并覆盖 `X-Publisher-Identity` 为 `$ssl_client_serial`；publisher Unix socket 不直接对网络开放。
4. Builder proxy 仅接受 CONNECT，精确 authority 白名单为 `10.9.0.6:8443`，目标 peer 由受管 Desktop Host 按已配对设备身份固定选择；要求 run-scoped capability token。拒绝普通 HTTP、absolute URI、其他 peer、任意 host/port 与未认证 loopback client。Target 端固定拨号 `127.0.0.1:8443`，不接收调用方提供的 upstream。
5. `transport=lan|p2p` 展示标签不能单独授权 bulk。建立后以 ≤250ms 周期重读 werift selected candidate pair、候选类型/地址及操作系统实际出口，并订阅 ICE/network change 事件立即重验；每两个连续周期（≤500ms）取不到 pair/route 样本就 fail closed。pair/route 变为 relay、WireGuard/VPN/虚拟隧道或来源接口不一致时停止发 credit 并销毁 association，最大检测窗口 ≤250ms；2 MiB application outstanding cap 加 G0a 实测的 SCTP/OS socket pending bytes 是切换窗口的绝对数据上界，若后两者不能量化则该平台拒绝 fast path。LAN 候选也必须证实是物理局域网可达路径；无法取得或证明实际出口时 CLI 走 WireGuard HTTPS fallback。

### 3.3 传输与续传

新增 `fenjue-release bridge prepare|renew|stop` 受限 helper。Fen Jue Host 在 loopback 暴露只允许当前用户 capability 的固定控制 API；control token 只存在 per-user private descriptor（POSIX `0600`/Windows current-user ACL），不进入 helper argv/env/journal。DWF 用现有 `world.run` 调 helper；Mac 主控要 ROG-9 Windows bridge 时经 `ssh rog9 fenjue-release bridge prepare` 调 Windows Host。Prepare 以 workflow `run.id` 绑定 lease，stdout 只返回非秘密 descriptor 文件路径。run descriptor 位于 per-user runtime 目录且含随机 CONNECT capability、proxy endpoint、目标 peer、publisher authority、runId、absolute expiry、单调 `leaseEpoch` 与 `leaseDeadline`；Host 每次 renew 以原子替换更新 epoch/deadline。workflow 只把 descriptor path 传给 release script/CLI，capability 不进 argv/env/SSH command/log。CLI 以 `-proxy-descriptor <path>` 读取，且仅 upload 使用；CLI 在 upload 生命周期内每 ≤1s 检查 descriptor 存在、runId/expiry/epoch/deadline 匹配；`now >= leaseDeadline`、absolute expiry、stop/revoke 都 terminal cancel。遇到 CONNECT reset，在发 `/status` 或回退前必须由当前 Host 对同一 run 和 lease 确认仍有效并返回连接性失败；失去 Host、无法确认或已撤销均直接取消，即使磁盘上的 leaseDeadline 尚未过期。release runner 必须按 `run.id` 监督 CLI 进程树：收到 TERM/INT 时先发 CLI cancel、关闭子进程并确认本机/远端 PID tree 退出，再 finally best-effort 调 `bridge stop`；若 workflow `world.run` 被 hard-kill 或 SSH 断开导致 finally 未执行，supervisor 的 lease renew 停止，Host 在 15s 内关闭 active CONNECT、清除 bearer capability 并 unlink descriptor；Host process crash 时 socket 由进程退出关闭，descriptor 可能残留，但 CLI 根据 `leaseDeadline` 过期在 ≤1s watcher 周期内 terminal cancel 且不得 WG fallback。远端 supervisor 必须在执行端记录并确认 PID tree；只杀本地 SSH 不算远端完成。任何路径不能在 deadline 内证明进程树结束，就不得报告 run 已停止，后续 run 先按 runId 查残留并封锁旧 lease。外层 timeout 必须大于 CLI 60min deadline 与 cleanup 时间（P2 固定为 ≥70min），Windows runner watchdog 同步调整且核实 PID/tree 退出。安全边界明确为其它 OS user/远端设备，当前 OS user 视为受信（同用户已可访问该用户 publisher client key）。WSL mirrored bridge 下，descriptor 保存在 Windows user 私有目录并通过 `/mnt/c/Users/.../<runId>.json` 传路径；token 仅由 WSL CLI 从 ACL 文件读取，不经 SSH argv/env。NAT/ACL/来源地址任一不合格则 Linux 使用 WG。

Host 是租约与故障状态的唯一所有者。正常续期仅更新 `leaseEpoch` 与 `leaseDeadline`。CLI 在 Host 连接性查询前后检查 run、peer、CONNECT endpoint、authority、capability 与绝对截止时间组成的身份，并验证租约连续有效。Host 返回同一 run 和 capability 的 `connectivity`、身份保持一致且期间发生合法续期时，仍可读取 publisher 持久 offset。描述符身份变化、代次回退、过期或撤销时终止。

Go CLI 必须创建 `controlClient` 和 `uploadClient` 两套独立 Transport；control client 显式 `Proxy=nil`，不能调用 `ProxyFromEnvironment`。每个文件的初次 `/status`、失败后的 `/status` 以及 `stage/freeze/seal/promote/rollback` 全部走直连 control client；只有 `/upload` PUT 使用 descriptor 中的 CONNECT proxy，CONNECT header 通过 Go `GetProxyConnectHeader` 发送 capability。`CloseIdleConnections` 用于清空池中闲置连接，活动请求只通过 context cancel 终止。proxy 固定 authority 为 `10.9.0.6:8443`，target upstream 固定 `127.0.0.1:8443`。

普通 session 继续使用现有 v1 P2P envelope 与签名字节。release-upload 使用独立的 target-scoped 签名 capability request/ack 与 `purpose=release-upload` 的 P2P signal v2；request/ack 必须关联 `requestId`，签名绑定 source/target deviceId、relay role、`relayProductId`（当前 relay scope `zcode`）、`applicationProductId`（由 paired record 与现有产品兼容工具解析）、purpose、随机 nonce、issuedAt 与 expiresAt。P2P v2 transcript 绑定 source/target deviceId、relay role、`relayProductId`、`applicationProductId`、purpose、negotiationId、nonce、sequence、times 与 payload；不加入当前 relay 没有可验证来源的 `relayNamespace` 字段。SDP/ICE 仍由现有 X25519-derived AEAD 保护。普通 v1 字节不变；能力只存在于既有 RelayClient 的当前认证连接内存，不落盘、不另开同身份 relay socket。Relay 对 capability request 的错误必须带原 `requestId`；target 必须签名 ack 或带封闭 `reason` enum 的 reject。仅在首次 capability request 已通过本地 schema/签名校验、其 `requestId` 精确匹配，且 legacy relay 返回 `PROTOCOL` + 固定 `unknown message type` 原因时，将其判为 unsupported；新 relay 的其他 `PROTOCOL`、AUTH_FAILED、NOT_PAIRED 及 target 签名 reject 的授权/身份/格式错误都 terminal。target signed reject 的 `unsupported` reason、旧 target 在 capability deadline 内无 ack、TARGET_OFFLINE、以及 ack 后的 ICE/network/transport timeout 或断连可回退 WireGuard；ack 后 `PROTOCOL`、签名/设备身份/产品/角色不匹配、过期、replay、target 明确授权拒绝均 terminal。任何 fallback 只转到固定 WG mTLS endpoint，不回退 v1 session、不改 peer/authority；SIGINT/SIGTERM/workflow cancel 不 fallback。这里不新增 durable pairing grant；设备级授权仍由现有 paired record、公钥签名与 device-session hello 提供。

P2P state 用两级 map：`activeOwners` key 为 `(peerDeviceId,purpose)`，负责排他（每 peer 至多一个 ordinary session 和一个 bulk association）；`negotiations` key 为 `negotiationId`，负责信令路由和 generation。第二个同 purpose owner fail closed；不同 purpose 可并存；每个 generation 的 close/error/cancel 只有在当前 map value 仍匹配自身时才能释放 owner。Established association 必须保留按 `(peer,purpose,negotiationId)` 的 close/cancel 入口和 lease/idle/total timer；本 generation 的 cancel、REVOKED、ICE/network fail、route admission fail 与本地 paired-record invalidation 均走同一幂等清理路径。Main 本地 remove/revoke 先让 paired store 删除生效，再向 Host 发带 peerId 的 invalidation；Host 立即 reload store、关闭该 peer 的 ordinary/release association、negotiation、CONNECT tunnel 和 descriptor。Host RelayClient 处理远端 `revoked` 时也执行相同清理；目标 Main 的 `disconnectDevice` 同时关闭 release acceptor/upstream。Host 每次分配 association、每个新 generation 及拨 publisher upstream 前都 reload paired store 并复核 key/product/role。stale generation 的迟到事件不得关闭新代或另一 purpose。Bulk deadline 与普通 5s negotiation deadline 分离；实时 device hello + Fen Jue product 校验通过时清 negotiation deadline，但持续 revoke/idle/total handlers 保留。

Bulk association 单次只承载一个 CONNECT，不多路复用。帧 max 16 KiB；每方向初始与最大 outstanding credit=1 MiB，以单调累计 `grantedBytes/receivedBytes/consumedBytes` 记账，不允许回退或超额发放。发送端必须在调用 raw `RTCDataChannel.send()` 前原子扣减发送额度并记入 outstanding；额度不足不调用 send，send 抛错立即关闭该 association。接收端在每个 `onMessage` 入口先验证帧长度、累计 received 不超过对端已授予 credit，超发、重复/回退 credit 或越过 2 MiB aggregate cap 立即关闭 association；不得信任对端遵守 credit，也不得把 `bufferedAmount` 当 ACK。target `net.Socket.write()` callback 完成且 `writableNeedDrain=false` 后才返 credit，credit 用尽即暂停 TCP `read()`；反向同理。应用层双向 outstanding 总上限 2 MiB，单边 socket `highWaterMark` ≤256 KiB；`bufferedAmount` 只作本地发送队列上限观察。P2/G0b 必须量化 raw channel send queue、werift SCTP pending bytes 与 OS socket buffers；任一平台无法证明绝对上限即拒绝 fast path。credit 只代表 receiver upstream TCP local consumption，不代表 publisher durable offset；durability 唯一依据仍是 `/status`。非法 credit、frame 超限、send failure 或 queue cap 触发时关闭当前 association，普通会话继续。

初始 deadline（G0a 验证后方可调整）：P2P negotiation 5s；loopback CONNECT 10s；TLS handshake 15s；bulk 无 forward/reverse credit progress 60s；单个 4 MiB HTTP PUT context 5min、PUT response header 60s；`stage/promote/rollback` server operation 120s、CLI request timeout 150s；`seal` client/server operation 35min；单平台 publishing-command absolute deadline 60min，从 `fenjue-release-nix.sh`/`release-win.ps1` 开始到 stage→upload→signing handoff→seal 完成，覆盖全部重试、不含前置 app build；脚本在入口生成唯一 deadlineAt，并传给 stage/upload/signing-handoff/seal 的每次 CLI invocation；每个局部 deadline 取步骤上限与剩余总预算的较小值，任何步骤不得重置 60min 总预算；DWF `world.run`/Windows runner 外层 timeout ≥70min（60min publish deadline + 至少 10min terminate/reconcile/bridge cleanup margin），run descriptor absolute expiry ≥70min（renewable Host lease TTL 15s）。当前 DWF 上传调用外层 30min 必须在 P2 改为 ≥70min；每个平台所有 stage/upload/signing-handoff/seal CLI invocation 共用单一 `deadlineAt`；各平台 DWF 入口调用一个 platform supervisor，外层 `world.run` timeout ≥70min。TERM/INT 由 supervisor 协作取消并确认执行端 PID tree；若 workflow hard-kill 或 SSH 断开，15s Host lease expiry 关闭 CONNECT，CLI watcher 立即 terminal cancel。`bridge stop` 作为 finally 的尽力清理，安全性不依赖 finally。descriptor expiry 不得触发 WG fallback。nginx 默认 `proxy_connect_timeout=5s`、`client_body_timeout=90s`、`proxy_read_timeout/proxy_send_timeout=180s`；`/seal` location 单独 ≥40min。Go server 当前 `ReadTimeout=60s` 必须替换：`ReadHeaderTimeout=10s`、whole-request `ReadTimeout=5min`、`WriteTimeout=40min` 上限；进入 `/upload` body read 前用 `http.ResponseController.SetReadDeadline(now+90s)` 施加绝对 body deadline，读完或失败后清除。publisher 为 `/upload` 用 90s body deadline，为 seal 用 35min `r.Context()` 派生 context，为 stage/promote/rollback/Recover 用 2min context；所有 S3 `Get/Put/Delete/Exists(HEAD)` 请求必须收到该 context，`s3Store` 设置 30s `ResponseHeaderTimeout`，不能用无 deadline 的 `context.Background()`。body timeout 稳定返回 408、MaxBytesReader 超限返回 413、malformed 返回 400、客户端提前断开分类为 disconnect 且不推进 offset；各类网络/业务响应 deadline 不得互相覆盖。仅 `/upload` PUT 的网络 deadline、EOF/reset、nginx 408/499/502/504、publisher transient body timeout 才触发关闭旧 upload connection + direct `/status` 查询 durable offset 并续传；`/status` 不是 `/seal`、`/promote` 或 `/rollback` 的恢复依据。Seal 响应丢失/超时必须保留 candidate 与 `pending-seal.json`，关闭 listener 后走 `reconcile --kind seal --action resume|abort` 核验 marker/object；promote/rollback 响应丢失/超时必须保留 `pending-switch.json`，关闭 listener 后走 `reconcile --kind switch --action resume` 与 current/object 对账，禁止按 upload offset 重放。401/403、manifest/平台授权拒绝、摘要/长度错误、sealed candidate、CONNECT capability 无效/撤销与 descriptor revoke/expiry 不 fallback。SIGINT/SIGTERM 立即 cancel、清理并非零退出，不发 `/status`/fallback；用户下次重跑从 `/status` 恢复。publisher body 读取移出 `s.writer` lock；读完后在 writer/per-candidate lock 内重新校验 active/frozen/sealed/fileIndex/offset/size，再 `appendPart`，避免 body-read 窗口内并发 seal/freeze 的 TOCTOU。promote/rollback 超时或取消后保留 `pending-switch.json`；`Recover()` 2min 内无法确认对象状态时不清 intent、不开放写服务，进入人工对账。

### 3.4 发布工作流职责

- Mac：macOS、Android candidate、Source Server 上传和所有 operator promote；operator 证书留在 Mac。
- ROG-9 Windows：Windows 上传使用本机 Desktop P2P bridge 和 ROG-9 upload 身份。
- ROG-9 WSL：只在 mirrored networking 下验证并使用 Windows loopback bridge，remote process descriptor 经本次受控 workflow 传入。NAT 模式不可访问该 bridge 时，Linux 保留 WireGuard mTLS endpoint；本方案不在 WSL 虚拟接口上额外开放代理端口。WSL 结果独立统计，不以 Windows native 样本代替。
- 若构建端没有正在运行的 Fen Jue Desktop、relay/目标离线、release-upload purpose 明确 unsupported、ICE/网络建链失败或传输中断，上传 CLI 可回落到固定 `https://10.9.0.6:8443` WireGuard mTLS 路径；这包括 target signed reject reason `unsupported`、legacy relay 首次 capability probe 的精确 unknown-message 结果、旧 target capability deadline 内无 ack，以及 ack 后的网络/ICE/transport timeout。`AUTH_FAILED`、`NOT_PAIRED`、`PROTOCOL`（除上述精确 legacy probe）、签名或 paired identity/product/role/controller mismatch、target signed reject 的其他 reason、capability revoke/expiry 均 terminal，不做 WG fallback；不回退 v1 session、不改变 peer/authority。SIGINT/SIGTERM 与 workflow cancel 按 §3.3 取消退出，不触发 fallback。
- 保留现有单通道发布队列。每次只允许一个平台处于 `stage/upload/seal`；不通过多并发上传掩盖单流瓶颈。

## 4. 施工阶段

### G0a：隔离可达性与传输 POC（未通过不冻结正式协议）

1. 先只读盘点行渊与构建端的地址/路由、真实 nginx/cert SAN、publisher 服务账户、`Root`/`Store` 配置形态、systemd socket、WSL networking mode，以及配对 relay 的实际 URL、WSS TLS chain/hostname validation 与可达性；当前默认 `ws://` 不能作为 relay capability ack 的认证通道。若无现成 WSS endpoint，只能先在隔离 staging 建立有测试证书的 WSS probe 路径做 G0a；无法提供 WSS endpoint 时 fast path 不可用、保留 WG；一旦连接 WSS，证书链或 hostname 校验失败即认证错误，终止本次发布尝试且不得走 v1 probe/WG fallback。不得打印 S3 凭据、私钥或完整 config secret。
2. 在独立 staging 环境准备临时 mTLS listener 和随机数据接收端；测试 CA、客户端证书、Root、S3 bucket/prefix 均与生产隔离。旧 publisher 继续保持线上唯一写者。
3. 使用现有 `createPairedDeviceP2pService`、`deviceSessionCrypto`、relay wire/signing schema 与 production werift 版本跑 throwaway POC；隔离 relay 直接运行现有 `services/device-relay`，仅使用临时 state 和测试 WSS 证书。POC harness 通过现有签名函数发 relay auth、capability、pair-sync 与 P2P signal，不新增协议字段；不直接复用 `createRelayClient`。完整实时 device hello 认证后，通过一次性受限 loopback CONNECT bridge 到 staging mTLS sink。三端 64 MiB source/sink SHA-256 对账通过，sink 验证 mTLS client 授权。此阶段不验证尚未实现的同 peer 双 association 并发；普通会话与 bulk association 的 owner 隔离列为 P2 必须实现并回归的合同。使用可靠有序 DataChannel 默认行为，**不使用 order.cjs C 重排**。
4. Mac、Windows native、WSL native 均记录 selected pair、OS 出口、字节对账与总耗时；三端最终成功样本均绑定物理 LAN host candidate 与对端 srflx candidate，OS 来源分别为 Mac `en0`、Windows/WSL `192.168.50.168/24`、行渊 `enp2s0`，不含 `10.9.0.0/24`。Mac 与 WSL 64 MiB 约 21.5/21.9 秒；Windows 约 244.1 秒，且此前出现未完成/响应关闭样本，见 §14。WSS 信令经 WireGuard，不计入数据吞吐。WSL→Windows mirrored loopback bridge 不属于本轮 G0a，列 P2 回归；selected-pair 持续监控、route/pair 切换检测时限（≤250ms）、缺样本关闭（≤500ms）及切换期间 application/SCTP/socket bytes 上界列 P2 实现后回归。
5. 一次性 CONNECT bridge 只接受 `CONNECT 10.9.0.6:8443` 和本轮 run capability，目标端固定拨 staging loopback。有效 capability + 正确 authority 进入 mTLS sink；错误 bearer 与错误 authority 均由 POC 实测返回 HTTP 403。staging CA 链/IP SAN 与测试客户端证书通过 TLS 校验，sink 确认 `clientAuthorized=true`。release-upload purpose capability negotiation、旧 relay/混合版本降级、认证错误 fail-closed、workflow cancel、SSH 断开与进程树清理列入 P1/P2/G0b 回归；产品实现使用现有 RelayClient/runner，不在 G0a 重写第二套协议。

### P1：wire、ownership 与 failure contract 冻结（G0a 通过后）

1. 保持普通 P2P v1 signal envelope、capability 与 transcript 字节级不变。新增 target-scoped `release-upload-capability` request/ack/reject 消息；所有响应与 relay error 都带原 `requestId`，signed payload 固定绑定 source/target deviceId、relay role、`relayProductId`（当前 `zcode`）、`applicationProductId`（由 paired record 与现有产品兼容工具解析）、purpose、256-bit nonce、issuedAt/expiresAt。Relay 仅在 source 当前 paired、target Main online 且 relay product scope 一致时转发；target 以本地当前 paired record、公钥、product 与 `clientRole !== controller` 验证后签名 ack/reject。Relay 错误均关联 requestId。旧 relay兼容只针对首次、已通过本地 schema/签名校验的 capability request：同 requestId 的 `PROTOCOL` 且原因精确为 legacy `unknown message type` 才映射 unsupported→WireGuard；新 relay 的其他 `PROTOCOL`（含 malformed/invalid target/direction/expired/replay）与 AUTH_FAILED/NOT_PAIRED 均 terminal。Target reject 的封闭 reason enum 至少区分 `unsupported` 与 `not-paired|controller|key-mismatch|product-mismatch|role-mismatch|expired|replay|policy-denied`；只有 `unsupported` 可 fallback。旧 target 在 capability deadline 内无 ack可判 unsupported；ack 后 ICE/network/transport timeout、断连与 TARGET_OFFLINE 可回退固定 WG mTLS，PROTOCOL、签名/身份/授权 reject 仍 terminal。任何 fallback 不回退 v1 session，不切换 peer 或 authority；workflow cancel 不 fallback。Release P2P signal transcript v2 必填 `transcriptVersion=2,purpose=release-upload`，字段顺序固定为 `sourceDeviceId,targetDeviceId,role,relayProductId,applicationProductId,purpose,negotiationId,nonce,kind,sequence,issuedAt,expiresAt,payload`；不含无可信取值来源的 `relayNamespace`。普通 session 仍只发 v1。复用既有 RelayClient connection 与设备签名/AEAD，不新增 WSS-only transport、second relay socket 或 pair approval UI。
2. Owner 分离成两张表：`activeOwners[(peerDeviceId,purpose)] = negotiationId` 负责排他（同 peer 至多一个 ordinary + 一个 bulk）；`negotiations[negotiationId] = state` 负责 signal route/generation。第二个同 purpose owner fail closed；状态退出只可删除仍指向自身 negotiationId 的 owner。Established state 仍处理当前 generation cancel/error/revoke；stale generation 事件不能关闭新代。
3. 设备级配对授权继续以现有 paired record 的 `deviceId + publicKey + productId + clientRole` 为唯一持久事实；release-upload 是该用户已批准桌面 peer 的受限数据用途，不新增 pairingGrantId、sequence、持久 high-water、grant transaction 或新 UI。source 与 target 任一端当前 paired record 的 `clientRole === controller` 都必须在 capability 注册/响应、signal state 分配、device hello 后及拨 upstream 前 fail closed；只接受非 controller 桌面 peer。Host 仅在当前 run descriptor lease 有效时创建 release association；target Main 在分配 P2P state 前以及 hello 完成、拨 staging publisher upstream 前都 reload 并核对当前 paired record/key/product/role。publisher 写权限仍只由 CLI 端到端 mTLS client certificate 决定，paired target 不接触证书私钥或 operator authority。Remove/revoke 不能只依赖现有 Main `disconnectDevice`：本地移除先删除 paired record，再向 Host 发 invalidation 并等待 Host 关闭该 peer 的 ordinary/release association、negotiation、CONNECT 与 descriptor；Host RelayClient 的远端 `revoked` 回调也执行同一清理；target Main `disconnectDevice` 覆盖 release acceptor/upstream。Host 后续操作都 reload paired store，故 Host 未运行时也不能用进程缓存的旧 record 创建 association。connection negotiation generation 独立于 paired record；迟到 generation N close 只能释放仍属于 N 的 owner，不能关闭同 peer 的新代或另一 purpose。
4. `markAuthenticated` 只清 5s negotiation deadline；bulk idle 60s 与 platform total 60min 持续生效。bulk 同时最多一个 CONNECT；frame ≤16KiB、每方向 initial/max credit=1MiB、aggregate application outstanding ≤2MiB、socket highWaterMark ≤256KiB。Credit 是单调 cumulative consumedBytes，upstream write callback+drain 后返回；非法/重复/超额 credit 关闭当前 bulk。
5. TLS default-server/IP SAN、现有 RelayClient capability ack、run descriptor、selected-pair/route 持续核验、pair purpose/connection generation、Go network/error deadlines、publisher candidate revalidation、pending-switch/pending-seal Recover guard、seal marker integrity/uncertain PUT reconciliation、Store context deadlines、staging→production Store/IAM 切换与回退 runbook 均以可测试合同写进对应 spec。P1 任一契约未冻结，不进入 P2。

### P2：实现受限 bulk association、bridge helper、CLI 与 publisher adapter

1. 新增受管 release-upload module + 薄 Host/Main adapters；对 `paired-device-p2p` 做向后兼容的 purpose dispatcher/owner 扩展，使普通 v1 与 release v2 共用现有 RelayClient、ICE、设备签名/AEAD 与生命周期入口；release 使用独立 PeerConnection/SCTP association，每 peer 一条 release owner/CONNECT，不对普通 association 加第二条 DataChannel。Credit/backpressure 直接管理 release 的 raw `RTCDataChannel`，不复用 `DataChannelByteStream`；普通 stream 实现与队列保持不变。Purpose v2 在 negotiation、错误路由与建立后 cancel 中一致绑定；Owner key 为 `(peerDeviceId,purpose)`，同 peer ordinary 与 release-upload 各至多一条。复用现有 paired record、公钥签名与设备 hello，不新增 durable grant。Main 本地 remove/revoke 与 relay `revoked` 都须传播到 Host；Host invalidation 会 reload store、关闭两种 P2P owner、在途 CONNECT、negotiation 与 run descriptor。Host 新 generation 和 target upstream dial 前再做 paired record/key/product/role 检查；target acceptor 在分配 association 前拒绝 controller。P2 回归证明同 peer ordinary session 与 release association 并存，关闭任一 purpose 不影响另一条；source/target remove、relay 离线时本地移除、远端 revoke、撤销与新 generation 竞态均关闭旧 owner，迟到 close 不伤新 owner。
2. Host control API 仅 loopback bind、当前 OS user capability；`fenjue-release bridge prepare|renew|stop` helper 返回/续期/撤销 run descriptor。DWF 对每个平台只启动一个受管 supervisor，内层 60min absolute `deadlineAt` 贯穿 stage/upload/signing-handoff/seal/retries，外层 `world.run` ≥70min；Android/Source Server 三次独立 30min 调用改为同一 supervisor 下共享预算。supervisor 每 5s renew 15s Host lease；远端 supervisor 必须留在 SSH 控制会话进程组内，SIGHUP/控制通道断开时停止 renew 并终止、确认远端 PID tree，不得 detach；CLI 仅检查 descriptor/lease，每 ≤1s 轮询，expiry/revoke 在 ≤1s 内 cancel 并禁止 fallback。TERM/INT 时 supervisor 取消 CLI 并核实执行端 PID tree，finally best-effort `bridge stop`；hard-kill/SSH disconnect 时不依赖 finally，lease expiry 负责关闭 CONNECT，远端 supervisor/CLI 必须在 ≤1s 内读取失效并退出。WSL descriptor 位于 Windows Host ACL 文件；WSL CLI 按指定路径校验 runId/absolute expiry/leaseEpoch/leaseDeadline/capability；Windows Host 负责 ACL，WSL 不把 POSIX `0600` 当 Windows ACL 替代。Mac→ROG-9-Windows→WSL mirrored 路径单独接通与验源地址。
3. admission 在 establish 后和存续期以 ≤250ms 周期重读 werift selected nominated pair，并立即响应可用的 ICE/network change 事件；两端签名/AEAD 交换 candidate type/address/local interface/source route attestation。连续两个周期（≤500ms）无 pair/route 样本、candidate pair 切到 relay/VPN/WG/tun/tap/虚拟接口或来源路由不一致时，停止发 credit 并销毁 bulk association，旧代迟到事件隔离。单次周期内切换后的 application outstanding 不超过 2MiB；再加 SCTP/OS socket pending 的实测硬上限，合计上界必须经 G0a 测出，否则该端拒绝 fast path。`GetBestRoute2`/`route -ifscope`/`ip route get from ... oif ...` 等 source/interface-scoped route 以 G0a 实测定型。上传专用 PeerConnection 在创建前先核对指定物理网卡的唯一可用 IPv4，再用 werift 将 ICE UDP socket 绑定该地址。验收同时核实选中候选和操作系统出口，确保本机地址、虚拟网卡或错误出口无法承载上传。普通配对沿用现有 ICE 配置。
4. Go CLI 用两套 client/Transport：control `Proxy=nil`，upload only PUT 使用受管 CONNECT；P2P negotiation 5s、CONNECT 10s、TLS 15s、no-credit 60s、单 4MiB PUT context 5min、PUT response header 60s、`stage/promote/rollback` request timeout 150s、`seal` request 35min、single platform publishing-command total 60min；wrapper script 生成并传递同一 `deadlineAt` 覆盖 stage/upload/signing-handoff/seal/retries，每步 context 上限取步骤 deadline 与剩余总预算较小值。对应 DWF `world.run` 与 Windows remote runner timeout 至少 70min；TERM/INT 协作取消并确认执行端 CLI PID tree，再 finally best-effort `bridge stop`/撤销 descriptor。hard-kill 或 SSH disconnect 不依赖 finally：supervisor 停止 renew 后 Host 15s lease expiry 关闭 tunnel，CLI descriptor watcher 在 ≤1s 内 terminal cancel。SIGINT/SIGTERM 立即 cancel/exit，不 status fallback；网络 deadline/EOF/reset/408/499/502/504 才关旧 tunnel 并直连 `/status`；CONNECT capability invalid/revoke/expiry 是 terminal auth/cancel，不 fallback。
5. publisher 所有 mutate 的锁顺序固定为全局 `s.writer` → per-candidate lock；`/upload` body 在两把锁外限长读取（≤4MiB），之后按此顺序重新校验 candidate/frozen/sealed/index/offset/size、append+sync，再释放。Freeze/seal 在两把锁内校验 active candidate 并完成 active-dir→`.frozen` rename，发布 frozen state 后释放 per-candidate lock；其后 S3 I/O 只保留全局 mutation serialization。`/status` 不拿 `s.writer`，只拿同一 per-candidate lock；在锁内解析当前数据目录：active `<id>` 优先，其次 `.frozen`，已 sealed 且本地数据清理时校验 matching marker 并回 signed manifest 的文件 size，不能返回 0。这样 status 在 S3 seal/promote/rollback 慢操作期间可读，且 freeze rename/append 窗口无半写 offset。替换现 `ReadTimeout=60s` 为 `ReadHeaderTimeout=10s`、whole-request `ReadTimeout=5min`，`/upload` body read 用 `ResponseController.SetReadDeadline(now+90s)` 并在读结束清除；408 body timeout、413 too large、400 malformed、client disconnect 分开分类，nginx timeout 与 Go deadline 一致且不让旧 60s cap 先触发。`-fail-if-pending` 必须在 `Recover()` 前检查 `pending-switch.json` 和未对账的 `pending-seal.json`；发现任一 intent 时不开放 listener。`-require-store` 保证 migration/prod service Store 非空。新增本机受限 `fenjue-publisher reconcile --kind switch|seal [--action resume|abort]` 管理命令（abort 仅用于 seal 且 marker 确认不存在），在 listener 关闭时按 Root/Store intent 有界对账；运行中操作超时则把 service 标为 recovery-required，只开放 `/status`，拒绝后续 mutate，直到人工 reconcile 成功后重启。添加 body-read/seal 并发与 status 可用性 regression：并发 GET `/status` 与 append/freeze rename，校验锁顺序、active→frozen 路径切换、sealed marker 命中后的 expected size，以及 S3 慢操作期间 status 仍不等待全局 writer。
6. Seal 增加 Root 内原子 `pending-seal.json`：先持久化 manifestId、canonical filesDigest（按 UTF-8 path 排序，固定字段序列化）、product/version/platform/channel 与每个对象 key/size/SHA-256，再写制品对象，最后写 marker。任一 S3 PUT error/timeout/cancel 后不在 HTTP request path 做对象 Delete（即使前序 PUT 返回成功），只保留 journal 并标记 recovery-required；S3 PUT 返回不确定时不盲删、不继续 promote；`objectStore` 新增 bounded `Head`（返回 Content-Length）与 streaming `VerifyObject/GetTo` API；对 deterministic key 逐项 HEAD+流式 GET/hash 对账，artifact body 用固定小 buffer，不用 `GetBytes/io.ReadAll` 装入整件；只有对象不存在才重试 PUT，存在则核对长度/SHA-256；全部匹配后才写 `.sealed.json`。marker PUT 响应不确定时 GET marker 核对 manifestId、filesDigest、产品/版本/平台/channel；再按签名 manifest 核对全部对象清单；匹配视为 seal 成功，不匹配/无法读取则保留 pending intent 并 fail closed。`reconcile --kind seal --action resume` 只接受相同 manifestId；`--action abort` 仅在 bounded `Exists(HEAD)` 确认 marker 不存在时删除 journal 列出的 deterministic keys，每个 Delete context ≤30s、全程 ≤2min，所有删除完成并再次确认 marker/对象状态后才清 journal。任一状态未知或 Delete 超时都保留 journal 重试，不使用 `context.WithoutCancel`，也不在 HTTP request path cleanup。`pending-seal.json` 保存完成签名校验的 manifest 原文、可重验的完整签名和 canonical inventory；`pending-switch.json` 持久化 `manifestId/filesDigest` 和可重验的签名 manifest（或完整性校验的 Root 内不可变引用）。`promote` 与 `Recover()` 在写 current 前必须重验 manifest 签名、marker 身份及全部对象/sidecar 大小与 digest（制品使用 streaming verifier，不用 `GetBytes`），且与 intent 的 manifestId/filesDigest 一致；marker 缺失或不匹配时不切 current、不清 pending switch。Seal 完成后的本地清理按可崩溃恢复的状态转换执行：先确认 matching marker 与全部远端对象，再在同一 per-candidate lock 下将 `.frozen` 原子 rename 为同级 `.sealed-cleanup-<candidateId>` tombstone 并 sync 父目录；此 rename 成功后，`/status` 必须优先读取并验证 matching marker，返回 manifest 预期大小，禁止把 frozen/tombstone 残留文件当作续传 offset。随后清除 `pending-seal.json` 并 sync Root，再递归删除 tombstone；若在 journal 清除前崩溃，启动仍因 pending intent 保持 listener 关闭，由 `reconcile --kind seal --action resume` 重验 marker/object 并继续清理；若 journal 清除后、tombstone 递归删除中崩溃，重启后的 `/status` 仍只按 matching marker 返回 sealed expected size，后台不得将 tombstone 当 candidate，后续受限 reconcile/维护清理可幂等移除残留 tombstone。Marker/object 状态未知或不匹配时不 rename、不清 journal，保持 recovery-required。新增崩溃注入验收覆盖 rename 前、rename 后 journal 清除前，以及 journal 清除后递归删除中；并验证每种重启状态的 listener 门禁与 `/status` offset。将 `candidatestore.go`、`switchstore.go` 与不确定 PUT 回归纳入 P2。
7. 所有 Store 请求必须接收有界 context，禁止 `context.Background()` 直接用于 HTTP 请求。初始总 deadline：seal 35min；stage/promote/rollback 与单次 Recover 2min；S3 response-header 30s。CLI disconnect/cancel 传入请求 context 并取消 S3 I/O；超时/取消时保留 pending intent、标记 service recovery-required 并拒绝新的 mutate，`/status` 仍可读。停止 listener 后，由本机 `fenjue-publisher reconcile` 以有界 context 重读 current object、marker 与摘要：已提交且匹配则幂等完成审计/清 intent，未提交则安全重试，状态不明或内容冲突则保持 listener 关闭并人工对账；带 pending intent 的 service startup 不自动 replay。Go `http.Server.WriteTimeout` 与 nginx `/seal` 独立 response timeout 必须高于 35min seal deadline；其余 publisher 操作 server context ≤120s、CLI request timeout ≤150s。G0b 注入 seal/`reconcile --abort` Delete hang、promote/rollback S3 hang、current PUT commit 后响应丢失和 client disconnect，验证每个 S3 call/context 有界、无 `WithoutCancel` 无限 cleanup、数百 MiB 对象流式 digest 核验 RSS 有固定上限、锁最终释放、pending 可恢复、`/status` 可用且不双写。
8. 新增 `docs/desktop/fenjue-publisher-recovery.md`，提供 no-production-write / candidate-only / promoted 三种判定及恢复流程，覆盖 Root/pending-switch/pending-seal/audit、`fenjue-publisher reconcile`、RustFS marker/version/current 清单、IAM key rotate、nginx/socket、cert/endpoint、`promote -expected` 与回退门禁；所有命令从现有 runbook/CLI 实际核实。
9. P2 code/contract regression 通过后再部署独立 staging publisher；staging 与 production 使用不同 Root、IAM user、bucket prefix、CA profile，不共享 sealed marker.

### G0b：真实 staging publisher 基线门禁（P2 完成后，默认不做 reorder）

1. 行渊 staging 使用独立 Root、测试 CA/客户端证书、独立 S3 IAM 与 bucket prefix；publisher listener 双入口均配置 mTLS 与身份头覆盖。不使用正式 operator、正式 client identity 或 production bucket prefix。
2. 同构建机、同 256 MiB 与代表性留档制品，现行中枢殿 mTLS、行渊 WG mTLS、LAN/P2P CONNECT 各至少 5 轮；测试开始前固定轮次和统计口径，不得删失败样本。Mac 与 Windows 是生产切换硬门禁：每端至少 4/5 轮实际经已证明 direct fast path 完成（P2P 建链/路由拒绝/回退合计 ≤20%），fast-path p50 至少基于 4 个成功样本。WSL/Linux 独立判定：只有自身达到同一 4/5 成功率与 2×性能门槛才启用 Linux fast path；未达时保留 WG，不阻塞 Mac/Windows 的 P3。记录全部轮次及 direct-only 与含 fallback 的 p50/p95、候选 pair/OS 路由、协商/首字节/最后确认/上传/seal/整轮耗时及各类 deadline 触发阶段。
3. 覆盖 4 MiB chunk、最后不足 4 MiB、publisher upload commit 后响应丢失、RustFS artifact/`.sealed.json` PUT 已提交但响应丢失、慢接收器、P2P半开、selected-pair 换代/route 变化、连续缺样本 fail-closed、旧 relay/旧 target capability fallback、release-purpose signal 签名与路由、同 peer ordinary/release association 并存、任一 purpose close 不影响另一条、Remove/revoke race 与 stale generation close、换网、SIGINT/SIGTERM、DWF timeout/cancel、SSH 断开、Windows runner watchdog、进程树无残留、bridge stop/descriptor expiry、WSL mirrored bridge；错误 relay auth、设备身份或签名必须终止且不走兼容 fallback。另测 TLS IP SAN、伪造 publisher identity header、direct offset fallback。所有最终制品大小、manifest SHA-256 和工作流 SHA-512 对齐。
4. **通过条件**：Mac 和 Windows 是 P3 的生产切换硬门禁：各自 direct fast-path 至少 4/5 轮完整成功，且成功样本数 ≥4；fast-path 成功轮 p50 至少达到各自现行 mTLS 基线 2 倍；全部轮次（含失败及 WG fallback）p50 不劣于基线，p95 一并报告。WSL/Linux 独立判定，只有自身满足相同成功率与 2×性能门槛才启用 Linux fast path；未达门槛则保留 WG、不阻塞 Mac/Windows P3。无 relay/WG traffic 被计入 direct；发布队列、Source Server no-promote 和 single writer 语义不变。Mac 或 Windows 任一不达硬门槛就不通过，不以少数高速成功样本抵消。默认 G0b 未达时停止 P3；只有确认证据指向 SCTP reorder 且下述 P2b 全部可证，才进入扩展复测。

### 条件扩展 P2b：bulk-only SCTP receive adapter

Windows 隔离 publisher 已复现真实慢流。首轮 256 MiB 走直连、64 个分片全部确认并封存，上传 0.282 MiB/s。接收端有 28.1% 的唯一 DATA 迟到，发送端出现 6,514 次重传、5,104 次减窗。`order.cjs` 的重排实验保留作因果证据。正式启用仍以默认 G0b 和 G0b-R 的完整证据为门禁，隔离环境可先实施并验证修复候选。

候选修复仅在目标 Main 对当前 bulk association 完成设备认证和直连验证后，通过本机 `FENJUE_RELEASE_UPLOAD_SCTP_GAP_ACK=1` 显式启用。`release-upload` 负责准入和生命周期，`werift@0.29.4` 的版本锁定补丁提供实例级 SACK 策略接入点。SCTP 仍按原生流程校验、解析、接收和交付每个 chunk。策略只对纯 DATA 包产生的暂时缺口合并反馈。从首次缺口起最多等待 5 ms，后续包不续期。补齐、到期、出现重复或控制 chunk、缺口序号距离或累计处理 DATA 数超过 128 时，进入原生反馈。跨 TSN 回绕以模 2³² 序号计算。该策略不额外缓存 DATA、分配队列或修改发送端拥塞控制。

SCTP association 持有单个缺口计时器及 SACK 状态。在发送前认领反馈快照，发送期间的新反馈继续由当前 association 持有。关闭、取消、撤销和换代清理计时，旧回调不访问新连接。应用信用额度、普通配对会话、鉴权、路由验证和 publisher 持久 offset 恢复沿用原有实现。验证须覆盖回绕、duplicate、bundled/non-first DATA、混合控制 chunk、真实丢包反馈、异步发送重叠、teardown、内存上限和普通会话隔离；任一语义未证实则保持默认关闭。

### G0b-R：conditional adapter 回归门禁

实现 P2b 后用完全相同构建机、文件、时间窗口、轮数与路由断言重跑 G0b 全集，并额外验证 adapter 的 SCTP edge cases；以 G0b-R 结果重新判定所有通过条件。只有 G0b 或 G0b-R 明确通过，才进入 P3。

### P3：生产 publisher 单主迁移（仅最终 G0b 门禁通过后）

1. 对照中枢殿真实配置和 `config.example.json` 逐字段核实 Root、Store、Products、全部平台/source-server scope、运行用户/组与 nginx；不运行可能过期且缺字段的 `finish-deploy.sh`。
2. 先暂停 release workflow 与 publisher 新写请求，确认没有在途 upload/seal/promote。检查 `pending-switch.json` 与 `pending-seal.json`：若存在未完成 intent，先在原 owner 停 listener 后按 recovery runbook/`fenjue-publisher reconcile` 完成或对账并复核；**不能把任何 pending intent 带到新实例后自动 replay 生产写入**。
3. 备份 Root/`pending-switch.json`/`pending-seal.json`/审计/候选/签名交接状态并核对摘要；确认无在途请求后停止、disable 旧 systemd socket/service，移除旧 upload nginx 写入口并核验端口关闭。行渊 production endpoint 此时保持关闭。
4. 在旧入口关闭且无在途写入后，撤销中枢殿旧 publisher S3 IAM 写权限，并用安全的授权拒绝验证确认旧身份不能再对受控测试对象执行写入；不得打印或复制凭据。IAM 撤销或拒绝验证任何一项失败都停止迁移，不启动行渊生产实例。
5. 旧凭据 fencing 通过后，行渊先以单独 staging service/config、独立 Root/prefix 和 staging IAM 启动，`-fail-if-pending` 确认无 `pending-switch.json`/`pending-seal.json` 并且不会自动 replay；完成真实大小 stage/upload/seal 后，停止并 disable staging socket/service，关闭 staging listener，撤销 staging IAM 写权限并确认拒绝。随后装载经审计的 production Root snapshot 与 production Store prefix/独立最小权限 production IAM，非秘密配置复核 `-require-store`、bucket/prefix、service user 与 `-fail-if-pending`，确认不含 staging 配置且无 pending intent，service startup 不自动 replay。只有 staging 已停止/fenced、production 配置逐项复核后才启动行渊 production service 并开放 endpoint。中枢殿公网下载 nginx/RustFS 读路径保持原状；任何双实例 fencing、Store 切换或 key rotation 无法验证就停止切换。

### P4：生产灰度与回退

仅最终 G0b 门禁（G0b 或条件适用时 G0b-R）通过、Root 单主与旧 key fencing 核验后，由 Mac operator 对一个 preview 平台手动 promote。每个构建端单独启用 fast path，其他端仍走行渊 WG HTTPS。切换前后完整保留 builder endpoint、server cert SAN、工作流/script SHA 与 publisher offset/对象证据。发生候选写入后，不可只切回旧 Root；先停两侧写入口并对账 Root、pending intent 与 RustFS current/版本对象，再按恢复手册人工恢复唯一写者。

## 5. 安全、故障与回退矩阵

| 故障/结果 | 动作 | 状态边界 |
| --- | --- | --- |
| target offline、legacy capability probe 精确 unknown-message、target signed reject `unsupported`、selected route 非直连/不可证明、ack 前后 ICE/网络/transport timeout | fast path fail closed；走固定 `10.9.0.6:8443` WireGuard mTLS | 不写中枢殿 publisher，不把 fallback 算入 P2P 吞吐；不回退 v1 session 或更换 peer/authority |
| Relay/device auth 或签名错误、CONNECT run capability 无效/过期/撤销 | 终止本次发布并清理 bridge；不做兼容探测或 WG fallback | 认证错误不可降级，交由用户修复信任/授权后重试 |
| `/upload` PUT 的 CONNECT/TLS/body/response deadline、EOF/reset、P2P 半开 | 关闭 upload transport；direct control client 查询 publisher `/status`，按服务端 offset 续传 | 仅上传 offset 以 `/status` 为准；seal/promote/rollback 不走该恢复路径 |
| SIGINT/SIGTERM、workflow timeout/cancel、descriptor revoke/expiry | supervisor 协作取消并确认执行端 PID tree，finally best-effort `bridge stop`；hard-kill/SSH disconnect 停止 renew 后 Host 15s lease expiry 关闭 CONNECT，CLI ≤1s 内 terminal cancel；不发 `/status` 或 fallback | signal/外层取消不会启动新网络请求；descriptor 失效是 terminal cancel |
| `/upload` body read 超时/连接被中断 | publisher 返回可分类 transient timeout（408/5xx），offset 不前移；CLI 有界重试或回 WG 后查 `/status` | 仅 PUT 续传依据 offset；seal/promote/rollback 按各自 pending intent 走离线 reconcile |
| `/seal` 响应丢失或 deadline | 保留 candidate 与 `pending-seal.json`；关闭 listener 后用 `reconcile --kind seal --action resume` 核验 marker/object 并恢复 | 禁止按 `/status` offset 重放 seal；marker/object 状态不明时保持 recovery-required |
| `/promote` 或 `/rollback` 响应丢失或 deadline | 保留 `pending-switch.json`；关闭 listener 后用 `reconcile --kind switch --action resume` 对账 current/object | 不按 upload offset 重试；未完成对账前不开放写 listener |
| 401/403、平台 scope 错误、manifest 签名错、sealed candidate | 失败并报告，不换证书/身份、不切另一个 publisher | fail closed |
| peer remove/revoke / generation N 迟到 close / network change | 按当前 paired key/product 与 association purpose 关闭对应 Host/Main owner、bridge 和 upstream；pair remove 关闭该 peer 所有 association；N 的迟到 close 不影响另一 purpose 或 generation N+1 | 连接代次与 purpose 独立隔离 |
| 行渊 publisher 故障 | 停止发布；确认旧实例 socket/service/nginx 均停且旧 S3 写凭据被 fencing 后，按阶段恢复唯一写者 | 不自动双活；已经产生新 candidate/current 状态时不得直接恢复旧 Root |
| P2P selected pair 退化到 relay/WG/VPN | 不承载 bulk；fast path 拒绝并走行渊 WireGuard HTTPS | relay/STUN 只承载信令/普通配对流量，不计 bulk |
| 迁移 Root 含 `pending-switch.json` 或 `pending-seal.json` | 停止迁移；关闭 listener，在旧唯一 owner 上用受限 reconcile 命令处理并核对对象/marker 摘要后重新备份 | 禁止新 publisher自动 replay 任一 production intent |

### 回滚步骤

1. 暂停 release workflow，确认无在途 `upload/seal/promote`；关闭所有 builder upload bridge 与 bulk association。
2. 停止并 disable 行渊 publisher socket/service/nginx 写入口，确认 `10.9.0.6:8443` 不再接受写入；先保存行渊 Root（含 pending intent）、audit 与 systemd/nginx 状态摘要。
3. **若行渊启动后从未接受 stage/upload/seal/promote**，可还原原 Root 与中枢殿服务；启动前确认 `pending-switch.json` 已按旧 owner 规则处理，且没有新的 S3 写入。**若已接受任一候选写入或 promote**，禁止直接恢复陈旧 Root；先停两端 publisher，逐项对账候选、pending intent、封存 marker、RustFS version/current/current-preview 摘要并生成一致快照，再决定唯一恢复 owner。
4. 只有完成 state reconciliation 才恢复中枢殿原 `10.9.0.1:8443` endpoint/server cert/service；行渊保持停机且其 S3 写凭据撤销。因切换时已撤销中枢殿旧 IAM key，回退前必须为恢复后的唯一 publisher 签发/配置一把新的最小权限 S3 写凭据并验证，不复用已撤销 key。workflow/scripts 的 endpoint 按角色恢复并复核 SHA。
5. 通过 `/status`、已封存对象摘要、current/current-preview 清单 SHA 与隔离 staging 交易复核回退；不删除历史对象、不重封既有 sealed version。

## 6. 验收标准

### 性能

- G0b 对同构建机、同文件、同时间窗口的现行中枢殿 HTTPS、行渊 WireGuard、LAN/P2P fast path 各至少 5 轮。所有轮次（含失败与回退）和成功样本分别报告 p50/p95、协商、首字节、传输、seal 和总时长。
- 只认可经 selected candidate pair + OS route 核验的 physical LAN/public srflx direct path；WireGuard/VPN/tun/relay 流量不可计入 fast path。无 route 证明时该轮记为 fail/fallback。
- Mac 与 Windows 各自必须达到 fast-path 完整成功率 ≥80%（至少 4/5）、成功样本 p50 至少 4 轮且 ≥ 各自现行发布 HTTPS 基线 2 倍；全部轮次（含失败/回退）的总时长 p50 不劣于基线，并报告 p95。WSL/Linux 若要启用 fast path，也须独立达到相同门槛；未达到时只保留 Linux WG，不阻塞 Mac/Windows P3。各端建连率、失败 fallback 率、offset 恢复时长分别记录。

### 正确性与授权

- 传输后每个文件长度、SHA-256（publisher manifest）和发布包 SHA-512（工作流 gate）一致；Source Server 描述符继续逐项核验。
- 连接中断后从服务端持久化 offset 续传；seal 响应不确定时按 `pending-seal.json` 对账，marker/manifest/完整对象未一致验证不得 promote；不得重复写入已封存版本或把半封存对象切到 current。
- upload、signer、operator 的现有 scope 不变；Mac operator 仍是唯一 promote/rollback 身份；TLS 客户端证书在隧道内被行渊 nginx 验证，身份头只能由 nginx 覆盖。
- 任意 CONNECT authority、无效 run capability、未配对/跨产品 peer、relay/WG/VPN selected pair、过期 connection generation 均拒绝；普通会话与 release association 独立，revoke/半开/换网关闭对应 owner 和资源。
- `stage → upload → seal → promote` / Windows signing handoff / preview 与 stable / Source Server no-promote 语义不变；只有 upload 用 proxy，所有 control 请求直连。
- Mac、Windows 分别独立验收；WSL mirrored loopback bridge 只有实际可达且 ACL 合格才纳入，NAT/bridge 未通过时 Linux 保留 WireGuard。半开、网络超时和提交响应丢失须在 deadline 内退出当前请求并查询 `/status` 恢复；SIGINT/SIGTERM 或 workflow cancel 的当前进程只取消清理并非零退出，不发 `/status`/fallback，下次手动重跑时才按服务端 offset 恢复。
- 内存通过 application credit/credit return 有界；peer revoke、close、generation 替换后所有 timer/channel/socket/queue 清理且不影响普通会话。
- 公网下载 URL、nginx→RustFS Range/ETag/Content-Length、Android 同源校验和客户端更新清单均无变化。

## 7. 实施文件范围（施工时按现码复核）

| 区域 | 预期改动 |
| --- | --- |
| `packages/shared/src/paired-devices/{relay.ts,contract.ts}`、`packages/desktop/src/shared/paired-devices/{relayClient.ts,p2p/}`、`packages/desktop/src/main/paired-devices/pairedDeviceService.ts`、`packages/desktop/src/host/pairedDeviceConnection.ts`、`services/device-relay/` | 注册/路由 signed release-upload capability 与 purpose-bound P2P signal；保留普通 v1 字节；共享 TypeScript、Go relay 与 golden vectors 同步；现有 pairing record 与 revoke 继续做设备级授权 |
| `packages/desktop/src/shared/paired-devices/p2p/` | 同 peer/purpose/connection-generation owner、signal dispatcher、独立 release-upload PeerConnection、选中候选/OS route admission；普通 P2P association 保持原样 |
| 新建受管 `release-upload` 模块及 Host/Main adapters | 唯一 CONNECT bridge/acceptor owner；一个 peer 一个 bulk association/CONNECT；run token、credit backpressure、cancel/half-close/timeout/revoke 与 stale-generation 清理 |
| `packages/desktop/src/host/pairedDeviceConnection.ts`、`packages/desktop/src/main/paired-devices/`、`inboundAcceptor.ts` | 薄适配、Desktop workflow 启停 bridge、统一 peer revoke，完整 hello/product auth 后接固定 publisher upstream |
| `services/release-publisher/production/cmd/fenjue-release/main.go`、`handler.go`、`cmd/publisher/main.go`、`candidatestore.go`、`switchstore.go`、`store.go`、`s3store.go` | direct control + upload-only CONNECT client、deadline/context/signal、status offset fallback、transient timeout 分类、body read 与 `s.writer` lock 分离、pending-seal/uncertain PUT reconcile、seal marker 验证及 bounded Store context |
| `services/release-publisher/production/deploy/` | 行渊 staging/prod 配置与验证脚本；WG/loopback TLS blocks 共用 IP SAN cert，双入口 mTLS/header override；`/seal` 单独 proxy timeout 覆盖 35min seal deadline，其他路径 proxy idle timeout 180s、server operation deadline ≤120s；不收录真实凭据 |
| `build/release/fenjue-release-nix.sh`、用户侧 `release-win.ps1`、保存工作流 `.zcode/workflows/fenjue-release.dwf.ts` 与 `docs/desktop/fenjue-release-workflow.md` | endpoint/proxy descriptor/run token 生命周期、WSL mirrored bridge、每端灰度和 fallback；上传 `world.run`/Windows watchdog timeout ≥70min，取消时监督并确认远端 CLI 进程树结束、finally stop bridge；工作流副本同步 SHA |
| `docs/desktop/fenjue-publisher-recovery.md` | 实施 P2 前按现场核实的 CLI/systemd/nginx/S3 行为编写恢复手册；覆盖 no-production-write、candidate-only、promoted 分支和人工单写者恢复门禁 |
| paired、release-publisher、workflow specs 与 `documents/` | 先冻结 wire、state owner、事件/撤销/offset 时序与测试验收，再实施；完成后同步现状矩阵/索引/变更记录 |

不改 Android OTA 下载、RustFS 公网读路径、发布清单/版本目录格式、operator promote 权限；Flutter 不增加 release-upload capability；若 shared relay union 增加 desktop purpose，只保证 Android 不会收到或处理该 purpose。不新增 pair grant state。S3 访问密钥、operator 证书与发布私钥不进 Desktop tunnel。

## 8. 未决验证项

- werift 原生 DataChannel 探针见 §9–§12，不含 paired-session framing、HTTPS/CONNECT、mTLS、durable offset、publisher storage 或 release workflow；不代表发布上传吞吐。
- Windows/WSL 公网慢流、C hook 限制见 §10–§12；production selected candidate pair/OS route 尚未实现和验证。
- release-upload purpose transcript 的跨语言 wire compatibility、单 peer 并发路由与 stale generation cleanup 尚未施工。
- Builder Host 如何通过 workflow service 下发 run-scoped proxy descriptor/token，以及 WSL mirrored loopback bridge 与 firewall ACL：本轮 G0a 未测，列 P2 回归；未证前该 bridge 不启用。
- CLI deadline/cancellation、publisher body-read timeout 与 global writer lock 分离、commit-response-lost 的 `/status` 恢复：G0b 待证。
- 行渊盘容量、Root 备份、publisher config 真实 Store/Products/platform scope/systemd user、pending intent 是否为空与可恢复时间：迁移前只读现场核验，不输出/读取 S3 secret 或私钥。
- TLS 双 listener/default server/共用 IP SAN cert、`X-Publisher-Identity` 覆盖与旧 S3 IAM fencing：G0b/P3 前逐项核实。

任何 G0a/P1/P2/G0b 门禁未通过，不做生产 publisher 切换。

## 9. 2026-12-31 公网直连上传实测

Mac 在公司，行渊在家。两端使用已有 werift，行渊借用 AppImage 自带 Electron 的 Node 模式。SSH 经 WG 交换 SDP，STUN 获取映射，双方只交换 srflx 候选，无 TURN。UDP 分别绑定 Mac 办公网和行渊上联网地址，逐轮确认 Mac 到对端公网映射走 en0。所有测试正文和摘要回执均经独立可靠有序 DataChannel，不经过 WG 或配对 relay。

首轮连续发送 64 MiB，20.31 秒，3.15 MiB/s。随后每轮新建连接，复用同一份 64 MiB 随机数据，16 KiB 消息，512 KiB 发送高水位，每 4 MiB 等待行渊回传累计长度和 SHA-256 并核对。计时从通道打开至最后一次摘要确认，接收端仅在内存中计算摘要。

| 轮次 | 秒 | MiB/s |
| --- | ---: | ---: |
| 1 | 19.15 | 3.34 |
| 2 | 19.83 | 3.23 |
| 3 | 20.21 | 3.17 |
| 4 | 18.71 | 3.42 |
| 5 | 19.82 | 3.23 |

5/5 完成，80 次分块确认全过。中位 3.23 MiB/s，约为此前 WG 到中枢殿、行渊单次 SSH 测值的 5.9 和 6.8 倍。两组协议、时段、计时范围不同，只支持进入隔离试验。未覆盖配对会话封装、CONNECT、mTLS、持久化和封存，不据此预测整轮发版耗时。

## 10. 2026-12-31 ROG-9 慢流与超时复查

以下为单独的 90 秒批次，每轮新建连接和随机数据。计时上限从协商前开始，速率从通道打开开始。只统计收到最后一次长度和摘要确认的轮次。早期 Windows 140 秒批次记录不完整，未混入统计。

| 发送端 | 64 MiB 限时完成 | 完成轮次及 MiB/s |
| --- | --- | --- |
| Windows | 4/9 | 第 1、2、3、9 轮分别 2.367、3.319、2.749、3.112 |
| WSL 原生 | 1/9 | 第 8 轮 3.074 |

这些比例衡量限时完成率。旧脚本过滤了连接状态，不能反推 ICE 成功率。信令转发进程等两个子进程退出，却未在发送端退出时关闭接收端 stdin，导致成功后仍等待 100 秒定时器并报 `answer timeout`。诊断版关闭对应输入后双方退出码均为 0。

**慢流复现**。WSL 保留 4 MiB 确认节奏、16 KiB 消息、512 KiB 高水位，观察期延至 300 秒。90 秒采样时发送端已确认 40 MiB，状态 connected/open，最终通道打开后 125.87 秒完成 64 MiB（0.508 MiB/s），SHA-256 一致。原 90 秒期限会截断该流。旧轮次没有分块进度，无法追溯每一次失败。

**分段观测**。按同一流的 DTLS 应用数据记录序号计数，序号低于已见最大值计乱序。WSL 12 MiB 用时 27.03 秒（0.444 MiB/s）。WSL eth1、550w 接入网卡、OpenWrt LAN TAP、公司 WAN 物理出口和行渊上联网卡均观察到 11,647 条。公司 WAN 和行渊抓取丢包计数均为 0，LAN TAP 全接口抓取漏 27 包。公司 WAN 未见乱序，行渊有 3,449 条乱序（29.6%），其中 470 条落后至少 4 个序号。计数相等不保证逐包相同。发送端接近结束时已有 115 次 SCTP 重传，拥塞窗口多次处于约 6–18 KiB。werift 的 `lib/sctp/src/sctp.js` 在 SACK 反复报告缺口后可触发快速重传和窗口减半。乱序与重传、窗口收缩相符，单凭记录无法逐次归因。

Windows 两轮 8 MiB 分别为 4.208、2.546 MiB/s，行渊乱序 1,032/7,751、196/8,110，发送端重传 66、594 次。第二轮公司 WAN 发出 8,280 条，行渊观察到 8,110 条。速度不能只看乱序占比。

**归因边界**。公司 OpenWrt conntrack 快照 974/63,488，未查到对应 UDP 限速规则。公司出口至行渊网卡之间出现顺序变化，包含两端光猫、运营商网络和收发网卡处理。缺少光猫外侧观测，无法指定设备或认定 NAT 限流。Mac 成功不能排除不同五元组走不同路径。

**G0 修订**。分别记录协商耗时、首字节、最近有效确认、传输耗时和退出原因。区分无进度超时和总时限，保留全部失败样本。不能用成功轮中位数替代包含回退的总耗时。WSL 原生测试不覆盖 Windows bridge，三端均需独立 mTLS 对照。

## 11. 2026-12-31 发送端隔离验证

Windows 和 mirrored WSL 共用 Realtek USB GbE（驱动 11.19.602.2025，1 Gbps）。三端发送库均为 werift 0.29.4。相同 16 KiB 消息、512 KiB 高水位、每 4 MiB 核对一次累计 SHA-256。各轮独立建连，按 Windows、WSL、Mac 交替执行。局域网只交换 host 候选，公网只交换 srflx。以下为通道打开后的有效 MiB/s，全部校验通过。

| 发送端 | 局域网至 550w，64 MiB × 3 | 公网至行渊，8 MiB × 3 | 公网每轮窗口中位数（字节） |
| --- | --- | --- | --- |
| Windows | 10.225 / 11.245 / 10.729 | 3.245 / 0.336 / 0.908 | 179440 / 8120 / 25405 |
| WSL | 10.923 / 11.373 / 9.476 | 0.379 / 0.737 / 0.312 | 6380 / 20814 / 9280 |
| Mac | 8.839 / 8.882 / 8.798 | 3.358 / 2.472 / 2.941 | 164200 / 171480 / 171058 |

局域网排除了持续低吞吐上限，未模拟公网 RTT。Windows 物理口错误、丢弃计数及 WSL UDP 收发缓冲错误前后均为 0。550w USB 口 rx_missed 和 tx_errors 分别保持 37072 和 2，通用 RX dropped 在局域网测试中增加 24，Mac 轮也有增量，不能归给本流。Windows 未查到活动 QoS 策略。公网各轮发送缓冲采样中位均为 512 KiB。Windows 快慢轮事件循环 p99 均约 16 ms，WSL 约 3 ms。没有发现供数不足或明显事件循环阻塞能解释差异。

另做 8 MiB 公网复测，在临时进程中记录每次 cwnd 下降，不改窗口值。各轮按表内顺序一一对应。

| 发送端 | MiB/s | 首次减窗 ms | 首次减窗前字节 | 全程减窗次数 |
| --- | --- | --- | --- | --- |
| Windows | 0.383 / 2.652 | 136 / 289 | 34992 / 654232 | 115 / 3 |
| WSL | 0.367 / 0.248 | 136 / 158 | 25712 / 24712 | 105 / 192 |
| Mac | 2.722 / 5.032 | 309 / 311 | 578712 / 627392 | 2 / 2 |

已复现慢流在发送端早期反复减窗，尚不能区分发送突发、虚拟网络调度、回程确认异常或公网乱序的贡献。不同设备共享 OpenWrt，但接入网卡和 UDP 五元组不同。同连接对照见 §12。未调整驱动、卸载选项或生产拥塞控制。

## 12. 2026-12-31 同连接干预实验

固定同一条公网 DataChannel，每段 4 MiB，等待累计长度及 SHA-256 确认后切换。A 为默认行为。B 在发送端对大于 100 字节的 SCTP 包按 0.4 ms 间隔调度，未测线上实际间距。实验记录中 `pace.cjs` 实现 A/B 与乱序计数，不含 C 重排；实际 C hook 在 `order.cjs`，只在行渊临时进程中对 DTLS 解密后的 SCTP DATA 按 TSN 暂存，缺口补齐即释放，5 ms 到期或 128 包边界则交原协议处理。未修改已安装库或生产流量。

| 来源 | 顺序 | 各段 MiB/s | 各段减窗次数 |
| --- | --- | --- | --- |
| WSL | ABBA | 0.341 / 0.325 / 0.323 / 0.356 | 59 / 64 / 68 / 55 |
| WSL | ACCA | 0.630 / 2.136 / 4.268 / 0.598 | 19 / 0 / 0 / 23 |
| Windows | ACCA | 1.828 / 2.977 / 5.268 / 1.764 | 4 / 0 / 0 / 4 |
| WSL | CAAC | 5.225 / 4.260 / 2.350 / 2.702 | 1 / 1 / 2 / 0 |
| Windows | CAAC | 4.574 / 0.363 / 0.344 / 2.048 | 1 / 53 / 59 / 0 |
| WSL | ACAC | 1.052 / 3.450 / 0.801 / 2.885 | 25 / 0 / 23 / 0 |
| Mac | ACCA | 2.217 / 7.110 / 3.292 / 1.943 | 2 / 0 / 2 / 2 |

连续 C 模式各 64 MiB 一轮，Windows 18.19 秒（3.518 MiB/s），WSL 20.72 秒（3.088 MiB/s），Mac 19.53 秒（3.277 MiB/s）。48 次摘要确认全过，仍有重传。WSL 是原生发起，未经过 Windows bridge。

**判断**。B 单次未改善。A/C 多次可逆变化，支持短时乱序经 SCTP 缺口反馈触发重传和反复减窗是慢流的重要机制。C 也改变 ACK 时序，未逐包关联 SACK，无法证明每次重传都由乱序引发。相邻段继承窗口，不能当独立测速。仍未定位乱序源，也未证明操作系统或运营商限流。

**施工约束**。仅作因果调查。`order.cjs` hook 在 SCTP chunk parse/association checks 前直接 patch `handleData`，只处理首个 chunk，未处理多 chunk/非首 DATA、TSN 回绕、重复包、真实丢包、定时器 teardown 与资源边界。不能部署，也不能拿 C 数据代替默认 reliable ordered DataChannel 的 G0b 基线。若未来做 P2b，须仅绑定 bulk association，并逐项通过 §4 P2b 所列语义测试；否则保留默认行为。

## 13. 施工补充：隔离传输与 G0 顺序修订

### 13.1 生产代码路径核实

生产桌面 P2P 由 `packages/desktop/src/shared/paired-devices/p2p/p2p.ts` 使用 `werift` 建立；`service.ts` 每次 negotiation 只创建一条 `ordered: true` DataChannel，接收后转成 `DataChannelByteStream`，再进入设备签名会话帧与 Host RPC。SCTP TSN 处理发生在 werift 内部、早于该 ByteStream。因此在 `ByteStream`/RPC 层重排没有机会恢复 SCTP 丢失的拥塞窗口；直接改全局 `handleData` 会影响所有配对 P2P 会话，不接受。

正式 bulk fast path 必须有独立于会话 RPC 的 WebRTC/SCTP association，并带经过已配对身份认证的 `release-upload` purpose。现有 P2P map 的同 peer 单槽、信令分发、Main 入站 acceptor 和 Host 会话 owner 都要先对齐：同一 peer 可以同时有普通会话与一条 bulk association；二者用不同 owner key 和连接代次，旧 bulk association 的迟到 close 不能关闭新代次或普通会话。新的 bulk association 只能在 LAN/P2P direct transport 建立，relay 不提供 bulk fallback。若要在其接收侧采用 TSN reorder，适配必须只绑定该 association，不能改共享的默认 `PairedDeviceP2pContract` 行为。

### 13.2 状态所有者与事件顺序

- Host `ReleaseUploadBridge` 是 builder 本机 loopback CONNECT proxy 和本次传输的唯一 owner；持有 upload tunnel ID、关闭/取消和直接承载状态，不持有发布候选或服务端 offset。
- 行渊 Main `ReleaseUploadAcceptor` 是目标端已配对 bulk association 与固定 publisher TCP upstream 的唯一 owner；它只允许连接本机 nginx 的 `127.0.0.1:8443`，不接受请求方传入 host/port。
- 行渊 publisher 仍是候选、落盘 offset、seal 和 CAS promote 的业务 owner；RustFS 是制品与 current/current-preview 对象的唯一存储。
- `fenjue-release`/Go `config` 保持本地文件摘要和 CLI 命令事实；HTTP CONNECT 只承载端到端 TLS。proxy 不能读写清单签名、私钥、publisher 身份头或服务端 offset。

```text
CLI 读取本机发布清单与文件
  → loopback CONNECT proxy（Host ReleaseUploadBridge，固定 peer + 固定 publisher authority）
  → 独立已认证的 release-upload association（LAN/P2P direct；普通会话另有 association）
  → 行渊 ReleaseUploadAcceptor（固定 127.0.0.1:8443）
  → TLS/mTLS 端到端到 nginx → Unix socket → publisher
  → publisher 原子写入 4 MiB chunk 并持久化 offset

P2P 断开 → 关闭 tunnel → CLI 对同一行渊 endpoint 发 mTLS /status
  → 从服务端 offset 恢复 WireGuard HTTPS 上传
```

同一 peer 的事件序列为 `request purpose=release-upload → target revalidate paired device/product/signature → allocate new negotiation generation → direct ICE + reliable ordered DataChannel → complete device-session authentication → bind fixed upstream → CONNECT established → HTTP/TLS upload → close/release all per-generation resources`。只有 tunnel 代次仍是当前代次时才允许写；关闭、撤销配对、切网或 ICE fail 会同时关闭双端 association/upstream。publisher offset 才是重连后的唯一进度事实。

### 13.3 G0 修订为隔离 POC 门禁

§4 是当前唯一施工顺序与门禁定义：G0a 临时 POC、P1 契约冻结、P2 实现、G0b 真 publisher 验收；仅当 G0b 默认传输因 SCTP 乱序不通过且具备实现证据时，插入条件性 P2b 与 G0b-R；最终门禁通过后才进入 P3 单主迁移与 P4 灰度。此节不再另定义旧 G0/P1/P2 顺序。G0a 或任一规格项失败，停在隔离环境修正；最终 G0b/G0b-R 未通过时保留当前线上 publisher 与 endpoint。

### 13.4 实施顺序修订

施工阶段、所有者与事件顺序统一见 §4 及 §3.3；本节补充的审查发现已经并入 §3–§8，避免保留第二套互相矛盾的计划。

### 13.5 补充验收

- 假代理逐阶段冻结：CONNECT 200 前、TLS handshake、request body 中途、body 完成无响应；CLI 必须在 deadline 内退出，signal cancel 清理无残留 socket/timer/queue。
- 服务端在 `appendPart` sync 后丢弃响应：CLI 直连 `/status`，offset 是唯一恢复依据；offset 重试幂等，冲突字节、sealed candidate、坏 hash fail closed。
- 故意把 LAN candidate 指向 WG IP、P2P selected pair 选择 VPN/tun/relay、OS route 无法证明：bulk admission 必须拒绝，不能只相信 `transport` label。
- Windows / WSL mirrored loopback 分别测试实际来源地址与 firewall ACL；NAT/不可达或非 WSL source 未拒绝时，该端不启用 bridge。
- slow receiver 将 upstream `socket.write()` 置为 backpressure：application credit 会停住读取；测量两端 RSS/队列并证明有固定上限。普通 paired session 的 state/association/heartbeat 不被 bulk 影响。
- 启动迁移验证前制造 `pending-switch.json` 或 `pending-seal.json`：production listener 不得启动；停止 listener 后 reconcile 要么核对并幂等完成，要么保留 intent 并停止，不能盲删/自动 replay。旧 publisher socket/nginx 被停用、旧 S3 IAM 权限撤销后才能确认 single writer。
- RustFS artifact PUT 与 `.sealed.json` PUT 分别做“对象已提交但 HTTP response 丢失”；seal 重试必须按 journal/签名 manifest 对账，marker/所有对象 SHA-256 与 size 不一致时 promote 必须拒绝，current 不得变化。
- purpose release-upload 只能在双方当前 paired record/key/product 匹配、`clientRole !== controller` 且 target capability ack 存活时建立；controller 在能力请求、Main state allocation、hello 后 upstream dial 前均拒绝。pair remove/revoke 必须走 Main→Host invalidation、Host relay `onRevoked` 和 target Main close，关闭两种 purpose、CONNECT 与 descriptor；relay 离线本地移除、新 negotiation 竞态及迟到旧 generation close 均要验证 fail closed。
- capability request/ack/reject 与 relay errors 必须按 requestId/nonce 对账；验证旧 relay unknown-message `PROTOCOL` 仅在首次合法 capability probe 映射 unsupported，其他 `PROTOCOL`、AUTH_FAILED、NOT_PAIRED、签名拒绝均 terminal。target 缺 ack 只在 capability deadline 内判 unsupported；ack 之后按错误分类处理：ICE/network/transport timeout 可 fail closed 后走固定 WG mTLS；PROTOCOL、认证/身份错误和非 `unsupported` signed reject terminal，不能被泛化成 fallback。
- raw `RTCDataChannel` 发送端在 `send()` 前扣 credit，接收端在 `onMessage` 入口拒绝超过授予额度/2 MiB 的数据；send failure 与 queue cap 关闭 association。G0b 实测 SCTP/OS pending 上限，无法量化的平台禁用 fast path。
- Mac、Windows、WSL、Android、Source Server 各发布入口都由单一 platform supervisor 管理共享 `deadlineAt`；注入 workflow cancel、SSH 断开、supervisor hard-kill 与 Host process crash，验证存活 Host 在 lease deadline 关闭 CONNECT，Host crash 时 socket 关闭，CLI 无法取得同一 lease 的实时连接性确认即取消；若没有 socket 事件，CLI 在 `leaseDeadline` 到期后的 ≤1s 内取消；远端 PID tree 清零，不以 `finally` 执行作为安全前提。WSL 另外核对 Windows ACL descriptor、真实来源地址与 firewall ACL。

### 13.6 原版方案两轮审查结论

以下两轮复审针对 G0a 完成前的原版施工稿；后续按现有 paired authorization 收敛 P1/P2 规格后，原审查结论不自动覆盖该修订稿。

- **审查一初审（2026-12-31，架构/安全/状态，独立只读）—未通过，原版后续复审通过**：指出旧 §3/§4 仍要求复用现有 DataChannel，与新独立 association 冲突；purpose 未进入签名 wire；同 peer 单槽、signal dispatcher、revoke 清理未解决；publisher 启动 `Recover()` 可重放 pending production intent；旧 S3 key 缺 fencing；loopback proxy 缺本机 capability；TLS 双 listen 证书/header 覆盖与产品 auth 边界不完整。修订后，架构 reviewer 复核原版终稿通过。
- **审查二初审（2026-12-31，运行时/失败/回归，独立只读）—未通过，原版后续复审通过**：发现 Go CLI 没有 request/body/total deadline，cancel 不会触发；publisher body read 在全局 writer lock 下导致 `/status` 被堵；服务端 read timeout 被映射为业务 400。现有 `transport` label 不证明真实出口，P2P candidate 未排除 VPN/WG。WSL NAT/mirrored bridge 边界未闭合。`bufferedAmount` 不是 ACK/backpressure，现 ByteStream overflow 会销毁，不能支持 bulk credit。还核实 `pace.cjs` 没有 C 重排，真正 C hook 在 `order.cjs` 且不处理多 chunk/TSN wrap/duplicate/teardown。修订后，runtime reviewer 复核原版终稿通过；`order.cjs` 仍不用于生产。

**当前审查状态**：按现有 paired authorization 收敛后的 P1/P2 规格，两位独立 reviewer 初审均为 BLOCKED。架构/安全审查发现 Main→Host revoke 传播缺口、target/nonce/namespace 与 error 分类未冻结、`controller` 角色门禁缺失；运行时审查确认 capability ack/error 不关联请求且错误会被丢弃、旧 relay `PROTOCOL` 与 malformed/replay 等 terminal 语义冲突、所有发布入口 deadline/cancel 合同未覆盖。复审指出 ack 后回退规则冲突、旧用途标识残留、Host 崩溃后租约及 raw channel 信用额度缺口。修订后，架构/安全与运行时/兼容两项独立静态复审均通过。G0a 已完成，P2 实施与 G0b 实测另行验收；两者未完成前不得切换生产 publisher。

## 14. 2026-12-31 G0a direct P2P mTLS POC

测试使用独立 relay state、临时测试 CA/client/server certificate、现有 `services/device-relay` binary 与 `socat` WSS front；目标端 sink 只监听 `127.0.0.1:8443`。Control WSS 走 WireGuard；payload 通过现有配对 P2P service、device-session hello、production werift 0.29.4 的 reliable ordered DataChannel、一次性 loopback CONNECT 和端到端 mTLS。通过 `iceInterfaceAddresses` 把双方 ICE UDP socket 限定在物理接口；每轮 payload 为 64 MiB 随机字节，sink 校验 client certificate、字节数及 SHA-256。selected pair 的 candidate type 与 OS 来源路由共同证明 payload 不经 `10.9.0.0/24`。

| 发起端 | selected pair（本机 → 行渊） | OS 来源路由 | 64 MiB 用时 | 有效吞吐 | sink SHA-256 | 结果 |
| --- | --- | --- | ---: | ---: | --- | --- |
| Mac | `192.168.50.138:57338 host → 171.11.4.1:14041 srflx` | `route -n get 171.11.4.1` → `en0` / `192.168.50.1` | 21.533 s | 2.97 MiB/s | `428148ed3e8739bd1de369d42bb7fc10c9efa21864d43194500cbc7f26b42a6f` | 完整；host 与 sink hash 相同 |
| Windows native | `192.168.50.168:55014 host → 171.11.4.1:13519 srflx` | `Find-NetRoute 171.11.4.1` → Ethernet / `192.168.50.168` / `192.168.50.1` | 244.096 s | 0.262 MiB/s | `f33592106af73fcbde79aba02c76f364c77670f265420d329fc269c8170eb578` | 完整；host 与 sink hash 相同 |
| WSL mirrored | `192.168.50.168:45117 host → 171.11.4.1:13678 srflx` | `ip route get 171.11.4.1 from 192.168.50.168` → `eth1` / `192.168.50.1` | 21.901 s | 2.92 MiB/s | `ea79053cde37a77d266d5e32b85251768e4b938c0e43d056668e0561d8109680` | 完整；host 与 sink hash 相同 |

行渊侧三轮都绑定 `192.168.1.3` / `enp2s0`，对端 candidate 为 `221.14.177.38 srflx`；`ip route get 221.14.177.38 from 192.168.1.3` 走 `enp2s0`、gateway `192.168.1.1`。三端 sink 均报告 `clientAuthorized=true`。独立负向尝试中，错误 bearer 与错误 CONNECT authority 均返回 `403 Forbidden`。WSS relay 仅用于 control，不纳入表中 payload 时长或吞吐。

Windows 有一次未完成 body 的尝试：sink 在 58,408,960 bytes 后报告 request aborted，host 收到 `ECONNRESET`，不计成功。另有两轮 sink 收满 64 MiB 但 POC host 未收到完整 HTTP response；根因是临时 bridge 在 TCP close 时提前关闭 DataChannel，修正为按 Content-Length 收取 keep-alive response 后，最终 Windows 轮次完整通过。早期还复现 POC bridge 未限流时触发现有 `DataChannelByteStream` 8 MiB queue overflow；POC 加入发送队列 pacing，未修改产品 stream 实现。Windows 当前仅有一轮完整成功，0.262 MiB/s 与 Mac/WSL 差距明显；不能从单轮判定稳定吞吐或发布收益。

**结论与边界**：G0a 的 direct reachability、现有配对 bearer/device hello、CONNECT authority/token gate、mTLS 与端到端摘要合同通过。它不证明生产 publisher 的 stage/upload/seal、offset 恢复、长期稳定性、Windows 4/5 成功率或 2×门槛；WSL mirrored loopback bridge 也未测。`createRelayClient` 本轮未直接使用，POC harness 通过现有 relay wire/signing schema 发 control messages；产品施工仍须复用已有 RelayClient/扩展点并在 P1/P2 核对接口。生产 publisher/config 未改；隔离 relay、WSS front、target process 已停止，临时测试文件与日志保留在 ignored `build/g0a-poc/` 和行渊 `/tmp/fenjue-g0a-20261231/`。

## 15. 2027-01-02 gap-ack 预算放宽与双端遥测实施记录

a.13 发布后 Windows/Linux 上传仍约 0.40 MiB/s（各仅 1 次换租约续传，重试只损失秒级协商，不解释慢流）。核对三台构建机与行渊 `peer.mjs`（01-01 21:24 版）均已含 iceStunGatherTimeout 与 5/128 gap-ack 修复，慢流仍是 KB 2026-12-31 记录的乱序减窗机制，轻量预算对 512KiB 连续突发不够。本次实施（未改发送端算法、未缓存 DATA、不动 wire 协议与普通配对会话）：

- `patches/werift@0.29.4.patch`：`enableGapAckDelay` 上限放宽到 120ms/4096 TSN（缺省仍 5/128，语义不变）；新增实例级只增计数器 `gapsDelayed/gapsFilled/gapsExpired/chunksDelayed` 与 `sctpGapAckStats()` 只读快照，四个运行时产物与 sctp.d.ts 同步。
- `endpoint.ts`：新增 `gapAckDelayMs/gapAckMaxTsns/onTelemetry`；接收端在连接结束时输出 gapAck 计数与字节摘要，发送端在 `openTunnel` 每秒采样 cwnd/重传计数并在结束时输出摘要。
- `peer.ts`：读 `FENJUE_RELEASE_UPLOAD_SCTP_GAP_ACK_MS/_TSNS`（上限 120/4096），遥测写 stderr 与 `--base/upload-stats.jsonl`。单测 `release-upload-sctp-gap-ack.test.mjs` 扩至 28 用例全过；typecheck / lint 通过。

**真实链路 A/B 探针结果（如实记录：结论为「不可判定」，未据此改默认值）**：以 esbuild 打包裸 DataChannel 探针（WSL 发送端 ↔ 行渊接收端，64 MiB，公网 srflx 路径）跑了 5/128、120/4096、关闭三组共 7 轮。凌晨该公网路径质量极差：所有轮次（含 gap-ack 关闭组）均在接收 3.7–20 MiB 后进入发送端 cwnd≈3480 字节冻结、rtx=0 的准停滞，TXPROG 显示发送端把最多 52 MiB 塞进 DataChannel 缓冲而 SCTP 以 KB/s 排空；部分轮次接收端 ICE 直接 failed。关闭组停滞最早，说明该停滞独立于 gap-ack 补丁；但该失败形态（硬冻结）与生产形态（稳定 0.40 MiB/s + 换租约）不同，探针不能代表生产行为，放宽预算的收益无法在当前路径上验证。**生产默认维持 5/128**；下一轮真实发布将首次产出双端 `upload-stats` 遥测，届时据 `gapsExpired` 占比与 cwnd 采样决定是否对行渊接收端设 120/4096 环境变量。探针进程与远端临时文件已清理。

## 16. a.14 故障后的恢复与提速验收

Linux 在家庭公网地址变化前已慢至约 0.10 MiB/s。正向采样观察到约 33% 乱序，反向约 2% DTLS 记录在两端对照中缺失；这些证据尚不足以归因每一次 SCTP 减窗。换 IP 后 SSH 中断，行渊三条旧信令连接长期半开，publisher 保留 Linux 116 MiB 已确认进度。信令保活、受管发布恢复分别遵循 [配对规格](../../docs/paired-devices/README.md) 与 [发布工作流](../../docs/desktop/fenjue-release-workflow.md)。旧版 peer 后台续传时，同一文件两个租约的隧道均速分别约 0.16 和 1.52 MiB/s，拥塞窗口上限分别为 27,868 和 134,209 字节。publisher 确认 4 个文件全部完成，Linux 封存标记返回 200，Source Server 封存标记仍为 404，Linux 预览入口仍为 a.13。此为同一配置的两条实网连接，不作为任何调参方案的对照结果。

SCTP 计数仅归属当前 association。每个已开启的等待窗口结束时恰好归入一项：按时补齐 `gapsFilled`、期限后补齐 `gapsLateFilled`、期限已过且未补齐 `gapsExpired`、提前走原生反馈 `gapsNative` 或关闭 `gapsClosed`。快速重传和 RTO 单独计数。计数不参与 SACK 调度、重传决策或拥塞控制，缺省预算仍为 5 ms / 128 TSN。提速试验按 §4 门禁，使用隔离的完整 CONNECT/mTLS 链路，固定文件与发送方向，交错运行，每组至少五轮，以确认字节、摘要、重连和总耗时判断。知识库有界重排只在隔离试验中评估，须验证真实丢包、重复、32 位回绕、关闭与资源上限。

本机 CONNECT → P2P → mTLS sink 冒烟采用同一 4 MiB 明文，以 `5/128` 和 `120/4096` 交错各跑 5 轮。10 轮均通过双向字节对账和双端证书验证，每轮 Host 与 Main 都记录了 4,202,671 隧道字节和同一协商 ID。两组 Main 隧道耗时中位数分别约 402 ms、409 ms。本机无公网乱序，结果只验功能与遥测口径。现有 WSL→行渊公网脚本指向生产 publisher，独立公网对照与有界重排收益仍待验证。