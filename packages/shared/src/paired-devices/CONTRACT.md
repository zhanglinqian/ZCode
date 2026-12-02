# paired-devices

手机v2认证数据流内的`paired-device-session-revoked`是严格控制对象，不能路由给Host业务。
依靠当前AEAD会话身份与counter认证，不接受明文通知替代。接收方永久结束该配对，不按断网重连。

手机v2 ping/pong同样只在AEAD流内传递，nonce严格为32位hex。Flutter原生加密流拥有存活计时，
Main只应答，不调用Host、不保存心跳业务状态。心跳不会替代Web RPC的ACK、快照或输入对账。

一页以内。只写类型与测试表达不了的三样：模块存在的意图、不变量、与其它模块的交集在哪个 hook 点处理。

意图：定义「配对设备」这一新远程来源的共享 wire——设备身份、配对码、中枢殿中继消息、端到端会话帧，
以及 `remote:device:<deviceId>:<path>` workspace identity 的构造与解析（落在 `remote-workspace-identity.ts`）。

邀请码长期有效并可重复发起申请；只有设备主人手动刷新时轮换。每次申请仍必须由目标设备用户批准。

不变量：

- 私钥永不进入本模块的任何 schema；这里只有公钥、设备 ID、长期可重复的邀请码和密文。
- 中继消息里的 `payload` 对中继不透明；任何明文 RPC 帧不得出现在 `relayClientMessage` / `relayServerMessage`。
- 邀请码在手动刷新前稳定并可重复使用；每次申请都要目标端用户批准，配对关系建立后认证只依赖设备公钥。
- 配对授权随签名公钥持久化：controller用pair/v2签名，旧桌面缺省字段保留原v1签名字节；Main验权后才决定创建手机受限会话或桌面Host attachment。
- 同一公钥的重复配对不能改变角色；角色变更必须先撤销再重新配对。Android v2没有controller记录时拒绝，controller身份走v1时在创建Host attachment前拒绝。
- 设备↔设备的 workspace 身份一律经 `buildPairedDeviceWorkspaceIdentity` 构造、`parseRemoteWorkspaceIdentity` 解析。

交集：

- `shared/src/validation.ts` 的 `windowHostAttachmentScopeSchema`：新增 `{kind:"paired-device"}`，目标端 Host 据此拒绝凭据恢复类能力。
  scope 带两个设备 id：`deviceId` 是对端（控制端），`localDeviceId` 是本机（目标端）。
  workspace identity 的 authority 取**被访问设备**（`paired-device-<localDeviceId>`）——控制端按同一规则派生，
  目标端必须用同一个 id 派生，两端算出的 identity 才一致（2026-11-29 真机：两端各按自己的视角派生，authority 相反）。
- `shared/src/remote-workspace-identity.ts`：身份种类新增 `device`；远程身份判定（`isRemoteWorkspaceIdentity`）随之覆盖配对设备。
- `services` 的 `SourceServerWorkspaceIdentityMapper`：配对 attachment 使用非对称映射（见 docs/paired-devices），不复用其整串替换。

Android 平台声明仅用于设备身份展示；不能据此取得桌面 trusted-host-relay 权限。relay鉴权与配对记录共用平台schema。
