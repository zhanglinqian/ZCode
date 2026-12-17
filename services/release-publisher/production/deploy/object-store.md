# 发布服务：对象存储（RustFS）配置与部署说明

> 对应焚诀独立并存方案 §4.6b。`Store` 段配置后，发布服务的 `seal` 与 `promote`/`rollback`
> 改为写对象存储；不配置（缺少 `Store` 或 `Endpoint` 为空）时保持原有本地目录行为。
>
> **状态（2026-12-16）：已上线。** 桶 `fenjue-dist` 已建（匿名只读策略）、nginx 80 已切
> `proxy_pass`、18G 历史（286 对象）已迁移且哈希全等校验通过、写侧 `stage→upload→seal`
> dry-run 端到端通过。切换记录见并存方案 §9.7。当前发布服务凭据暂用 RustFS 容器 root key，
> 独立凭据待建；中枢殿 `/var/www/fenjue-releases` 保留只读作为回退。

## config.json 的 `Store` 段

```json
"Store": {
  "Endpoint": "http://192.168.60.174:9000",
  "Bucket": "fenjue-dist",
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
| `Bucket` | 发版桶（`fenjue-dist`，同时承载稳定版与预览版；桶根与公网 URL 根一一对应） |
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
        RustFS 192.168.60.174:9000（桶 fenjue-dist；匿名只读策略，仅 s3:GetObject）
            ▲
            │ nginx proxy_pass（公网入口 47.93.185.158；清单 URL 不变；不做 S3 签名）
```

中枢殿需要持久化的网络配置（方案 §4.6b「网络路径」，当前仅在验证时临时生效过）：

1. 中枢殿 `wg0.conf`：行渊 `[Peer]` 的 `AllowedIPs` 增加 `192.168.60.0/24`，`PostUp` 加
   `ip route add 192.168.60.0/24 via 10.9.0.6 dev wg0`，随后 `wg syncconf wg0 <(wg-quick strip wg0)` 热加载。
2. 行渊：nftables `postrouting` 对 `10.9.0.0/24 → 192.168.60.0/24` 做 masquerade（`ip_forward=1` 已满足），并持久化。

## nginx 入口：桶匿名只读 + 直接 proxy_pass（D17，2026-12-15 实测）

**决策**：不做 S3 签名（不引入签名 sidecar，也不引入 nginx 第三方模块）。桶设匿名只读策略，nginx 直接
`proxy_pass` 到 RustFS。理由：桶内内容本来就经 nginx 公开发布，RustFS 端点只在 WG/行渊内网可达，
签名不带来额外机密性；写入仍需凭据，清单与安装包的完整性由 Ed25519 验签端到端保证。

### 桶策略

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "PublicReadObjects",
      "Effect": "Allow",
      "Principal": "*",
      "Action": ["s3:GetObject"],
      "Resource": ["arn:aws:s3:::fenjue-dist/*"]
    }
  ]
}
```

```sh
# 凭据只在本机使用；--aws-sigv4 的参数是 aws:amz:<region>:<service>，凭据用 -u 传
curl -sS --aws-sigv4 "aws:amz:us-east-1:s3" -u "$AK:$SK" \
  -X PUT --data-binary @policy.json "http://192.168.60.174:9000/fenjue-dist?policy"
```

### nginx 配置

`/etc/nginx/snippets/fenjue-store-proxy.conf`（各 location 共用）：

```nginx
proxy_http_version 1.1;
proxy_set_header Connection "";
proxy_set_header Host 192.168.60.174:9000;
# 旧客户端的清单请求带登录 Bearer 与 X-* 业务头（官方 API 形态）；S3 网关见非 SigV4 的
# Authorization 即 400（2026-12-17 实测：切对象存储后 4.2.1 更新检查失败）。转发前清空，
# 已装旧版的客户端不升级也能恢复。客户端 4.2.2 起对固定清单不再发这些头。
proxy_set_header Authorization "";
proxy_set_header X-Platform "";
proxy_set_header X-Release-Channel "";
proxy_set_header X-Device-Mid "";
proxy_buffering off;          # 不能整块缓冲，否则 blockmap 差分与 Android 分块退化
proxy_read_timeout 300s;
proxy_intercept_errors off;   # 304/404/206 原样透传
gzip off;                     # 清单与安装包不做压缩，保持 Content-Length/Range 语义
```

> `proxy_pass` 带 URI 时 `location` 前缀会被替换：`location ^~ /current/` 必须写
> `proxy_pass http://192.168.60.174:9000/fenjue-dist/current/;`（2026-12-16 切换时踩过，`current/` 被吞成 404）。

站点配置（注意 `proxy_pass` 末尾的 `/`，否则路径会粘成 `/fenjue-dist<uri>`）：

