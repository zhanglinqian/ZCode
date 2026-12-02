# desktop-paired-devices

一页以内。只写类型与测试表达不了的三样：模块存在的意图、不变量、与其它模块的交集在哪个 hook 点处理。

意图：桌面 Main 里的配对设备端点——本机设备身份（Ed25519）、端到端会话（X25519 + HKDF + AES-GCM）、
流式帧编解码，以及把入站对端挂到主窗口 Host 的 acceptor。

不变量：

- 私钥只存在于 Main 进程与系统凭据密文里；任何日志、IPC、wire 都不出现私钥或会话密钥。
- 长期邀请码由 Main 通过系统凭据唯一持有；acceptor 只校验该邀请码，不缓存第二份真相。刷新时轮换凭据并更新新展示码。
- acceptor 只做传输、认证、解密和端口转发，不读取或持有 task/session/workspace 状态（根 AGENTS「Main 不承载业务状态」）。
- 对端必须先通过设备签名握手，才会向 Host 请求 attachment；握手失败只关闭该连接，不影响其它连接与 Host。
- 桌面v1同时只允许一个对等控制端；新v1连接就绪后替换旧连接。手机v2集合独立调度受限Web attachment，不占用v1 active peer。

交集：

- `packages/desktop/src/main/index.ts`：创建并启动 acceptor（构建开关后），向它提供主窗口 Host 的定位方式。
- `packages/desktop/src/host/index.ts` 的 `AttachServicePort`：scope `{kind:"paired-device"}` 的唯一消费点。
- `@zcode/shared/paired-devices`：wire schema 的唯一来源，本模块不自行定义消息形状。
