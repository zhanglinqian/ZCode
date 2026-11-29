# paired-devices

一页以内。只写类型与测试表达不了的三样：模块存在的意图、不变量、与其它模块的交集在哪个 hook 点处理。

意图：定义「配对设备」这一新远程来源的共享 wire——设备身份、配对码、中枢殿中继消息、端到端会话帧，
以及 `remote:device:<deviceId>:<path>` workspace identity 的构造与解析（落在 `remote-workspace-identity.ts`）。

不变量：

- 私钥永不进入本模块的任何 schema；这里只有公钥、设备 ID、短期配对码和密文。
- 中继消息里的 `payload` 对中继不透明；任何明文 RPC 帧不得出现在 `relayClientMessage` / `relayServerMessage`。
- 配对码短时、单次；配对关系建立后认证只依赖设备公钥。
- 设备↔设备的 workspace 身份一律经 `buildPairedDeviceWorkspaceIdentity` 构造、`parseRemoteWorkspaceIdentity` 解析。

交集：

- `shared/src/validation.ts` 的 `windowHostAttachmentScopeSchema`：新增 `{kind:"paired-device"}`，目标端 Host 据此拒绝凭据恢复类能力。
- `shared/src/remote-workspace-identity.ts`：身份种类新增 `device`；远程身份判定（`isRemoteWorkspaceIdentity`）随之覆盖配对设备。
- `services` 的 `SourceServerWorkspaceIdentityMapper`：配对 attachment 使用非对称映射（见 docs/paired-devices），不复用其整串替换。
