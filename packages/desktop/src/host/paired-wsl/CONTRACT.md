# 配对 Windows 的 WSL 项目

窗口 Host 在已认证的配对 attachment 上发现目标机登记的 WSL。目录只投影一跳，目标机负责入口，Source 负责执行。控制端不保存副本、不启动 WSL，也不使用父设备路径映射。

- 以 Source 原身份接入窗口连接注册表。已有本机所有者优先，禁止按路径合并。
- 每个 attachment 独立授权，按成员实例与物理连接换代。旧代请求失败，不转发凭据或配置下发服务。
- 侧栏通过 includePairedWsl 请求投影。旧版目标无投影时仅保留其本机项目。验收见 docs/paired-devices/README.md §3.6。
