# 发布服务部署模板

将服务端模块与其 yaml 运行依赖安装到 /opt/fenjue-publisher，Node 24.14.0 放在 bin/node。Android 验签使用 apksigner 及其 Java 运行时。将示例配置复制到 /etc/fenjue-publisher/server.json，填写 WireGuard 地址、现行更新站的绝对下载根 URL、独立核对过的证书指纹和公钥。私钥由对应服务账户读取。

为专用账户 fenjue-publisher 准备私有暂存目录和正式发布目录。暂存目录位于下载站根目录之外，权限 0700。两目录须位于同一挂载点，以便封存时原子 rename。用服务账户核验已存在版本目录和各平台 current 的实际访问权限，保留历史文件及原有下载权限。先以隔离目录演练，再启用正式配置。

systemd 模板只启动发布服务。Nginx 仅提供静态下载。切换生产清单和撤销 SSH 凭据分别按发布方案执行。

在仓库根运行 `node services/release-publisher/deploy/package.mjs`，输出目录位于 build/。该目录包含服务端、三端共用的 Node CLI、仓库当前安装的 yaml 依赖及部署模板。Node 运行时按目标机器架构单独安装。产物不含真实证书或配置。
