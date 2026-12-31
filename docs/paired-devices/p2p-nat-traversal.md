# 配对设备 P2P NAT 打洞安全规格

> 状态：实现中（2026-12-26；2026-12-28 生产 relay 已部署 P2P 信令 + STUN `3480`，STUN 端口改 3480 见 §8）。Shared/Go 信令合同、STUN Binding 服务、Desktop 与 Android WebRTC/加密协商、LAN→P2P→relay 选路已接入；桌面本机双端 DataChannel 回归通过，Android 静态分析与协议合同回归通过。`werift@0.29.4`、`flutter_webrtc@1.8.0` 已加入依赖；两端原始 NAT 已实测为 cone，公网 3480 安全组已放行，Mac（公司）↔行渊（家，CGNAT）UDP 双向打洞与 `werift` 公网 DataChannel ping/pong 均已通过（2026-12-28）；同日修复 Desktop responder 协商失败时的 `unhandledRejection`。真实配对设备认证链路与真机 P2P 待桌面/Android 新版发布后验证（验证记录见[配对设备 README](./README.md) §8）。
> 现有配对不变量见[配对设备 README](./README.md) §2、§4、§7；Host/RPC owner 与手机 `web-remote-replayable` 语义按根 `AGENTS.md`。

## 1. 目标与边界

为已配对的 Desktop ↔ Desktop 与 Android 控制端 → Desktop 目标 Host 增加公网 P2P 尝试。P2P 只是第三种承载，不改变目标 Host / Agent 是项目、会话、任务事实源的规则，不建新 Host，不迁移任务，不把业务状态放进 relay。

```text
LAN TCP + 设备握手（现有） → ICE / WebRTC DataChannel 直连 → 现有中枢殿 Relay byte stream
```

- LAN 的 1.5 秒握手门槛、Android 现有 LAN 候选预算、显式 `hello-reject` 永久拒绝规则原样保留。
- P2P 只在已配对 deviceId 间尝试；不能替代配对审批、不能新增配对关系、不能绕过 `inboundAcceptor` 当前配对公钥校验。
- ICE 不是成功承诺。对称 NAT、CGNAT、企业防火墙或 UDP 被禁时，限时失败并回到现有 relay。
- 不部署 TURN；现有 relay 是稳定兜底，不把中继当 ICE candidate。
- STUN 使用同一中枢殿的自托管 Binding 服务；不调用第三方 STUN。UDP 监听与安全组已于 2026-12-28 随生产 relay 部署完成（`RELAY_STUN_LISTEN=0.0.0.0:3480`，见[配对设备 README](./README.md) §7）。

## 2. 所有者与模块边界

| 状态/职责 | 唯一所有者 | 规则 |
| --- | --- | --- |
| 目标端配对目录与入站授权 | Main 配对服务 / `inboundAcceptor` | P2P DataChannel 只有经过已有设备签名 session hello 后才可触发 Host attachment；握手失败不能回退成未认证 attachment。 |
| Desktop 出站 PeerConnection | 当前 Window Host paired connection owner（与 `windowRemoteConnectionRegistry` 逻辑连接代次一致） | 不另在 Renderer 保存已接受 PeerConnection；PeerConnection 关闭、Host dispose、目标移除或 generation 变化时结束本次尝试。 |
| Desktop 入站 offer/answer | `pairedDeviceService` 生命周期内的 `paired-device-p2p` owner | 只保存当前 pending negotiation；按 peer deviceId + negotiationId 去重；固定 5 秒 deadline 持续到设备签名 hello 成功；完成、撤销或进程退出即清除。响应方不消费协商结果 Promise（入站流经 `onIncomingStream` 交给 acceptor），失败只做内部清理，不得向进程泄漏 `unhandledRejection`。 |
| Android 出站 P2P attempt | Dart `DevicePeerTransport` / 当前 session page transport owner | 不在 WebView/Zustand/settings 另存已连接状态；peer close / session 结束取消 attempt。 |
| 信令路由 | Go `device-relay` | 只鉴权并在已配对双方间转发短生命周期信令；不解析 SDP 业务、不保存 candidate/task/session。 |
| STUN 映射查询 | 中枢殿 STUN Binding 服务 | 无用户/配对/会话状态，只返回映射后的源 endpoint；按源 IP 限速，不转发应用数据。 |

Shared 只定义严格的 P2P signaling schema、签名载荷与纯解析；Desktop 与 Dart 分别实现 DataChannel→byte-stream adapter；Go relay 只做 P2P capability/signal 转发与 STUN Binding。

