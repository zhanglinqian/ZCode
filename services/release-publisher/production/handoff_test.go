package publisher

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

type signedManifest struct {
	raw, sig []byte
}

func signRelease(priv ed25519.PrivateKey, platform, version string, handoff bool, files map[string][]byte) signedManifest {
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	list := []map[string]any{}
	for _, name := range names {
		data := files[name]
		sum := sha256.Sum256(data)
		list = append(list, map[string]any{"path": name, "size": len(data), "sha256": hex.EncodeToString(sum[:])})
	}
	m := map[string]any{"platform": platform, "version": version, "files": list}
	if handoff {
		m["handoff"] = true
	}
	raw, _ := json.Marshal(m)
	return signedManifest{raw, ed25519.Sign(priv, raw)}
}

// testFileIndex 按清单内的实际顺序取出文件序号，避免测试依赖手写序号。
func testFileIndex(raw []byte, name string) int {
	var m releaseManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		panic(err)
	}
	for i, f := range m.Files {
		if f.Path == name {
			return i
		}
	}
	panic("missing " + name)
}

func TestWindowsSigningHandoff(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	root, web := t.TempDir(), filepath.Join(t.TempDir(), "www")
	s := Service{Root: root, Web: web, Key: pub,
		Identities: map[string][]string{"rog9": {"windows-x64"}, "mac": {"macos-arm64", "android-arm64"}},
		Signers:    map[string][]string{"mac": {"windows-x64"}},
	}
	call := func(actor, method, path, data string, m signedManifest) (int, string) {
		r := httptest.NewRequest(method, path, strings.NewReader(data))
		r.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(m.raw))
		r.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(m.sig))
		r.Header.Set("X-Publisher-Identity", actor)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w.Code, w.Body.String()
	}
	exe, blockmap, signature := []byte("installer bytes"), []byte("blockmap"), []byte("update signature")
	entry, sums := []byte("version: 1"), []byte("checksums")
	base := map[string][]byte{"installer.exe": exe, "installer.exe.blockmap": blockmap}
	handoff := signRelease(priv, "windows-x64", "1", true, base)

	if c, b := call("rog9", "POST", "/stage", "", handoff); c != 200 {
		t.Fatal(c, b)
	}
	if c, b := call("rog9", "GET", "/status?file=0", "", handoff); c != 200 || !strings.Contains(b, `"offset":0`) {
		t.Fatal(c, b)
	}
	for i, data := range []string{string(exe), string(blockmap)} {
		if c, b := call("rog9", "PUT", fmt.Sprintf("/upload?file=%d&offset=0", i), data, handoff); c != 200 {
			t.Fatal(c, b)
		}
	}
	if c, b := call("rog9", "POST", "/freeze", "", handoff); c != 200 {
		t.Fatal(c, b)
	}
	// 冻结后不再接受写入，也不能当作完整候选封存进正式目录。
	if c, _ := call("rog9", "PUT", "/upload?file=0&offset=0", string(exe), handoff); c != 409 {
		t.Fatal("frozen handoff writable", c)
	}
	if c, _ := call("rog9", "POST", "/seal", "", handoff); c != 409 {
		t.Fatal("handoff candidate sealed", c)
	}
	if _, err := os.Stat(filepath.Join(web, "1")); !os.IsNotExist(err) {
		t.Fatal("handoff candidate reached the web root")
	}

	if c, b := call("mac", "GET", "/pending", "", handoff); c != 200 || !strings.Contains(b, hashBytes(handoff.raw)) {
		t.Fatal(c, b)
	}
	if c, _ := call("rog9", "GET", "/pending", "", handoff); c != 403 {
		t.Fatal("uploader listed pending tasks", c)
	}
	if c, b := call("mac", "GET", "/artifact?file=0", "", handoff); c != 200 || b != string(exe) {
		t.Fatal(c, b)
	}
	if c, _ := call("rog9", "GET", "/artifact?file=0", "", handoff); c != 403 {
		t.Fatal("uploader read artifact through signer route", c)
	}
	if c, b := call("mac", "PUT", "/sidecar?name=installer.exe.sig", string(signature), handoff); c != 200 {
		t.Fatal(c, b)
	}
	if c, _ := call("mac", "PUT", "/sidecar?name=installer.exe", "overwrite", handoff); c == 200 {
		t.Fatal("sidecar overwrote a candidate file")
	}
	if c, _ := call("mac", "PUT", "/sidecar?name=..%2Fescape", "x", handoff); c == 200 {
		t.Fatal("sidecar escaped its directory")
	}
	if c, b := call("rog9", "GET", "/sidecar?name=installer.exe.sig", "", handoff); c != 200 || b != string(signature) {
		t.Fatal(c, b)
	}
	if c, _ := call("mac", "GET", "/sidecar?name=installer.exe.sig", "", handoff); c != 403 {
		t.Fatal("signer fetched sidecars through uploader route", c)
	}
	for _, data := range []string{string(entry), string(sums)} {
		name := "latest.yml"
		if string(data) == string(sums) {
			name = "SHA512SUMS"
		}
		if c, b := call("mac", "PUT", "/sidecar?name="+name, data, handoff); c != 200 {
			t.Fatal(c, b)
		}
	}

	fullFiles := map[string][]byte{"installer.exe": exe, "installer.exe.blockmap": blockmap, "installer.exe.sig": signature, "latest.yml": entry, "SHA512SUMS": sums}
	full := signRelease(priv, "windows-x64", "1", false, fullFiles)
	if c, _ := call("mac", "POST", "/stage", "", full); c != 403 {
		t.Fatal("signer staged a Windows candidate", c)
	}
	if c, b := call("rog9", "POST", "/stage", "", full); c != 200 {
		t.Fatal(c, b)
	}
	// 安装包与 blockmap 直接复用冻结文件，构建机只需上传签名之后才有的小文件。
	dir := filepath.Join(root, hashBytes(full.raw))
	linked, err := os.Stat(filepath.Join(dir, "installer.exe"))
	if err != nil {
		t.Fatal("installer was not reused from the frozen handoff", err)
	}
	frozen, err := os.Stat(filepath.Join(root, hashBytes(handoff.raw)+".frozen", "installer.exe"))
	if err != nil || !os.SameFile(linked, frozen) {
		t.Fatal("reused installer is not the frozen file", err)
	}
	for name, data := range map[string]string{"installer.exe.sig": string(signature), "latest.yml": string(entry), "SHA512SUMS": string(sums)} {
		if c, b := call("rog9", "PUT", fmt.Sprintf("/upload?file=%d&offset=0", testFileIndex(full.raw, name)), data, full); c != 200 {
			t.Fatal(name, c, b)
		}
	}
	if c, b := call("rog9", "POST", "/seal", "", full); c != 200 {
		t.Fatal(c, b)
	}
	sealed, err := os.ReadFile(filepath.Join(web, "1", "windows-x64", "installer.exe"))
	if err != nil || string(sealed) != string(exe) {
		t.Fatal("sealed installer differs", err)
	}
	if c, b := call("mac", "GET", "/pending", "", handoff); c != 200 || strings.Contains(b, hashBytes(handoff.raw)) {
		t.Fatal("completed handoff still pending", c, b)
	}
	if c, _ := call("mac", "PUT", "/sidecar?name=extra", "x", handoff); c == 200 {
		t.Fatal("completed handoff accepted sidecars")
	}
}

