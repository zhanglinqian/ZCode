# Fen Jue 发布服务

`production/` 是已部署的实现：Go 发布服务、`cmd/fenjue-release` 上传客户端，以及 `production/deploy/` 下的 socket 单元、服务单元、nginx 站点模板与配置示例。接口与部署顺序见 [发布方案](../../documents/方案设计/FenJue内网HTTPS发布方案.md)。

本目录下的 `*.mjs`、`deploy/` 是 2026-12-05 凌晨的 Node 原型，仅用于方案对照，**未部署、不再维护**：其中 `server.mjs`、`cli.mjs` 的分片与 zstd 差分协议、`deploy/` 下启动 `server.mjs` 的单元与打包脚本都不对应线上实现。差分上传本期不做。原型文件暂不删除，清理需单独确认。

测试在 `production/` 目录运行 `go test ./...`。

## 受管直连上传（staging 验证中）

完整合同见[发布器迁移与 P2P 上传提速方案](../../documents/方案设计/焚诀发布器迁移与P2P上传提速方案.md) §3–§5。客户端只有 `/upload` PUT 使用本机固定 authority 的受管 CONNECT，控制面和 `/status` 使用独立直连 transport。TLS 校验、客户端证书与平台权限以现有 publisher 合同为准。CLI 在当前 Host 确认连接性故障且租约有效后，以 `/status` 返回的持久 offset 续传。Host 以 run ID 与既有 capability 确认当前租约。CLI 在查询前后校验描述符身份不变，接受期间合法的 epoch/deadline 续期。描述符替换身份、代次回退、过期或撤销时终止。授权失败、租约撤销、无法联系当前 Host 和用户取消终止运行。各平台执行端共享绝对截止时间；seal/promote 响应不确定时通过持久 intent 离线对账。上线前用隔离 staging 数据实测各平台同一文件的 WireGuard/P2P 对照、摘要、取消与崩溃恢复。

服务器启动规格为 `publisher [-fail-if-pending] [-require-store] CONFIG SOCKET`。严格模式在接管 listener 前检查 Root 下的 `pending-switch.json` 和 `pending-seal.json`，发现文件或无法确认其状态即退出；运行期间发现挂起 intent 或 Store 操作超时、取消时，拒绝后续写入并允许 `/status` 查询。兼容启动沿用有界的 switch 自动恢复。Store 操作继承调用方取消信号，stage/promote/rollback 和 Recover 共用各自的 2 分钟预算，seal 使用 35 分钟预算，S3 响应头等待上限为 30 秒。

`-require-store`（默认 false）只影响启动：配置里 `Store.Endpoint` 为空（或没有 `Store` 段）时拒绝启动，用于迁移/生产实例的非秘密配置复核；默认 false 保持本地目录行为不变。只要配置了 Store，启动日志都会打印一行 `store endpoint=… bucket=… prefix=… region=…` 概况，内容来自 `StoreConfig.Summary()`：只含 endpoint（去掉 URL 里的 userinfo）、bucket、prefix、region，绝不包含 AccessKey/SecretKey。离线 `reconcile` 不受该参数影响，由各动作自行要求 Store。

### 离线对账 `publisher reconcile`

```text
publisher reconcile -kind switch|seal [-action resume|abort] CONFIG
```

只能在原 owner 已停止 listener 后于本机执行，进程不创建 socket；`-action` 缺省为 `resume`。Root 是 `pending-switch.json`、`pending-seal.json`、审计与本地冻结目录的唯一所有者，RustFS 是制品、`.sealed.json` 与 `current/` 入口的唯一所有者；对账只在这两者之间读取/写入，不碰上传 offset。目标 intent 不存在时幂等成功（exit 0）。所有 Store 调用都收到同一有界 context：switch resume/abort 与 seal abort 全程 ≤2 分钟，seal abort 内每次 Delete 再限 ≤30 秒；seal resume 沿用 35 分钟（可能补传制品）。`-fail-if-pending` 的启动门禁与运行时 `mutationBlocked` 不因对账失败而放宽：只要 intent 仍在，service 继续拒绝 mutate。

| kind / action | 判定 | 动作 | 拒绝条件（不改任何对象、保留 intent、非零退出） |
| --- | --- | --- | --- |
| `switch` / `resume` | 重读 current 入口对象摘要：等于 intent 的目标摘要 → 已提交；等于 `Expected`（previous）→ 未提交 | 已提交：Store 模式先按 intent 格式核对封存证据，再写审计、删 intent。未提交时核验后重跑切换 | current 读失败；摘要既非目标也非 previous（冲突）；目标版本 marker 缺失/不匹配/读失败；intent 不可解析或目标非法 |
| `switch` / `abort` | 同上判定 | 未提交：只写审计、删 intent；已提交：读取 `Root/switch-previous/<Expected>` 校验摘要后写回 current，Android 另需 `current/<platform>/signatures/<Expected>.sig` 存在，回读核对后写审计、删 intent | `Expected` 为空（无法区分"无 previous"与"字段缺失"）；previous 记录缺失或摘要不符；sidecar 缺失；写入/回读失败；其余同 resume |
| `seal` / `resume` | 见下文「严格模式的 seal」 | 只接受相同 manifestId；补传缺失对象；全部匹配后写 marker、清 journal 与冻结目录 | marker/任一对象不匹配；journal 被改；同时存在 `pending-switch.json`（先对账 switch） |
| `seal` / `abort` | 先 bounded HEAD marker，必须明确不存在 | 以签名 manifest 重新生成的 deterministic keys 逐个 Delete（不信任 journal 里的键），再次 HEAD 确认 marker 与全部对象不存在后写审计、删 journal 与本地冻结目录 | marker 存在（已封存版本不可删）；marker 或对象 HEAD 失败；任一 Delete 失败/超时（已删部分不回滚，保留 journal 重跑）；journal 验签/清单不符；同时存在 `pending-switch.json` |