## 3. 建链时序

```text
Initiator Host / Android            Relay (signalling only)             Target Desktop Main
       |                                      |                                    |
       | LAN TCP + signed hello (existing)   |                                    |
       |<-------------- fail/timeout -------->|                                    |
       |                                      |                                    |
       | p2p-init (Ed25519 signed: ids,      |-- route only if target main has -->|
       | negotiationId, nonce, expiry, X25519)|   p2p-v1 capability + currently paired
       |                                      |                                    | verify signature,
       |<-- p2p-accept (signed ephemeral) ----|<-- signed accept ------------------|
       |                                      |                                    |
       | derive ephemeral signalling key (X25519 + HKDF-SHA256 over signed transcript)
       | SDP + ICE candidates are AES-256-GCM protected with strict counters
       |<------------------------------------>|----------------------------------->|
       |                                      |                                    |
       | ICE connectivity checks + DTLS/SCTP reliable ordered DataChannel          |
       |<============================= direct P2P ============================>    |
       | existing paired-device signed hello + existing session AEAD               |
       |<============================= RPC bytes ============================>    |
       |                                      |                                    |
       | ICE failed/deadline; dispose channel and negotiation; open existing relay |
       |<=========================== Relay byte stream =======================>    |
```

1. Initiator tries current LAN TCP first. Only unreachable/transport timeout can advance; a valid `hello-reject` is terminal and **must not** trigger another transport.
2. Initiator sends `p2p-init` over the authenticated relay connection. Relay forwards only when the current target Main is online and advertised `p2p-v1`; otherwise it returns `P2P_UNSUPPORTED` and initiator uses the existing relay stream. Older Main versions never receive an unknown negotiation frame. A relay that does not recognize P2P returns no correlated signal error; the bounded attempt expires and falls back once.
3. `p2p-init` is Ed25519 signed and binds protocol version, source/target deviceId, authenticated relay product namespace and role, random UUID `negotiationId`, 128-bit nonce, issue/expiry time (short bounded lifetime) and initiator ephemeral X25519 public key. Current Fenjue clients use relay namespace `zcode`; source-server `pairedDeviceProductId=fenjue` is checked separately against the local pairing record. Target checks signature against the current paired record, exact IDs/product/role, expiry, one-time nonce and resource budget before allocating a PeerConnection.
4. `p2p-accept` signs the same transcript plus the target ephemeral X25519 public key. Both derive a signalling-only key via X25519 + HKDF-SHA256; all SDP offer/answer, ICE candidate and cancel payloads are AEAD-protected with monotonic counters. The relay sees only routing envelope/session id/traffic size, not candidates or SDP.
5. The DataChannel is reliable and ordered. Its adapter preserves the existing `ByteStream` / Dart `DeviceByteStream` stream contract; message boundaries are internal, outgoing bytes are chunked within a safe size and buffered bytes are bounded/backpressured.
6. Once DataChannel opens, endpoints run the **existing** device-session signed hello and X25519/HKDF/AES-GCM handshake with fresh ephemeral keys. WebRTC DTLS identity alone never authorizes a paired-device attachment.
7. P2P attempt has one fixed deadline (initial design budget: 5 seconds from `p2p-init`). On ICE failure/timeout/channel close before authenticated hello, close all P2P resources and try exactly one existing relay stream. Candidate-budget or SDP-size exhaustion is a retryable connectivity/resource failure and follows the same cleanup + single relay fallback; signature/identity/product/role/revocation/protocol failure remains terminal, never fallback.
8. **周期探测与 P2P 的关系（2026-12-27，README §4「周期探测与切换」）**：控制端在线期间每 5 分钟对可探测承载做只探测不 attach 的 `probe`/`probe-ack` 往返（§4 第 1 条）。P2P 探测复用同一套 `p2p-init`/`p2p-accept` 协商与 DataChannel，DataChannel 打开后发 `probe`、收到 `probe-ack` 即销毁整条协商；延迟口径只计 probe 往返，不含协商与 ICE。**当前连接就在 P2P 上时不重新协商**：每个对端同时只允许一个协商（`paired-device.p2p.peerBusy`），已建立的 P2P 连接持有该对端的协商权；当前 P2P 因此作为「可用、延迟未知」候选，不复用其它物理连接代次的 RTT，也不把未发起的探测算成失败。由此周期探测不能判定当前 P2P 是否僵死；真实活性由已认证会话的心跳证明（README §7.3.1「会话活性由当前会话自己证明」，2026-12-29）：DataChannel 半开时 `readyState` 一直是 open、没有 `close` 事件（4.2.10-a.5 真机：Mac↔550w 的 P2P 在对端换网后静默失活两小时），不能只依赖物理 close；控制端每 10 s 在会话上调 `system.info`，连续 2 次 15 s 无回包即销毁连接走既有重连。目标端的 P2P 入站路径（`handleP2PStream`）与 LAN / relay 共用同一首帧处理，探测帧同样不 attach。

