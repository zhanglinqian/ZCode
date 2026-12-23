package publisher

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// 产品维度改造的兼容性回归：焚诀的键布局和入口路径必须一个字都不变，
// 已装在用户设备上的焚诀客户端固定读 current/<平台>/<入口>，改了就收不到更新。

// keyOf 复现服务端拼接存储键的方式，与 joinStoreKey 保持一致。
func keyOf(parts ...string) string {
	out := ""
	for _, p := range parts {
		if p == "" {
			continue
		}
		if out != "" {
			out += "/"
		}
		out += p
	}
	return out
}

func TestFenjueKeysHaveNoProductPrefix(t *testing.T) {
	// 焚诀的版本目录和入口目录都必须没有产品前缀
	if got := keyOf(productPrefix(defaultProduct), "1.0.20", "android-arm64"); got != "1.0.20/android-arm64" {
		t.Errorf("焚诀版本目录不应带产品前缀，实际 %q", got)
	}
	if got := keyOf(productPrefix(defaultProduct), "current", "android-arm64", "latest.json"); got != "current/android-arm64/latest.json" {
		t.Errorf("焚诀入口路径不应带产品前缀，实际 %q", got)
	}
	// 旧清单不带 product 字段，归一后仍是焚诀，前缀为空
	product, err := productOf("")
	if err != nil || product != defaultProduct {
		t.Fatalf("空 product 应归一为焚诀，实际 %q err=%v", product, err)
	}
	if productPrefix(product) != "" {
		t.Error("旧清单归一后的前缀应为空")
	}
}

func TestOtherProductsGetPrefix(t *testing.T) {
	if got := keyOf(productPrefix("yiyuan"), "1.0.1", "android-arm64"); got != "yiyuan/1.0.1/android-arm64" {
		t.Errorf("一源版本目录应带产品前缀，实际 %q", got)
	}
	if got := keyOf(productPrefix("yiyuan"), "current", "android-arm64", "latest.json"); got != "yiyuan/current/android-arm64/latest.json" {
		t.Errorf("一源入口路径应带产品前缀，实际 %q", got)
	}
}

// 旧版发布客户端发出的清单不含 product 字段；新版服务端处理它必须与改造前完全一致。
func TestLegacyManifestWithoutProductIsUnchanged(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	s := Service{Key: pub}
	// 与改造前 cmd/fenjue-release 生成的字节完全一致：字段顺序 platform/version/files/channel/handoff
	raw := []byte(fmt.Sprintf(`{"platform":"android-arm64","version":"0.1.20","files":[{"path":"latest.json","size":3,"sha256":"%s"}],"channel":"stable"}`, sha256Of("abc")))

	var m releaseManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if m.Product != "" {
		t.Errorf("旧清单不应解析出 product，实际 %q", m.Product)
	}
	product, err := productOf(m.Product)
	if err != nil || product != defaultProduct {
		t.Fatalf("旧清单应归一为焚诀，实际 %q err=%v", product, err)
	}
	key, err := s.keyFor(product)
	if err != nil {
		t.Fatal(err)
	}
	if verifyManifest(key, raw, ed25519.Sign(priv, raw)) != nil {
		t.Fatal("旧清单应通过验签")
	}
	// 入口清单文件名查表不变（服务端与客户端共用同一张表）
	if entries[m.Platform] != "latest.json" {
		t.Errorf("安卓入口文件名不应改变，实际 %q", entries[m.Platform])
	}
}

// 新版发布客户端带 product 字段时，服务端按产品取公钥并用产品前缀。
func TestProductManifestUsesProductKeyAndPrefix(t *testing.T) {
	globalPub, globalPriv, _ := ed25519.GenerateKey(rand.Reader)
	ownPub, ownPriv, _ := ed25519.GenerateKey(rand.Reader)
	s := Service{
		Key: globalPub,
		Products: map[string]*ProductConfig{
			"yiyuan": {Key: base64.StdEncoding.EncodeToString(ownPub)},
		},
	}
	raw := []byte(fmt.Sprintf(`{"platform":"android-arm64","version":"1.0.1","files":[{"path":"latest.json","size":3,"sha256":"%s"}],"channel":"stable","product":"yiyuan"}`, sha256Of("abc")))

	var m releaseManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	product, err := productOf(m.Product)
	if err != nil || product != "yiyuan" {
		t.Fatalf("应归一为一源，实际 %q err=%v", product, err)
	}
	key, err := s.keyFor(product)
	if err != nil {
		t.Fatal(err)
	}
	if !key.Equal(ownPub) {
		t.Error("一源应使用自己的公钥验签")
	}
	if verifyManifest(key, raw, ed25519.Sign(ownPriv, raw)) != nil {
		t.Fatal("一源清单应通过验签")
	}
	// 用焚诀的私钥签的清单，不能通过一源的公钥验签
	if verifyManifest(key, raw, ed25519.Sign(globalPriv, raw)) == nil {
		t.Error("用别的产品的私钥签的清单不应通过验签")
	}
}

