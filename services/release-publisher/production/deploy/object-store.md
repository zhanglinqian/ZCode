# 发布服务：对象存储（RustFS）配置与部署说明

> 对应焚诀独立并存方案 §4.6b。`Store` 段配置后，发布服务的 `seal` 与 `promote`/`rollback`
> 改为写对象存储；不配置（缺少 `Store` 或 `Endpoint` 为空）时保持原有本地目录行为。

## config.json 的 `Store` 段

```json
"Store": {
  "Endpoint": "http://192.168.60.174:9000",
  "Bucket": "fenjue-releases",
  "Prefix": "",
  "Region": "us-east-1",
  "AccessKey": "<S3 access key>",
  "SecretKey": "<S3 secret key>",
  "Insecure": true
}
```

| 字段 | 说明 |
| --- | --- |
| `Endpoint` | RustFS S3 API 地址（NAS 内网 `http://192.168.60.174:9000`）；`Empty` 时不启用对象存储 |
| `Bucket` | 发版桶（建议 `fenjue-releases`，桶根与公网 URL 根一一对应） |
| `Prefix` | 可选对象前缀，默认空 |
| `Region` | SigV4 区域，RustFS 可留空/用 `us-east-1` |
| `AccessKey` / `SecretKey` | 访问凭据；**不要提交到仓库**，只放在中枢殿 `/etc/fenjue-publisher/config.json` |
| `Insecure` | 允许 http 端点（内网 RustFS 未启用 TLS 时置 true） |

`config.json` 权限保持 `root:fenjue-publisher 0640`（服务账户可读，含凭据后不可放宽）。
如果只需要本地目录行为，删除 `Store` 段或清空 `Endpoint` 即可回退。

## 拓扑与部署前提

```text
构建机 → 中枢殿发布服务（10.9.0.1:8443，mTLS）
            │ 封存/切换：S3 SigV4 PUT/GET/HEAD → WireGuard → 行渊 → NAS RustFS
            ▼
        RustFS 192.168.60.174:9000（桶 fenjue-releases）
            ▲
            │ nginx proxy_pass（公网入口 47.93.185.158；清单 URL 不变）
```

中枢殿需要持久化的网络配置（方案 §4.6b「网络路径」，当前仅在验证时临时生效过）：

1. 中枢殿 `wg0.conf`：行渊 `[Peer]` 的 `AllowedIPs` 增加 `192.168.60.0/24`，`PostUp` 加
   `ip route add 192.168.60.0/24 via 10.9.0.6 dev wg0`，随后 `wg syncconf wg0 <(wg-quick strip wg0)` 热加载。
2. 行渊：nftables `postrouting` 对 `10.9.0.0/24 → 192.168.60.0/24` 做 masquerade（`ip_forward=1` 已满足），并持久化。

## 部署步骤（首次启用 Store）

1. 在 RustFS 创建桶 `fenjue-releases`（或按 `Store.Bucket` 配置），准备独立凭据（不要复用容器 root key 作为长期方案；当前 RustFS 只有 root key 时先按需配置）。
2. 在中枢殿 `/etc/fenjue-publisher/config.json` 写入 `Store` 段（字段见上），权限 `0640 root:fenjue-publisher`。
3. 重启发布服务：`systemctl restart fenjue-publisher.socket`（socket 激活）或按现网单元重载；`main` 启动时会调用 `ConfigureStore()` 并先执行 `Recover()`。
4. 先验证一次 dry-run 流程：`stage` → `upload` → `seal`（桶内应出现 `<ver>/<platform>/` 与 `.sealed.json`）→ `promote`（`current/<platform>/<entry>` 更新）。
5. 切 nginx 到 `proxy_pass`（按签名 sidecar 或原生模块，见方案 §4.6b）前，先在独立端口验证 Range/ETag/入口清单；历史版本迁移用 rclone 在中枢殿执行（18G 约 11 分钟）。
6. 回退：删除 `Store` 段并恢复 nginx `root /var/www/fenjue-releases`，`nginx -t && reload`。

## 行为与约束

- `seal`：校验冻结候选后逐文件 `PutFile`，全部成功后最后写 `.sealed.json`；中途失败会删除本次已上传对象，候选保留 `.frozen` 可重试。已有 `.sealed.json` 的版本目录不可重封。
- `promote`/`rollback`：从桶读取源入口清单并校验摘要，然后用单键 PUT 覆盖 `current/` 或 `current-preview/` 下的入口清单（S3 单对象 PUT 原子）；Android 先写 `signatures/<digest>.sig` 再切 `latest.json`。意图文件与审计仍在本地 `Root`，`Recover()` 语义不变。
- `/stage`：桶内已有 `.sealed.json` 时返回 409。
- 暂存（`Root`）仍在本地盘；上传分片与容量准入按本地盘计算。
- 验证：`go test ./...` 应在 Linux 环境运行（`capacity_unix.go` 依赖 `syscall.Statfs`）；新增的 `store_test.go` 可用 `go test -run 'TestJoinStoreKey|TestAWSURIEncode|TestS3StoreRoundTrip|TestSealCandidateToStore' .` 单独验证。
