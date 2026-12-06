package publisher

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// 配置示例必须能被入口程序原样解析，否则按模板部署会在启动时失败。
func TestConfigExample(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("deploy", "config.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	var s Service
	// 占位符必须原样填写：公钥与证书序列号缺一处，入口程序就会在启动时拒绝配置。
	if err = json.Unmarshal(raw, &s); err == nil {
		t.Fatal("example config parsed without replacing placeholders")
	}
	// 占位符替换成真实值后，字段类型与授权结构应完整可用。
	fixed := string(raw)
	for _, placeholder := range []string{"<Mac uploader certificate serial>", "<ROG-9 uploader certificate serial>", "<Mac signer certificate serial>", "<operator certificate serial>"} {
		fixed = strings.ReplaceAll(fixed, placeholder, "1001")
	}
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	fixed = strings.ReplaceAll(fixed, "<base64 of the Ed25519 release manifest public key>", base64.StdEncoding.EncodeToString(pub))
	if err = json.Unmarshal([]byte(fixed), &s); err != nil {
		t.Fatal(err)
	}
	if len(s.Key) != ed25519.PublicKeySize || !signable(s.Signers, "windows-x64") || s.Operators["1001"]["promote"] == nil || s.Identities["1001"] == nil {
		t.Fatal("example config does not produce a usable service")
	}
}