审计记录写入 `Root/audit/<sha256>.json`，按内容寻址，重跑幂等；switch resume 的审计与在线 promote 写的 `transition` 记录相同，两种 abort 另写带 `action:"abort"` 的记录。

严格模式（`-fail-if-pending`）配置 Store 时，在线 `promote` 和 `rollback` 在写 intent 或入口前重验发布清单原文与签名，生成与严格 seal 相同的 canonical inventory。`pending-switch.json` 由 Root 持久化，保存 `verificationVersion`、`ManifestID`、`filesDigest`、清单原文和完整签名。对账或 `Recover()` 处理此格式时按当前配置重验签名和清单身份，比对 `.sealed.json` 的完整身份与两个摘要，再用 HEAD 长度和流式 SHA-256 核验所有清单对象。入口清单和 Android 签名旁路使用已核验的字节写入，单个控制文件限 1 MiB。若 current 已提交，Android 的 current 签名旁路也必须与签名清单匹配，随后才补审计、清 intent。全部 Store 检查和写入共享 2 分钟预算。

新格式的证据缺失、摘要冲突、marker 不匹配、对象缺损或读失败都拒绝切换。已有新格式 intent 保留用于人工对账。已有旧格式 intent（包括仅保存 `ManifestID` 的记录）沿用原兼容路径，非严格在线切换和本地目录模式沿用原行为。历史版本若缺少严格 seal 的 `filesDigest`，严格模式拒绝切换。`abort` 恢复 previous 的规则沿用上表，切换前的 current 内容按摘要保存到 `Root/switch-previous/<Expected>`。

严格模式回归覆盖首次切换、提交前重放、已提交仅补审计，以及坏签名、intent/marker 摘要冲突、缺件、制品或 Android 旁路内容错误和读取失败，检查拒绝时没有 Store 写入且保留已有 intent。

验收场景（均由 `production/` 下的 Go 测试覆盖）：已提交幂等完成且不产生 Store 写入；未提交安全重试；current 冲突/读失败/marker 缺失时不写不删且 intent 保留、`-fail-if-pending` 启动仍被拒；abort 未提交只清 intent、已提交恢复 previous 且 sidecar 门禁生效、previous 缺失/损坏/`Expected` 为空时拒绝；seal abort 在 marker 存在、HEAD 失败、Delete 失败、对象仍存在、journal 被改时均不删或保留 journal；所有对账 Store 调用带 ≤2 分钟 deadline。

### 非严格模式 seal 的失败清理

非严格模式（未加 `-fail-if-pending`）的 seal 不写 journal，沿用「marker 最后写入 + 失败清理已上传对象」。清理只在失败**确定未被远端提交**时执行：本地文件读取失败、请求尚未完整发出（`httptrace.WroteRequest` 未成功）、远端 4xx 拒绝（408 除外）与 404。请求完整发出后的任何失败——EOF/reset、响应丢失、5xx（含代理 502/504）、408、超时、取消——以及非 `s3Store` 实现返回的未知错误，一律视为不确定，不 Delete；残留对象位于没有 marker 的版本目录下，按既有规则视为未封存，下次 seal 直接覆盖。此前的实现把所有非超时错误都当作可清理，会在响应丢失时删除可能已提交的对象，现已按上述规则收紧。

严格模式的 seal 会先写 `pending-seal.json`，其中包含签名 manifest 原文、签名、产品、版本、平台、通道、对象清单和 filesDigest。任一 PUT 出错、超时或取消后不在线删除对象，服务进入 recovery-required。停止 listener 后执行 `publisher reconcile -kind seal CONFIG`：按 HEAD 长度和流式 SHA-256 逐项核对，只有对象明确不存在才补传；marker 或任一对象不匹配时保留 intent 并停止。安全完成后才移除 intent 和本地冻结目录。放弃该候选时执行 `publisher reconcile -kind seal -action abort CONFIG`，规则见上表。

对象存储（RustFS）配置与部署说明见 [production/deploy/object-store.md](production/deploy/object-store.md)；`production/deploy/config.example.json` 已包含 `Store` 段示例。

### 隔离 staging 入口

用独立测试 CA、Root、对象桶或前缀和 IAM 身份启动 `publisher -require-store -fail-if-pending`。服务仅接收独立 Unix socket。实例化 [staging-upload.conf.in](production/deploy/staging-upload.conf.in) 时，将 `@WG_IPV4@`、`@TEST_TLS_DIR@`、`@TEST_SOCKET@` 分别换成测试目标的 WireGuard 地址、测试证书目录和测试 socket 绝对路径。服务证书须含 WireGuard 地址的 IP SAN。两个 TLS 监听都校验客户端证书，nginx 覆盖身份头，`/seal` 的读取超时覆盖 35 分钟的服务端预算。

上线 staging 前用 `nginx -t` 检查模板，确认只监听指定 WireGuard 地址和 loopback。握手后用合法证书核对 `/status`，再用权限不匹配的测试证书及自带身份头确认请求仍被拒绝。
