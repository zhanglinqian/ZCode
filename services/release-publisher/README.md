# Fen Jue 发布服务

`production/` 是已部署的实现：Go 发布服务、`cmd/fenjue-release` 上传客户端，以及 `production/deploy/` 下的 socket 单元、服务单元、nginx 站点模板与配置示例。接口与部署顺序见 [发布方案](../../documents/方案设计/FenJue内网HTTPS发布方案.md)。

本目录下的 `*.mjs`、`deploy/` 是 2026-12-05 凌晨的 Node 原型，仅用于方案对照，**未部署、不再维护**：其中 `server.mjs`、`cli.mjs` 的分片与 zstd 差分协议、`deploy/` 下启动 `server.mjs` 的单元与打包脚本都不对应线上实现。差分上传本期不做。原型文件暂不删除，清理需单独确认。

测试在 `production/` 目录运行 `go test ./...`。

对象存储（RustFS）配置与部署说明见 [production/deploy/object-store.md](production/deploy/object-store.md)；`production/deploy/config.example.json` 已包含 `Store` 段示例。
