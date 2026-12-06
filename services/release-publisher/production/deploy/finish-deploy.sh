#!/bin/sh
# 在中枢殿上完成生产部署的最后一步：写 config、启用 socket、挂 nginx 站点。
# 前置：/opt/fenjue-publisher/publisher 已安装；/etc/fenjue-publisher/tls 下已放入
# ca.pem（客户端 CA）、server.pem、server.key；本脚本第一个参数是 clients.json。
# 回退：rm /etc/nginx/sites-enabled/fenjue-publisher-upload && nginx -s reload
#       && systemctl disable --now fenjue-publisher.socket
set -eu
clients=$1; [ -f "$clients" ] || { echo "usage: $0 <clients.json>" >&2; exit 1; }
cd /etc/fenjue-publisher
key=$(cat tls/manifest-key.b64)   # Ed25519 清单验签公钥，base64 单行
wg_ip=$(hostname -I | tr ' ' '\n' | grep '^10\.9\.0\.' | head -1)
[ -n "$wg_ip" ] || { echo "no WireGuard address found" >&2; exit 1; }

python3 - "$clients" "$key" "$wg_ip" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
cfg = {
  "Root": "/var/lib/fenjue-publisher",
  "Web": "/var/www/fenjue-releases",
  "Key": sys.argv[2],
  "Identities": {c["macUpload"]: ["macos-arm64", "android-arm64"], c["rog9Upload"]: ["windows-x64"]},
  "Signers": {c["macSigner"]: ["windows-x64"]},
  "Operators": {c["operator"]: {"promote": ["macos-arm64", "android-arm64", "windows-x64"],
                                 "rollback": ["macos-arm64", "android-arm64", "windows-x64"]}},
}
open("/etc/fenjue-publisher/config.json", "w").write(json.dumps(cfg, indent=1))
PY
chmod 640 config.json; chown root:fenjue-publisher config.json
# 服务账户要能读到 config（无密钥，仅公钥与序列号）；tls/ 含服务器私钥，保持 700 root。
# 2026-12-06 实测：目录 700 root 会让服务读不到 config（permission denied）。
chmod 755 /etc/fenjue-publisher

# 模板缺失或命名不一致时的自愈：upload.conf.in 随二进制一起安装；nginx 模板引用 client-ca.pem。
[ -f /opt/fenjue-publisher/upload.conf.in ] || { echo "upload.conf.in missing in /opt/fenjue-publisher" >&2; exit 1; }
[ -f tls/client-ca.pem ] || cp tls/ca.pem tls/client-ca.pem

sed "s/@WG_IPV4@/$wg_ip/" /opt/fenjue-publisher/upload.conf.in > /etc/nginx/sites-available/fenjue-publisher-upload
ln -sf /etc/nginx/sites-available/fenjue-publisher-upload /etc/nginx/sites-enabled/fenjue-publisher-upload
nginx -t
systemctl enable --now fenjue-publisher.socket
systemctl reload nginx
systemctl status fenjue-publisher.socket --no-pager | head -5
ss -ltnp | grep 8443 | cut -c1-80
