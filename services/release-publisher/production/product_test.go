package publisher

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"testing"
)

func TestProductOf(t *testing.T) {
	cases := []struct {
		in, want string
		wantErr  bool
	}{
		{"", defaultProduct, false}, // 旧清单没有 product 字段
		{"fenjue", "fenjue", false},
		{"yiyuan", "yiyuan", false},
		{"a", "a", false},
		{"app-2", "app-2", false},
		{"Yiyuan", "", true}, // 只允许小写
		{"_x", "", true},     // 必须字母开头
		{"a/b", "", true},    // 不能带路径分隔符，否则能逃出产品前缀
		{"a..b", "", true},
	}
	for _, c := range cases {
		got, err := productOf(c.in)
		if (err != nil) != c.wantErr {
			t.Errorf("productOf(%q) err = %v, wantErr %v", c.in, err, c.wantErr)
			continue
		}
		if got != c.want {
			t.Errorf("productOf(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	if _, err := productOf("abcdefghijklmnopqrstuvwxyzabcdefg"); err == nil {
		t.Error("33 字符的产品名应被拒绝")
	}
	if _, err := productOf("abcdefghijklmnopqrstuvwxyzabcdef"); err != nil {
		t.Errorf("32 字符的产品名应被接受: %v", err)
	}
}

func TestProductPrefix(t *testing.T) {
	if productPrefix("") != "" {
		t.Error("空产品必须没有前缀")
	}
	if productPrefix(defaultProduct) != "" {
		t.Error("焚诀必须没有前缀，否则已装客户端的路径全变")
	}
	if productPrefix("yiyuan") != "yiyuan" {
		t.Error("其他产品用产品名做前缀")
	}
}

func TestLegacyGrantsOnlyAuthorizeFenjue(t *testing.T) {
	// 现网 config.json 的授权表是纯平台数组，等价于「只授权焚诀」
	g := legacyGrants([]string{"macos-arm64", "android-arm64", "linux-x64"})
	if !g.allows("fenjue", "android-arm64") {
		t.Error("旧格式应授权焚诀 android-arm64")
	}
	if g.allows("yiyuan", "android-arm64") {
		t.Error("旧格式不应授权焚诀以外的产品")
	}
	if got := g.platformsOf("fenjue"); len(got) != 3 {
		t.Errorf("焚诀应授权 3 个平台，实际 %v", got)
	}
	if got := g.platformsOf("yiyuan"); len(got) != 0 {
		t.Errorf("一源不应被旧表授权，实际 %v", got)
	}
}

func TestScopeForMergesLegacyAndProductTables(t *testing.T) {
	s := Service{
		Identities: map[string][]string{"builder": {"windows-x64"}},
		Products: map[string]*ProductConfig{
			"yiyuan": {
				Identities: map[string][]string{"builder": {"android-arm64"}},
			},
		},
	}
	scope := s.scopeFor("identities", "builder")
	if !scope.allows("fenjue", "windows-x64") {
		t.Error("旧表应授权焚诀 windows-x64")
	}
	if !scope.allows("yiyuan", "android-arm64") {
		t.Error("Products 表应授权一源 android-arm64")
	}
	if scope.allows("yiyuan", "windows-x64") {
		t.Error("一源不应被授权 windows-x64")
	}
	if scope.allows("fenjue", "android-arm64") {
		t.Error("焚诀不应被 Products 表里的平台授权")
	}
}

func TestScopeTableDistinguishesSidecarMethod(t *testing.T) {
	// /sidecar 的 PUT 属签名身份，GET 属上传身份。这是原有行为，一刀切会 403。
	if got := scopeTable("/sidecar", "PUT"); got != "signers" {
		t.Errorf("/sidecar PUT 应走 signers，实际 %q", got)
	}
	if got := scopeTable("/sidecar", "GET"); got != "identities" {
		t.Errorf("/sidecar GET 应走 identities，实际 %q", got)
	}
	if got := scopeTable("/promote", "POST"); got != "promote" {
		t.Errorf("/promote 应走 promote，实际 %q", got)
	}
	if got := scopeTable("/stage", "POST"); got != "identities" {
		t.Errorf("/stage 应走 identities，实际 %q", got)
	}
	if got := scopeTable("/pending", "GET"); got != "signers" {
		t.Errorf("/pending 应走 signers，实际 %q", got)
	}
}

func TestKeyForUsesLegacyKeyOnlyForFenjue(t *testing.T) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	s := Service{Key: pub}
	key, err := s.keyFor(defaultProduct)
	if err != nil || !key.Equal(pub) {
		t.Fatalf("焚诀应使用旧配置的公钥，err=%v", err)
	}
	if _, err := s.keyFor("yiyuan"); err == nil {
		t.Fatal("未配置公钥的产品应被拒绝")
	}
	s.Products = map[string]*ProductConfig{"yiyuan": {}}
	if err := s.ConfigureStore(); err == nil {
		t.Fatal("启动时应拒绝缺少公钥的产品配置")
	}
}

func TestKeyForUsesProductKey(t *testing.T) {
	global, _, _ := ed25519.GenerateKey(rand.Reader)
	own, _, _ := ed25519.GenerateKey(rand.Reader)
	s := Service{
		Key: global,
		Products: map[string]*ProductConfig{
			"yiyuan": {Key: base64.StdEncoding.EncodeToString(own)},
		},
	}
	key, err := s.keyFor("yiyuan")
	if err != nil || !key.Equal(own) {
		t.Errorf("一源应用自己的公钥，err=%v", err)
	}
	key, err = s.keyFor("fenjue")
	if err != nil || !key.Equal(global) {
		t.Errorf("焚诀应继续用全局公钥，err=%v", err)
	}
}

func TestKeyForRejectsBadProductKey(t *testing.T) {
	s := Service{Products: map[string]*ProductConfig{"yiyuan": {Key: "not-base64!!"}}}
	if _, err := s.keyFor("yiyuan"); err == nil {
		t.Error("非法的产品公钥应报错")
	}
}

func TestNormalizeProducts(t *testing.T) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	enc := base64.StdEncoding.EncodeToString(pub)
	s := Service{Key: pub, Products: map[string]*ProductConfig{"yiyuan": {Key: enc}}}
	if err := s.normalizeProducts(); err != nil {
		t.Errorf("合法配置不应报错: %v", err)
	}
	bad := Service{Products: map[string]*ProductConfig{"Bad Name": {}}}
	if err := bad.normalizeProducts(); err == nil {
		t.Error("非法产品名应报错")
	}
	badKey := Service{Products: map[string]*ProductConfig{"yiyuan": {Key: "!!!"}}}
	if err := badKey.normalizeProducts(); err == nil {
		t.Error("非法公钥应报错")
	}
}