func TestPendingHandoffsStayWithinProduct(t *testing.T) {
	const platform = "windows-x64"
	legacyPub, legacyKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	productPub, productKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	s := Service{
		Root:    t.TempDir(),
		Key:     legacyPub,
		Signers: map[string][]string{"signer": {platform}},
		Products: map[string]*ProductConfig{
			"yiyuan": {
				Key:     base64.StdEncoding.EncodeToString(productPub),
				Signers: map[string][]string{"signer": {platform}},
			},
		},
	}
	for _, release := range []struct {
		product string
		key     ed25519.PrivateKey
	}{{"", legacyKey}, {"yiyuan", productKey}} {
		m := releaseManifest{
			Product: release.product, Platform: platform, Version: "1", Handoff: true,
			Files: []artifact{{Path: "installer.exe", Size: 3, SHA256: hashBytes([]byte("exe"))}},
		}
		raw, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		id := hashBytes(raw)
		dir := filepath.Join(s.Root, id)
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "installer.exe"), []byte("exe"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := FreezeHandoff(s.Root, s.keyFor, raw, ed25519.Sign(release.key, raw)); err != nil {
			t.Fatal(err)
		}
	}
	for _, product := range []string{defaultProduct, "yiyuan"} {
		t.Run(product, func(t *testing.T) {
			key := legacyKey
			if product == "yiyuan" {
				key = productKey
			}
			raw, err := json.Marshal(releaseManifest{
				Product: product, Platform: "pending", Version: "0", Files: []artifact{{Path: "pending"}},
			})
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("GET", "/pending", nil)
			r.Header.Set("X-Publisher-Identity", "signer")
			r.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(raw))
			r.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(ed25519.Sign(key, raw)))
			w := httptest.NewRecorder()
			s.ServeHTTP(w, r)
			var response struct{ Tasks []handoffTask }
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &response) != nil || len(response.Tasks) != 1 {
				t.Fatalf("应只返回当前产品的一个待签任务，status=%d tasks=%d", w.Code, len(response.Tasks))
			}
			manifest, err := base64.StdEncoding.DecodeString(response.Tasks[0].Manifest)
			if err != nil {
				t.Fatal(err)
			}
			var task releaseManifest
			if err := json.Unmarshal(manifest, &task); err != nil {
				t.Fatal(err)
			}
			if name, err := productOf(task.Product); err != nil || name != product {
				t.Fatalf("待签任务产品为 %q，期望 %q", name, product)
			}
		})
	}
}