## 4. Wire contract and anti-abuse limits

- Add strict versioned relay control messages for `p2p-capability` and `p2p-signal`. Capability is scoped to the authenticated live `main` connection and cleared on disconnect; it is in-memory, not a persisted device-record guess. Relay routes signaling only when both devices are currently paired, target is online on `main`, target advertises `p2p-v1`, and source/target IDs match the authenticated connection. Old target versions are not sent new P2P frames.
- Every `p2p-init` and `p2p-accept` is signed by its source device. The signature covers protocol version, source/target IDs, role/product, negotiationId, nonce, times and ephemeral public key. Follow-up SDP/ICE/cancel signals are AEAD-protected under the transcript-derived signalling key and monotonic counter.
- Signals are accepted only if public key equals the current paired record, target ID is this device, product/role match, the signal has not expired/replayed, and the current pairing record is still present. Changed pairing record or connection generation invalidates pending negotiation ids.
- Candidate list is ephemeral; all candidates emitted by the ICE implementation are retained up to the explicit budget and are not truncated by interface order. Each endpoint may send up to 128 `a=candidate` lines in one SDP, with an independent 64 KiB UTF-8 SDP limit and the shared 128 KiB base64 signal-payload limit. These bounds cover multi-interface hosts while limiting ICE work and encrypted signal size. Exceeding either SDP budget is a retryable resource/connectivity failure with one relay fallback, not a terminal identity failure. Allow only ICE-generated candidates; no arbitrary user-supplied destinations, no subnet scan, no candidate address persistence.
- STUN Binding service has no user/pair/session state and no TURN allocations; it returns only source mapping, has per-source/global rate limits, and caps one response to 64 bytes (IPv4/IPv6 XOR-MAPPED-ADDRESS). It does not relay app traffic or act as an open proxy.
- Never log SDP, ICE passwords/candidates/IPs, signaling ciphertext, signatures, nonces or key material. Log only peer IDs under existing policy, negotiation state/reason, transport `p2p|relay|lan`, durations and bounded counters.
- Session byte observation is owned by the initiating/controller connection owner, once per physical connection instance. Count authenticated session data bytes at the common application-frame boundary: outgoing bytes after the transport write accepts the frame and before session encryption; incoming bytes after session decryption and before delivery to the RPC/WebView stream. Keep `sentBytes` and `receivedBytes` separate; do not add counters from both endpoints. This is logical session data, not wire bytes or proof of peer receipt. Exclude handshake, probe/probe-ack, control-only frames, P2P signaling and STUN. Emit a bounded cumulative snapshot every hour while the session is alive (`trigger=interval`) and one final summary when the connection closes (`trigger=close`); all entries for the same `connectionId` are cumulative since session start, not additive samples. Counters are memory-only and are not projected to UI or persisted. Log P2P attempt outcome and elapsed time with a bounded reason code; unknown platform error text maps to `connectivityFailure`. Do not log payload content, file names, candidate addresses, SDP, ICE credentials or raw platform error text.

## 5. Threat model

| Threat | Required response |
| --- | --- |
| Relay changes/forges SDP or ICE candidates | Signed init/accept + transcript-bound AEAD; final device hello remains mandatory. |
| Replay of old offer/candidate or delayed callback after revoke/reconnect | Short TTL + nonce replay cache + unique negotiationId + current paired record/connection-generation checks; dispose stale PeerConnection. |
| Unpaired peer probes device or asks it to connect arbitrary IPs | Capability only after auth; relay routes only current paired peers; target verifies device signature before allocating ICE state. |
| Candidate reflection/UDP abuse | No arbitrary-target probes; only ICE checks to authenticated candidates; bounded candidates, per-source/global rate limits and small fixed STUN responses. |
| Flooding offers/candidates/PeerConnections | One in-flight negotiation per device pair, size/message/concurrency caps, fixed deadline, deterministic cleanup. |
| Direct channel impersonates a paired device | Existing signed device-session hello after DataChannel setup; no Host attachment before it passes. |
| Downgrade/fallback hides identity error | Fallback only for connectivity errors. Signature, identity, product, role, revocation and `hello-reject` are terminal. Relay path uses same handshake/AEAD. |
| Unauthorized P2P after removal/re-pair | Recheck current paired record at init and before attachment; invalidate all negotiations on revoke/record-generation change. |
| STUN abuse | Binding-only, no state/allocation, fixed response size, rate limit; it cannot carry session traffic. |