func TestServiceConfigParsesProductsSection(t *testing.T) {
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	enc := base64.StdEncoding.EncodeToString(pub)
	raw := []byte(`{
		"Key": "` + enc + `",
		"Identities": {"1001": ["android-arm64"]},
		"Products": {
			"yiyuan": {
				"Key": "` + enc + `",
				"Identities": {"1001": ["android-arm64"]},
				"Operators": {"1002": {"promote": ["android-arm64"]}}
			}
		}
	}`)
	var s Service
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatal(err)
	}
	if len(s.Identities["1001"]) != 1 || s.Identities["1001"][0] != "android-arm64" {
		t.Errorf("旧授权表应原样解析，实际 %v", s.Identities)
	}
	if s.Products["yiyuan"] == nil {
		t.Fatal("Products 段应解析出来")
	}
	if s.Products["yiyuan"].Key != enc {
		t.Error("产品公钥应解析出来")
	}
	if err := s.normalizeProducts(); err != nil {
		t.Errorf("配置校验不应报错: %v", err)
	}
	// 只配旧表时，一源不被授权
	legacyOnly := Service{Identities: s.Identities}
	if legacyOnly.scopeFor("identities", "1001").allows("yiyuan", "android-arm64") {
		t.Error("只配旧表时不应授权一源")
	}
	if !legacyOnly.scopeFor("identities", "1001").allows("fenjue", "android-arm64") {
		t.Error("只配旧表时应授权焚诀 android-arm64")
	}
	// 同时配了 Products 表后，一源被授权
	if !s.scopeFor("identities", "1001").allows("yiyuan", "android-arm64") {
		t.Error("Products 表应授权一源 android-arm64")
	}
}

func TestProductSignable(t *testing.T) {
	s := Service{Products: map[string]*ProductConfig{
		"yiyuan": {Signers: map[string][]string{"signer": {"android-arm64"}}},
	}}
	if !s.productSignable("yiyuan", "android-arm64") {
		t.Error("一源的签名身份应能签 android-arm64")
	}
	if s.productSignable("yiyuan", "windows-x64") {
		t.Error("一源的签名身份不应签 windows-x64")
	}
	if s.productSignable("other", "android-arm64") {
		t.Error("没配置的产品不应有签名身份")
	}
	if s.productSignable("fenjue", "android-arm64") {
		t.Error("一源的签名身份不能签焚诀的包")
	}
}

func TestNeedsSidecarSignature(t *testing.T) {
	// Android 客户端按清单摘要寻址取签名，缺失就不能验签。
	if !needsSidecarSignature("android-arm64") {
		t.Error("android-arm64 需要 sidecar 签名")
	}
	if needsSidecarSignature("windows-x64") {
		t.Error("windows-x64 不需要 sidecar 签名")
	}
}
