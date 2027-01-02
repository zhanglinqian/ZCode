# release-upload

## 全平台 P2P 上传约定（2027-01-01，待上线验证）

焚诀受管工作流设 `FENJUE_RELEASE_REQUIRE_P2P=1`。五类制品所有 PUT 均须经有效 descriptor 和 P2P，缺失或失效时中止。仅 Host 确认连接故障后允许在同一总截止时间内换租约，重新建链并按服务端持久 offset 续传。认证、路由、撤销和取消错误均终止。下文涉及 WireGuard 数据回退的规则仅适用于非严格调用。控制面继续沿用 mTLS。

```text
串行队列 → supervisor 管理本机 Host 和租约 → 认证 P2P → CLI PUT → 行渊持久化 offset
连接故障 → 释放旧租约 → 新建 P2P 租约 → 核验 offset → 续传
```

行渊 LAN 接收端只允许显式配置的 Linux 网桥与物理从端口组合，建立和持续核验期间要求直连路由、邻居和内核转发表一致。无法证明对端经指定物理口或发生换路时拒绝。独立服务每端只持有自己的私钥，按设备公钥、角色、产品和设备 ID 复核配对，撤销时关闭关联连接。验收覆盖断线、撤销、错误网卡、取消、全部分片来源和封存摘要。

桌面发布上传以现有已配对设备、RelayClient 与 P2P 建链为依赖。模块持有上传用途协商、独立 association、信用额度、单次 CONNECT 监听和运行租约。Main/Host 注入当前设备身份、配对记录、信令和路由验证。固定 publisher upstream 的 mTLS 校验与写权限归 publisher。

- 只有认证配对的桌面 peer、当前用途协商和可验证物理路径才能承载上传。控制端的运行租约不能授予目标端 publisher 写权限。
- 同一 peer 的上传 association 与普通会话分别持有连接；配对撤销清理所有关联资源，迟到回调只能关闭自己的连接。
- `release-upload` 在每次建链前从指定网卡取得唯一可用的本地 IPv4 并核验物理网卡。上传 ICE UDP socket 绑定该地址。没有唯一地址或系统无法验证接口时拒绝建链。连接建立后仍以选中候选和操作系统的实际出口决定是否承载上传。持续检查将 250 ms 总预算分给两段，最长 125 ms 等待下一次采样，最长 125 ms 查询路由。明确发现出口错误即关闭，连续两次缺样也关闭。
- 独立发布进程在路由验证通过后只对当前选中的 ICE UDP socket 请求 2 MiB 接收缓冲并回读，平台上限较低时保留系统允许的值。普通配对和系统参数不变。
- 独立发布进程在目标 Main 默认开启暂时缺口 SACK 合并。桌面可在目标 Main 用 `FENJUE_RELEASE_UPLOAD_SCTP_GAP_ACK=1` 启用暂时缺口 SACK 合并。模块只在对当前上传 association 完成设备认证、路由验证及配对复核后启用。SCTP 持有单个缺口计时器，纯 DATA 的缺口距离与累计计时内 DATA 数各有预算，预算经 `gapAckDelayMs/gapAckMaxTsns`（peer 侧环境变量 `FENJUE_RELEASE_UPLOAD_SCTP_GAP_ACK_MS` / `_TSNS`）配置，下限 1ms/1 TSN，上限 120ms/4096 TSN，缺省 5ms/128。补齐、到期、超过边界、重复和控制包进入原生反馈。按原生顺序交付 DATA，无额外负载缓冲。关闭或撤销归现有 association 生命周期，普通会话与发送端沿用默认策略。
  - 已有缺口等待且未到原 deadline 时，SCTP 先正常处理反向纯 SACK（包非空且每个 chunk 的 `type === 3`），再继续原等待。该包不创建等待、不计入 DATA 预算，也不重置计时器。到期、重复 DATA、其他控制包和混合包仍走原生反馈。验收覆盖反向 ACK 正常生效、在原 deadline 前补齐、等到原 deadline，以及到期后定时器回调尚未执行时收到纯 SACK。
  - 2027-01-02 计数扩展：`sctpGapAckStats()` 返回实例级只读快照（`enabled/delayMs/maxTsns/gapsDelayed/gapsFilled/gapsExpired/gapsLateFilled/gapsNative/gapsClosed/chunksDelayed`）。`gapsDelayed` 统计开启的缺口等待窗口数，`chunksDelayed` 统计进入等待的 DATA chunk 数；每个已开启窗口结束时恰好归入一项：窗口内补齐 `gapsFilled`、期限后补齐 `gapsLateFilled`、期限已过且未补齐 `gapsExpired`（计时器到期与包路径判定到期统一计入 `gapsExpired`）、提前转原生反馈 `gapsNative`（重复/控制/混合/预算等非到期原因）、association 关闭时仍未结束 `gapsClosed`。`sctpUploadSenderStats()` 返回当前 association 的 `fastRetransmittedChunks` 与 `rtoExpirations` 只读快照，首次调用启用该实例的发送计数。以上计数均不参与 SACK 调度、重传决策或拥塞控制；未启用 gap-ack 策略时 `enabled:false` 且计数全零。
  - 2027-01-02 终态遥测：每条已建立的 release-upload connection（P2P association 建立并把字节流交给认证开始，到认证失败或隧道可靠关闭为止）经 `onTelemetry` 恰好输出一条终态摘要，字段含 `role`、双端可关联的同一 `negotiationId`、`stage`（`handshake` 为认证/建链阶段失败或结束，`transport` 为认证通过并进入隧道生命周期）、`durationMs` 与 `dataBytes`；P2P 协商未建立流前不输出摘要。接收端（Main）在终态带 `gapAck` 计数快照，`dataBytes` 按成功写入 upstream socket 的字节计量（socket 写回调无错后累计，仅上传方向）；发送端（Host）`sender` 保留现有兼容字段 `cwndMin/cwndMax/cwndLast/cwndDrops/retransmitCountLast/samples`，存在 `sctpUploadSenderStats()` 时附带 `fastRetransmittedChunks/rtoExpirations`，在进入 transport 时立即完成首次采样与首次 `sctpUploadSenderStats()` 调用以启用实例计数，终态再读；`dataBytes` 按隧道成功提交到 credit stream 的字节计量（含 CONNECT `head`，仅上传方向）。两端摘要都在隧道关闭时基于终态快照只发送一次，即使关联在 `attach` 前已关闭也不得漏发或重发；采样定时器、流/信号监听与隧道监听在终态清理。采样、计数和回调只读，不改变传输行为，回调异常不阻断清理；制品吞吐与续传进度仍以发布器持久 offset 为准，不从 `dataBytes` 推断。peer 把摘要写 stderr 与 `--base/upload-stats.jsonl`。