func TestHandoffScope(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	s := Service{Root: t.TempDir(), Web: filepath.Join(t.TempDir(), "www"), Key: pub,
		Identities: map[string][]string{"mac": {"macos-arm64"}},
		Operators:  map[string]map[string][]string{"ops": {"promote": {"macos-arm64"}, "rollback": {"macos-arm64"}}},
	}
	call := func(m signedManifest, path, data string) (int, string) {
		r := httptest.NewRequest("POST", path, strings.NewReader(data))
		r.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(m.raw))
		r.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(m.sig))
		r.Header.Set("X-Publisher-Identity", "mac")
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w.Code, w.Body.String()
	}
	callAs := func(actor string, m signedManifest, path, data string) (int, string) {
		r := httptest.NewRequest("POST", path, strings.NewReader(data))
		r.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(m.raw))
		r.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(m.sig))
		r.Header.Set("X-Publisher-Identity", actor)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w.Code, w.Body.String()
	}
	files := map[string][]byte{"app.zip": []byte("zip")}
	// 没有配置签名身份的平台不接受交接候选，避免冻结后无人可签也无法清理。
	handoff := signRelease(priv, "macos-arm64", "1", true, files)
	r := httptest.NewRequest("POST", "/stage", nil)
	r.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(handoff.raw))
	r.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(handoff.sig))
	r.Header.Set("X-Publisher-Identity", "mac")
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("handoff accepted without a signer", w.Code, w.Body.String())
	}
	// 交接候选里混入签名文件说明调用方弄错了候选类型；配置了签名身份时同样拒绝。
	s.Signers = map[string][]string{"signer": {"macos-arm64"}}
	withSig := map[string][]byte{"app.zip": files["app.zip"], "app.zip.sig": []byte("sig")}
	if c, b := call(signRelease(priv, "macos-arm64", "1", true, withSig), "/stage", ""); c != 400 {
		t.Fatal("handoff with signed artifacts accepted", c, b)
	}
	plain := signRelease(priv, "macos-arm64", "1", false, files)
	// 签名身份对本平台的普通候选没有上传权限。
	if c, _ := callAs("signer", plain, "/stage", ""); c != 403 {
		t.Fatal("signer staged a candidate", c)
	}
	if c, b := call(plain, "/pending", ""); c != 403 {
		t.Fatal("non-signer listed pending tasks", c, b)
	}
	if c, b := call(plain, "/freeze", ""); c == 200 {
		t.Fatal("freeze accepted a non-handoff manifest", c, b)
	}
	if c, b := call(plain, "/sidecar?name=x.sig", "x"); c == 200 {
		t.Fatal("sidecar accepted for a candidate without a handoff task", c, b)
	}
	if _, err := os.Stat(filepath.Join(s.Root, hashBytes(plain.raw)+".frozen")); !os.IsNotExist(err) {
		t.Fatal("non-handoff candidate was frozen by /freeze")
	}
}