## 6. Compatibility and product behavior

- New transport display value `p2p` appears only after authenticated device-session hello succeeds; it is runtime projection only, not saved device configuration or identity.
- New client → old target: target Main does not advertise `p2p-v1`; client skips ICE and uses the existing relay. Old clients continue LAN→relay unchanged.
- New target → old initiator: no P2P capability is advertised by the old initiator; the target continues existing acceptor/relay behavior.
- Removing or re-pairing a device cancels active negotiation; same deviceId with a replaced pairing record is a new authorization generation and cannot inherit the old attempt.
- Desktop continues `desktop-continuous`; Android continues `web-remote-replayable`. No queue, snapshot, task owner or RPC semantics change.

## 7. Verification matrix

| Scenario | Required assertion |
| --- | --- |
| Desktop ↔ Desktop P2P success | P2P transport shown only after signed session hello; bidirectional RPC works; no relay data stream carries payload. |
| Android → Desktop P2P success | Same v2 mobile Host attachment and replayable recovery; task send/ACK semantics unchanged. |
| UDP blocked / symmetric NAT / ICE failure | Deadline is enforced; PeerConnection closed; exactly one relay fallback; no unbounded delay. |
| Tampered signature, wrong device/product/role, replayed/expired nonce, stale generation after revoke | Terminal reject; no attachment, no fallback, no pairing mutation. |
| Multi-interface desktop/Android (including at least 9 ICE candidates) | Keep all emitted candidates up to 128; no interface-order truncation; P2P can establish across usable networks. |
| Candidate flood/oversized SDP/parallel attempts | 129th candidate or SDP >64 KiB is a bounded connectivity/resource failure, resources are cleaned up and one relay fallback occurs; identity/signature/protocol failures remain terminal. |
| Cancel/close/Host dispose/process stop/replacement | ICE timers, UDP sockets, PeerConnection, DataChannels and signal flight all released; late callback cannot replace a newer owner. |
| Mixed versions | Old peers continue LAN/relay and never receive unsupported P2P control frames. |
| Real public NAT | Two independent networks record ICE selected pair and relay fallback. Unit/local E2E is not claimed as public NAT proof. |
| Session byte observation | Initiating owner logs a cumulative snapshot every hour while the session is alive (`trigger=interval`) and one final close summary (`trigger=close`) per physical connection instance with transport, sent/received session data bytes and duration; a transport switch creates a separate connectionId and summary; entries for the same connectionId are cumulative, not additive; no peer-side double counting or sensitive ICE/payload fields. |

## 8. Dependency and deployment boundary

- Approved and added dependencies: Desktop Host Node `werift@0.29.4` (MIT, Node >=22; Electron 44 embeds Node 24.21), Android `flutter_webrtc@1.8.0` (MIT, Android DataChannel; current APK minSdk 24, plugin minimum 23). Android uses the existing AGP 9.0.1 / Kotlin 2.3.20 / Gradle 9.1.0 toolchain; `flutter analyze` is clean.
- Self-hosted STUN Binding support is implemented in the Go relay with no new Go dependency. Clients derive `stun:<relay-host>:3480`. 3480 is a deployment convention chosen 2026-12-28 (production relay listens `RELAY_STUN_LISTEN=0.0.0.0:3480`); any port works in principle, but the desktop `SELF_HOSTED_STUN_PORT`, Android `_stunUrl` and relay env must stay in sync. 生产部署已完成，验证记录见[配对设备 README](./README.md) §8。Until deployed, ICE may fail and existing relay remains functional.
- No third-party STUN endpoint, no TURN server.

## 9. Non-goals

- No task/session data migration, P2P-specific business store or separate Host/Agent.
- No coupling to WireGuard, no public third-party STUN, no TURN deployment.
- No custom reliable-UDP transport; DataChannel adapter must preserve existing stream contract.
- No relaxation of paired-device signatures, product/role checks, AEAD counter replay protection or terminal `hello-reject` behavior.
