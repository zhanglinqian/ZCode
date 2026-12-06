#!/bin/sh
# 在 Mac 上签发生产 CA 与全部证书；CA 私钥只落在本目录，不上服务器。
# 用法：issue-certs.sh <密钥目录> <WireGuard服务器IP> [服务器IP 已存在时仅补签客户端证书]
# 输出：<密钥目录>/clients.json（各客户端证书序列号，用于生成服务端 config.json）
set -eu
dir=$1; server_ip=$2; [ -n "$dir" ] && [ -n "$server_ip" ] || { echo "usage: $0 <dir> <server-ip>" >&2; exit 1; }
mkdir -p "$dir"; umask 077
cd "$dir"
serial_of() { openssl x509 -in "$1" -noout -serial | cut -d= -f2; }

if [ ! -f ca.pem ]; then
  openssl genpkey -algorithm ed25519 -out ca.key
  openssl req -x509 -new -key ca.key -sha256 -days 3650 -subj "/CN=Fen Jue Release CA" -out ca.pem
  echo "CA created"
else
  echo "CA exists, reusing"
fi

if [ ! -f server.pem ]; then
  openssl genpkey -algorithm ed25519 -out server.key
  openssl req -new -key server.key -subj "/CN=fenjue-publisher" -out server.csr
  printf "subjectAltName=IP:%s\nextendedKeyUsage=serverAuth\n" "$server_ip" > server.ext
  openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 825 \
    -extfile server.ext -out server.pem
else
  echo "server certificate exists, reusing"
fi

issue_client() { # <名称> <CN>
  if [ ! -f "$1.pem" ]; then
    openssl genpkey -algorithm ed25519 -out "$1.key"
    openssl req -new -key "$1.key" -subj "/CN=$2" -out "$1.csr"
    printf "extendedKeyUsage=clientAuth\n" > "$1.ext"
    openssl x509 -req -in "$1.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -days 825 \
      -extfile "$1.ext" -out "$1.pem"
  fi
}
issue_client mac-upload   "fenjue-release mac uploader"
issue_client mac-signer   "fenjue-release mac signer"
issue_client rog9-upload  "fenjue-release rog9 uploader"
issue_client operator     "fenjue-release operator"

# 独立发布密钥：构建机用它签署候选清单，服务端只存公钥（Ed25519 原始公钥取 DER 末 32 字节）。
# manifest-private.pem 需分发到两台构建机（Mac 与 ROG-9）；私钥永不进入本目录之外的备份。
if [ ! -f manifest-private.pem ]; then
  openssl genpkey -algorithm ed25519 -out manifest-private.pem
  openssl pkey -in manifest-private.pem -pubout -outform DER | tail -c 32 | base64 > manifest-public.b64
  echo "release manifest key created; manifest-private.pem goes to BOTH build machines"
fi

# 证书序列号是服务端 config.json 的身份键；OpenSSL 十六进制串不区分大小写，原样写入。
printf '{\n  "macUpload": "%s",\n  "macSigner": "%s",\n  "rog9Upload": "%s",\n  "operator": "%s"\n}\n' \
  "$(serial_of mac-upload.pem)" "$(serial_of mac-signer.pem)" \
  "$(serial_of rog9-upload.pem)" "$(serial_of operator.pem)" > clients.json
echo "wrote clients.json:"
cat clients.json
echo "server certificate files: server.pem server.key"