// 授权表：旧表只授权焚诀；Products 表按产品授权；两个表的范围互不串味。
func TestAuthorizationTablesDoNotCrossProducts(t *testing.T) {
	s := Service{
		Identities: map[string][]string{"builder": {"windows-x64"}},
		Products: map[string]*ProductConfig{
			"yiyuan": {Identities: map[string][]string{"builder": {"android-arm64"}}},
		},
	}
	// 焚诀的安卓包只有旧表在授权（旧表里 windows-x64 不含 android-arm64，所以焚诀安卓包靠平台名区分）
	scope := s.scopeFor("identities", "builder")
	if !scope.allows("fenjue", "windows-x64") {
		t.Error("旧表应授权焚诀 windows-x64")
	}
	if scope.allows("fenjue", "android-arm64") {
		t.Error("旧表只列了 windows-x64，不应授权焚诀 android-arm64")
	}
	if !scope.allows("yiyuan", "android-arm64") {
		t.Error("Products 表应授权一源 android-arm64")
	}
	if scope.allows("yiyuan", "windows-x64") {
		t.Error("一源不应被授权 windows-x64")
	}
}

// promote/rollback 用 Operators 表；一源的 operator 不能切焚诀的版本。
func TestOperatorScopeIsProductSpecific(t *testing.T) {
	s := Service{
		Operators: map[string]map[string][]string{
			"ops": {"promote": {"macos-arm64"}, "rollback": {"macos-arm64"}},
		},
		Products: map[string]*ProductConfig{
			"yiyuan": {Operators: map[string]map[string][]string{
				"ops": {"promote": {"android-arm64"}},
			}},
		},
	}
	scope := s.scopeFor("promote", "ops")
	if !scope.allows("fenjue", "macos-arm64") {
		t.Error("旧表应授权焚诀 macos-arm64")
	}
	if !scope.allows("yiyuan", "android-arm64") {
		t.Error("Products 表应授权一源 android-arm64")
	}
	if scope.allows("yiyuan", "macos-arm64") {
		t.Error("一源的 operator 不应能切焚诀的 macos-arm64")
	}
	if scope.allows("fenjue", "android-arm64") {
		t.Error("焚诀的 operator 不应能切一源的 android-arm64")
	}
}

// 封存到本地目录时，产品决定版本目录的位置；焚诀保持无前缀。
func TestSealCandidateRespectsProductLayout(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	s := Service{
		Key: pub,
		Products: map[string]*ProductConfig{
			"yiyuan": {Key: base64.StdEncoding.EncodeToString(pub)},
		},
	}
	keys := s.keyFor
	root, web := t.TempDir(), t.TempDir()

	for _, c := range []struct {
		name    string
		product string
		wantDir string
	}{
		{"fenjue", "", filepath.Join("1", "android-arm64")},
		{"yiyuan", "yiyuan", filepath.Join("yiyuan", "1", "android-arm64")},
	} {
		t.Run(c.name, func(t *testing.T) {
			raw := []byte(fmt.Sprintf(`{"platform":"android-arm64","version":"1","files":[{"path":"app.apk","size":3,"sha256":"%s"}],"channel":"stable"%s}`, sha256Of("abc"), productField(c.product)))
			dir := filepath.Join(root, fmt.Sprintf("%x", sha256Bytes(raw)))
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "app.apk"), []byte("abc"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := SealCandidate(root, web, keys, raw, ed25519.Sign(priv, raw)); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(filepath.Join(web, c.wantDir, "app.apk")); err != nil {
				t.Errorf("期望封存到 %s，实际 %v", c.wantDir, err)
			}
		})
	}
}

// sha256Of 返回字符串的十六进制 SHA256，与服务端 hashBytes 一致。
// 注意：不能再套一层 %x——%x 对字符串会逐字节输出十六进制，把摘要转义成另一种文本。
func sha256Of(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func sha256Bytes(b []byte) []byte {
	sum := sha256.Sum256(b)
	return sum[:]
}

// productField 生成清单里的 product 字段（焚诀不带该字段）。
func productField(product string) string {
	if product == "" {
		return ""
	}
	return fmt.Sprintf(`,"product":%q`, product)
}