- CONNECT 监听仅绑定本机 loopback，对精确 authority 与当前运行 capability 开放。失败状态也要求当前租约与 capability。
- 仅明确连接性故障允许 CLI 查询持久 offset 后回固定 WireGuard 路径。无法验证租约、鉴权或用户取消终止当前发布。relay 的连接级 `AUTH_FAILED` 即使没有 `requestId` 也终止该连接上的上传协商。

隔离环境由本机显式配置 `FENJUE_RELEASE_UPLOAD_INTERFACE` 和 Host 的 `FENJUE_RELEASE_UPLOAD_CONTROL_DIR`，目标 Main 另需 `FENJUE_RELEASE_UPLOAD_RECEIVE=1`。Host 在私有目录内独占创建 `control.json`，字段为 `endpoint` 与 `capability`，能力不出进程参数或日志。仅 `POST /prepare`、`/renew`、`/stop` 接受 `Authorization: Bearer`。prepare 的请求为 `{runId, peerDeviceId, expiresAt}`，只返回 `{descriptorPath}`；renew/stop 请求只含 `{runId}`。没有验证私有目录权限、已存在控制端点或 relay 不具备 WSS 时，保持上传桥关闭。

Windows Host 启动控制端点、创建租约和每次写入租约描述符时验证目录 DACL。目录所有者和 Allow 规则均限于当前用户、SYSTEM（S-1-5-18）与 Administrators（S-1-5-32-544）。读取失败、空指针 DACL、无法解释的规则或其他主体的 Allow（含继承规则）均拒绝。验收覆盖用户 profile 下新建目录通过、授予 BUILTIN\Users 权限后拒绝以及撤销后恢复。

协议与验收见 [配对设备 P2P 规格](../../../../../../docs/paired-devices/p2p-nat-traversal.md) 和 [发布器迁移与 P2P 上传提速方案](../../../../../../documents/方案设计/焚诀发布器迁移与P2P上传提速方案.md)。
