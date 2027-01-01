#!/bin/sh
# 为指定的 WireGuard 服务器 IP 补签一张发布入口服务端证书，复用本机已有的发布 CA。
# 用途：publisher 迁移到新主机时，新主机需要含自身 IP SAN 的服务端证书；CA 与全部客户端证书不变。
# 用法：issue-server-cert.sh <输出目录> <WireGuard服务器IP>
# 输出：<输出目录>/server.pem server.key client-ca.pem；不改动 ~/.fenjue-release-ca 里的任何文件。
# 回退：删除输出目录即可；旧主机的 server.pem 不受影响。
set -eu
dir=$1; server_ip=$2; [ -n "$dir" ] && [ -n "$server_ip" ] || { echo "usage: $0 <out-dir> <server-ip>" >&2; exit 1; }
ca_dir=${FENJUE_RELEASE_CA_DIR:-"$HOME/.fenjue-release-ca"}
[ -f "$ca_dir/ca.key" ] && [ -f "$ca_dir/ca.pem" ] || { echo "release CA not found in $ca_dir" >&2; exit 1; }
umask 077
mkdir -p "$dir"
[ ! -e "$dir/server.pem" ] || { echo "server.pem already exists in $dir; remove it to reissue" >&2; exit 1; }
cd "$dir"
openssl genpkey -algorithm ed25519 -out server.key
openssl req -new -key server.key -subj "/CN=fenjue-publisher" -out server.csr
printf "subjectAltName=IP:%s\nextendedKeyUsage=serverAuth\n" "$server_ip" > server.ext
openssl x509 -req -in server.csr -CA "$ca_dir/ca.pem" -CAkey "$ca_dir/ca.key" -CAcreateserial \
  -days 825 -extfile server.ext -out server.pem
cp "$ca_dir/ca.pem" client-ca.pem
rm -f server.csr server.ext
chmod 600 server.key server.pem client-ca.pem
echo "issued server certificate for $server_ip:"
openssl x509 -in server.pem -noout -subject -enddate -ext subjectAltName
echo "client CA (verify against builders' -ca):"
openssl x509 -in client-ca.pem -noout -fingerprint -sha256
