# paired-device-p2p

意图：为 Desktop Main 与 Host 提供同一套 Node WebRTC、P2P 信令密钥协商与 `ByteStream` 适配。控制端与目标端各自持有一次性 X25519 私钥；目标 Main 只把成功打开的 DataChannel 交给既有 paired-device acceptor。每个 Main/Host 服务实例唯一拥有自己的 negotiation map；此模块不持有配对目录、relay WebSocket、Host attachment 或重连状态。

不变量：

- X25519 私钥只存在于创建它的进程内存；信令密钥按协商 ID、relay product namespace、设备方向和随机 nonce 派生，发送与接收密钥分离；当前 Fenjue relay namespace 为 `zcode`，pairing record 的 source-server `productId` 单独校验。
- 所有 SDP、ICE candidate 与 cancel 均用 AES-256-GCM 加密；计数器严格递增且乱序、重放、签名失败都终止协商。
- DataChannel 必须 reliable + ordered；适配器按有界队列切成小块再送入既有 session frame decoder，内存超限关闭当前连接。
- STUN URL 只能来自同一自托管 relay 主机；不配置第三方、TURN 或任意候选地址。模块不打开监听端口。
- Desktop Host 在 `connectPairedDevice` 中选择承载；Main 的协商生命周期由 `pairedDeviceService` 创建的服务实例持有。固定 5 秒期限从 init 开始，Host 与 acceptor 都只能在原有设备签名 hello 成功后调用 `markAuthenticated` 清除期限；session AEAD 仍由现有会话代码唯一完成。

独立用途可创建独立服务实例，注入信令验证与有界 channel adapter，并决定入站是否能分配协商。该实例继续复用 peer/negotiation 所有权、ICE 和协商超时，建立后保留 abort、ICE failure 和认证 cancel。普通会话使用默认 v1 adapter。上传 adapter 可以在创建 PeerConnection 前提供已验证的本地 IPv4，P2P 层只将该地址交给 werift 绑定 UDP socket，并在异步取地址结束后重新核对协商是否仍活跃。配对撤销由 Main/Host 通知各实例关闭对应 peer。

交集：模块只依赖 `@zcode/shared/paired-devices` 的严格信令合同与 `werift`；Host/Main 通过其既有配对设备适配层注入 identities、relay 信令和生命周期回调。详细时序与失败边界见 [P2P 安全规格](../../../../../../docs/paired-devices/p2p-nat-traversal.md)。