```nginx
location ^~ /current/ {
    proxy_pass http://192.168.60.174:9000/fenjue-dist/;
    include /etc/nginx/snippets/fenjue-store-proxy.conf;
    add_header Cache-Control "no-cache" always;
}
location ^~ /current-preview/ {
    proxy_pass http://192.168.60.174:9000/fenjue-dist/;
    include /etc/nginx/snippets/fenjue-store-proxy.conf;
    add_header Cache-Control "no-cache" always;
}
location / {
    proxy_pass http://192.168.60.174:9000/fenjue-dist/;
    include /etc/nginx/snippets/fenjue-store-proxy.conf;
    add_header Cache-Control "public, max-age=31536000, immutable" always;
}
```

`Range` / `If-Range` / `If-None-Match` / `If-Modified-Since` 由 nginx 默认透传，无需 `proxy_set_header`；
响应侧 `Accept-Ranges` / `Content-Range` / `ETag` / `Last-Modified` / `Content-Length` 同样默认透传。
发布服务上传时只设 `Content-Type`、不带 `Cache-Control`，缓存头由 nginx 单独加，不会重复。

### 切换前验证（匿名，从 60.x 或中枢殿发起）

```sh
B=http://192.168.60.174:9000/fenjue-dist
O=$B/<ver>/windows-x64/<安装包>
curl -sS -o /dev/null -w "get=%{http_code}\n" "$O"                          # 200
curl -sS -I "$O" | grep -i -E "accept-ranges|etag|last-modified"           # 三个头都在
curl -sS -H "Range: bytes=0-99" -o /dev/null -w "range=%{http_code}\n" "$O" # 206
curl -sS -o /dev/null -w "list=%{http_code}\n" "$B?list-type=2"             # 403
curl -sS -X PUT --data-binary x -o /dev/null -w "put=%{http_code}\n" "$B/evil.txt" # 403
```

2026-12-15 在 RustFS 1.0.7 的临时桶上实测：GET 200、HEAD 200、Range 206、`If-None-Match` 304、
缺对象 404；列举 403、写入 403、删除 403（测完已删除临时桶）。`PutBucketPolicy` 返回 204，
`Principal` 写 `"*"` 或 `{"AWS":["*"]}` 都被接受。

### 安全边界

- 匿名策略只授予 `s3:GetObject`，不含 `ListBucket` 与任何写操作；写入凭据仍只在发布服务 `config.json`。
- 桶内对象与经 nginx 公开发布的内容相同，不构成额外泄露面。
- **若日后把 9000 端口直接暴露到公网**，必须撤销该策略并改回签名方案（sidecar）——当前方案的前提是端点仅内网可达。

## 部署步骤（首次启用 Store）

1. 在 RustFS 创建桶 `fenjue-dist`（或按 `Store.Bucket` 配置），准备独立凭据（不要复用容器 root key 作为长期方案；当前 RustFS 只有 root key 时先按需配置）。
2. 在中枢殿 `/etc/fenjue-publisher/config.json` 写入 `Store` 段（字段见上），权限 `0640 root:fenjue-publisher`。
3. 重启发布服务：`systemctl restart fenjue-publisher.socket`（socket 激活）或按现网单元重载；`main` 启动时会调用 `ConfigureStore()` 并先执行 `Recover()`。
4. 先验证一次 dry-run 流程：`stage` → `upload` → `seal`（桶内应出现 `<ver>/<platform>/` 与 `.sealed.json`）→ `promote`（`current/<platform>/<entry>` 更新）。
5. 切 nginx 到 `proxy_pass`（桶匿名只读策略，见上节「nginx 入口」）前，先在独立端口验证 Range/ETag/入口清单；历史版本迁移用 rclone 在中枢殿执行（18G 约 11 分钟）。
6. 回退：删除 `Store` 段并恢复 nginx `root /var/www/fenjue-releases`，`nginx -t && reload`。

## 行为与约束

- `seal`：校验冻结候选后逐文件 `PutFile`，全部成功后最后写 `.sealed.json`；中途失败会删除本次已上传对象，候选保留 `.frozen` 可重试。已有 `.sealed.json` 的版本目录不可重封。
- `promote`/`rollback`：从桶读取源入口清单并校验摘要，然后用单键 PUT 覆盖 `current/` 或 `current-preview/` 下的入口清单（S3 单对象 PUT 原子）；Android 先写 `signatures/<digest>.sig` 再切 `latest.json`。意图文件与审计仍在本地 `Root`，`Recover()` 语义不变。
- `/stage`：桶内已有 `.sealed.json` 时返回 409。
- 暂存（`Root`）仍在本地盘；上传分片与容量准入按本地盘计算。
- 验证：`go test ./...` 应在 Linux 环境运行（`capacity_unix.go` 依赖 `syscall.Statfs`）；新增的 `store_test.go` 可用 `go test -run 'TestJoinStoreKey|TestAWSURIEncode|TestS3StoreRoundTrip|TestSealCandidateToStore' .` 单独验证。
