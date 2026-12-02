# 手机自建中继 TLS 运维规格

状态：2026-12-02，公网TLS/WSS与Android模拟器到Mac的中继业务、在线撤销均已验收。

## 目标与边界

Android使用可信WSS连接自建配对中继。沿用现有Go中继、公钥与配对目录，不保存任务业务状态。
现有HTTP安装包与旧桌面WS入口保持兼容；新增443入口只提供`/paired-relay/`。
源码与部署状态分开：实际IP、证书私钥和ACME账号只在服务器，不写入仓库。

## IP证书路线

Let's Encrypt已支持IP证书。Certbot至少5.4，使用webroot与shortlived profile；证书约160小时。
先用隔离staging目录完成HTTP-01验证，再申请生产证书。不得把staging、自签证书或忽略证书校验用于正式App。
依据：[官方Certbot说明](https://letsencrypt.org/2026/03/11/shorter-certs-certbot.html)。

## 状态所有者及顺序

```mermaid
sequenceDiagram
  participant C as Certbot
  participant N as nginx
  participant A as Let's Encrypt
  participant R as 已有Go中继
  C->>N: webroot写HTTP-01挑战文件
  A->>N: 经80读取挑战
  A-->>C: 签发证书，私钥留服务器
  C->>N: 校验证书与nginx配置后重载
  Note over C,N: systemd timer每天两次检查续期；成功后才执行deploy hook
  N->>R: 443 /paired-relay/ WebSocket升级与密文转发
```

独立路径：venv `/opt/fenjue-certbot`；生产ACME `/etc/fenjue-relay-acme`；
staging ACME `/etc/fenjue-relay-acme-staging`；HTTP挑战root `/var/lib/fenjue-relay-acme-http`。
证书名`fenjue-relay-ip`，不把具体IP写入nginx证书路径。

## 变更与回滚

1. 服务器本地备份当前nginx配置；安装独立Certbot venv，不覆盖系统Python。
2. 在现有80站点新增`/.well-known/acme-challenge/`专用webroot，`nginx -t`后reload。
3. 从外部验证挑战可读；staging与production分别签发，目录互不污染。
4. 新增443站点：TLS1.2/1.3、真实证书链；WebSocket升级、禁缓冲及存活超时，转发已有Go中继。
5. 配置systemd续期timer与deploy hook；hook先`nginx -t`再reload。不得因未续期成功触发reload。
6. 验证公网证书SAN/信任链、WSS升级、真实Android配对/加密会话、重连与撤销。

每阶段失败保留日志与备份，不删除历史发布目录或中继state。443配置失败时恢复该配置并reload；
保留原80服务。证书与续期配置只有公网验证通过后才作为交付完成项。

## 验收清单

- 外部客户端默认信任链校验通过，IP SAN匹配，不使用`-k`/badCertificateCallback。
- ACME renewal dry-run成功；timer启用，下一次触发可见；deploy hook可检查/重载nginx。
- HTTP发布入口仍可达；公网WSS实际升级到Go中继。
- Android走中继而非LAN：设备鉴权、桌面批准、v2加密握手、任务操作和恢复。
- 更新App默认中继需在服务器验收之后；桌面已有用户覆盖配置不自动覆写。

## 手机撤销投递规则

手机仅持host角色，不提供main入站监听。Go中继撤销配对后，必须向目标当前main和host角色都发送revoked，
再关闭关联stream；不能只通知main而使手机把stream-close误当网络故障。无关设备及其流保持不变。
配对持久化先失效，角色通知不创建另一份业务状态。回归覆盖host-only与main+host，以及通知先于流关闭。

## 本次部署证据

- Certbot 5.10独立venv；staging与正式签发通过。正式证书有效期至2026-12-08，私钥未离开服务器。
- 公网HTTPS默认信任链校验通过；Node WebSocket在未关闭TLS校验的情况下成功升级WSS。
- `fenjue-relay-cert-renew.timer`已启用，每天两次检查；renew dry-run及nginx deploy hook通过。
- 中继Go全部回归（含race）通过；部署文件sha256为`943978b61924d423a69361cb045bfc1338ecb604af401ed20858eb5e88de6166`。
- 旧二进制已在服务器保留备份；切换后健康检查恢复，原有在线连接重新接回。原HTTP与新HTTPS健康检查均通过。
- Android强制中继业务E2E通过（217秒）：配对目录无LAN入口，恢复、新建任务、真实Host/CLI发送与审批通过，合成模型上游4条请求均HTTP200。
- Android WSS在线撤销E2E通过（75秒）：host-only手机收到撤销并清理设备目录；Go中继main+host投递回归与race检查通过。
- 恢复过程中发现首启探测把ConnectionClosed误当迁移失败；useSettingsSync现仅对自动探测取消保持关闭，WSS重跑验证不再出现遮挡迁移向导。
- 原HTTP更新清单仍HTTP200；实际证据保存在外置盘artifacts/android-wss-task-approval-2026-12-02.log、对应capture与android-wss-revoke-2026-12-02.log。

## 中继验收驱动

使用隔离桌面47319与Android模拟器。驱动显式设置两端WSS地址，等桌面relayOnline后才生成码。
测试码只把LAN路由改为本机不可达端口，保留真实目标身份、一次性令牌、中继码与到期时间；
不得伪造批准或会话数据。手机配对记录必须没有lanEndpoint，证明会话不能落回LAN。
随后复用任务发送/审批与撤销用例，服务端继续真实鉴权、配对、加密转发。
自动批准同时校验本次短时令牌与合成设备名，不能只按显示名允许其他申请。
