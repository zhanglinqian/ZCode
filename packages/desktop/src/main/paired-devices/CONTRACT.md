# desktop-paired-devices

一页以内。只写类型与测试表达不了的三样：模块存在的意图、不变量、与其它模块的交集在哪个 hook 点处理。

意图：桌面 Main 里的配对设备端点——本机设备身份（Ed25519）、端到端会话（X25519 + HKDF + AES-GCM）、
流式帧编解码，以及把入站对端挂到主窗口 Host 的 acceptor。`pairedDeviceService` 在其上组成 Main 侧
完整服务：acceptor 接线与端口回退、长期邀请码、Main 角色的中继客户端、局域网发现、配对码与入站审批，
并向 renderer 注册全部配对 IPC。

不变量：

- 目标端在手机会话（v2）握手完成后立即发送一帧 `paired-device-session-endpoints`（当前非回环 IPv4 与监听端口），只在 AEAD 通道内、不进入 Host/Web 业务；桌面对桌面会话不发。入站 `peer attached` 日志必须带 `transport=lan|p2p|relay`。

- 私钥只存在于 Main 进程与系统凭据密文里；任何日志、IPC、wire 都不出现私钥或会话密钥。
- 长期邀请码由 Main 通过系统凭据唯一持有；acceptor 只校验该邀请码，不缓存第二份真相。刷新时轮换凭据并更新新展示码。
- acceptor 只做传输、认证、解密和端口转发，不读取或持有 task/session/workspace 状态（根 AGENTS「Main 不承载业务状态」）。
- 对端必须先通过设备签名握手，才会向 Host 请求 attachment；握手失败只关闭该连接，不影响其它连接与 Host。握手阶段（尚未接入）的失败若属于七类「重试结果恒定」的拒绝（未配对、已撤销、产品不符、签名无效、身份不符、格式错、协议不支持），先回一帧 `hello-reject{reason}` 再半关闭，让发起端能按永久错误停止重试（方案 §8.4 D1）；拒绝帧的 schema 来自 `@zcode/shared/paired-devices`，不签名——它只让对端放弃，不赋予任何权限，绝不能因它改变信任状态。目标 Host 不可用等内部错误不回传原因，仍直接关流。
- 对端接入（桌面 v1 与手机 v2 都算）对外触发 `onPeerAttached`，已接入的连接关闭触发 `onPeerDetached`；握手阶段失败的连接两者都不触发。`listPeers()` 是当前已接入对端的原地快照。acceptor 是入站在线状态的唯一所有者，界面只读快照、不自存连接状态。
- 桌面 v1 按 `deviceId` 隔离并发，不设设备数量上限；不同设备各自独立持有 Host attachment 互不干扰，仅同一 `deviceId` 的新连接就绪后替换其旧连接（`superseded`）。手机 v2 集合独立调度受限 Web attachment，与桌面连接互不占用槽位。
- 配对服务是 Main 进程内 acceptor、监听端口、局域网发现、中继客户端与邀请码的唯一所有者；入口只持有服务句柄。模块内部文件直接相互导入，不经 `index.ts`，后者只对模块外导出。

交集：

- `packages/desktop/src/main/index.ts`：构造配对服务（注入 logger、主窗口 Host 的定位方式与手机 v2 会话回调），调用 `mount()`，在 `will-quit` 调用 `dispose()`。
- 手机 v2 入站会话依赖入口的手机会话管理，留在入口实现并经 `onMobileSession` 注入；本模块不持有它。
- `packages/desktop/src/host/index.ts` 的 `AttachServicePort`：scope `{kind:"paired-device"}` 的唯一消费点。
- 出站连接的承载（`lan` / `p2p` / `relay`）由 `packages/desktop/src/host/pairedDeviceConnection.ts` 在成功分支带出（`ServerRemoteConnection.transport`），只用于设备列表的展示投影（docs/paired-devices §7.1「连接方式的展示」）；本模块的入站 `transport` 仍只进 `peer attached` 日志，不上界面。
- `@zcode/shared/paired-devices`：wire schema 的唯一来源，本模块不自行定义消息形状（会话 hello、拒绝帧、配对帧、中继消息都在那里）。「目标端错误 → 可回传的拒绝原因」的映射（`helloRejectReasonForError`）也在那里，按错误码整串相等匹配；本模块只负责在 `fail()` 里调用它。
