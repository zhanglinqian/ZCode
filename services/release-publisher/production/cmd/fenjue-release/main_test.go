package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	publisher "fenjue/releasepublisher"
)

// testTransport 模拟 Nginx 的职责：按调用方声明的测试身份覆盖身份头。
type testTransport struct {
	identity string
	base     http.RoundTripper
}

func (t *testTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	r.Header.Set("X-Publisher-Identity", t.identity)
	return t.base.RoundTrip(r)
}

func writeFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0644); err != nil {
		t.Fatal(err)
	}
}

func TestClientWindowsSigningRoundTrip(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	root, web := t.TempDir(), filepath.Join(t.TempDir(), "www")
	s := publisher.Service{Root: root, Web: web, Key: priv.Public().(ed25519.PublicKey),
		Identities: map[string][]string{"builder": {"windows-x64"}},
		Signers:    map[string][]string{"signer": {"windows-x64"}},
		Operators:  map[string]map[string][]string{"ops": {"promote": {"windows-x64"}, "rollback": {"windows-x64"}}},
	}
	server := httptest.NewTLSServer(&s)
	defer server.Close()
	u, _ := url.Parse(server.URL)
	client := func(identity string) *config {
		return &config{endpoint: u, releaseKey: priv, state: filepath.Join(t.TempDir(), "state"), out: &bytes.Buffer{},
			client: &http.Client{Transport: &testTransport{identity: identity, base: server.Client().Transport}}}
	}
	call := func(c *config, args ...string) string {
		t.Helper()
		out := &bytes.Buffer{}
		c.out = out
		if err := c.dispatch(args[0], args[1:]); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		return out.String()
	}
	builder, signer, ops := client("builder"), client("signer"), client("ops")

	release := filepath.Join(t.TempDir(), "release")
	exe := make([]byte, 5<<20+123)
	if _, err := rand.Read(exe); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(release, "installer.exe"), exe)
	writeFile(t, filepath.Join(release, "installer.exe.blockmap"), []byte("blockmap"))
	writeFile(t, filepath.Join(release, "notes.txt"), []byte("not part of the handoff"))

	// 上传身份：只把安装包与 blockmap 作为交接候选上传并冻结。
	task := strings.TrimSpace(call(builder, "stage", "-handoff", "-include", "*.exe*", "windows-x64", "1", release))
	if len(task) != 64 {
		t.Fatalf("unexpected candidate id %q", task)
	}
	upload := call(builder, "upload", "windows-x64", "1", release)
	if strings.Contains(upload, "notes.txt") || !strings.Contains(upload, fmt.Sprintf("installer.exe %d", len(exe))) {
		t.Fatalf("unexpected upload output %q", upload)
	}
	call(builder, "freeze", "windows-x64", "1")
	if err := builder.dispatch("seal", []string{"windows-x64", "1"}); err == nil {
		t.Fatal("handoff candidate was sealed")
	}

	// 签名身份：发现任务、取回安装包、回传签名之后才有的三个文件。
	if out := call(signer, "pending"); !strings.Contains(out, task+" windows-x64 1") || strings.Contains(out, "notes.txt") {
		t.Fatalf("unexpected pending output %q", out)
	}
	work := filepath.Join(t.TempDir(), "signing")
	writeFile(t, filepath.Join(work, "keep"), []byte("x"))
	if out := call(signer, "artifact", "-out", filepath.Join(work, "installer.exe"), task, "0"); out != "" {
		t.Fatal(out)
	}
	if got, err := os.ReadFile(filepath.Join(work, "installer.exe")); err != nil || !bytes.Equal(got, exe) {
		t.Fatal("downloaded installer differs", err)
	}
	sum := sha256.Sum256(exe)
	sidecars := map[string][]byte{
		"installer.exe.sig": []byte("update signature"),
		"latest.yml":        []byte("version: 1\n"),
		"SHA512SUMS":        []byte(fmt.Sprintf("%x  installer.exe\n", sum)),
	}
	for _, name := range []string{"installer.exe.sig", "latest.yml", "SHA512SUMS"} {
		writeFile(t, filepath.Join(work, name), sidecars[name])
		call(signer, "sidecar", "put", task, name, filepath.Join(work, name))
	}
	if err := signer.dispatch("stage", []string{"windows-x64", "1", work}); err == nil {
		t.Fatal("signer staged a candidate")
	}

	// 上传身份：取回旁路文件后提交完整候选，安装包直接复用冻结文件。
	for _, name := range []string{"installer.exe.sig", "latest.yml", "SHA512SUMS"} {
		writeFile(t, filepath.Join(release, name), sidecars[name])
		call(builder, "sidecar", "get", task, name, filepath.Join(release, name))
	}
	os.Remove(filepath.Join(release, "notes.txt"))
	full := strings.TrimSpace(call(builder, "stage", "windows-x64", "1", release))
	if full == task {
		t.Fatal("complete candidate reused the handoff id")
	}
	// 完整候选暂存后安装包已被服务端链接进上传目录，本地即使删除该文件也不需要重传。
	os.Remove(filepath.Join(release, "installer.exe"))
	if out := call(builder, "upload", "windows-x64", "1", release); !strings.Contains(out, "installer.exe already complete") || !strings.Contains(out, "installer.exe.blockmap already complete") {
		t.Fatalf("frozen installer was not reused %q", out)
	}
	call(builder, "seal", "windows-x64", "1")
	sealed, err := os.ReadFile(filepath.Join(web, "1", "windows-x64", "installer.exe"))
	if err != nil || !bytes.Equal(sealed, exe) {
		t.Fatal("sealed installer differs", err)
	}
	if out := call(signer, "pending"); strings.Contains(out, task) {
		t.Fatalf("completed task still pending %q", out)
	}

	// 上一步为验证免重传删除了本地安装包，操作员留档目录里需要完整文件才能生成同一份清单。
	writeFile(t, filepath.Join(release, "installer.exe"), exe)
	// 操作员：从本机留档目录重新生成清单，编号应与构建机上传的候选一致；再带预期旧入口摘要上线。
	if derived := strings.TrimSpace(call(ops, "manifest", "windows-x64", "1", release)); derived != full {
		t.Fatalf("operator derived a different candidate id %q != %q", derived, full)
	}
	digest := hex.EncodeToString(func() []byte { h := sha256.Sum256(sidecars["latest.yml"]); return h[:] }())
	if out := strings.TrimSpace(call(ops, "promote", "-expected", "none", "windows-x64", "1")); out != digest {
		t.Fatalf("unexpected entry digest %q", out)
	}
	if got, _ := os.ReadFile(filepath.Join(web, "current", "windows-x64", "latest.yml")); !bytes.Equal(got, sidecars["latest.yml"]) {
		t.Fatal("current entry was not switched")
	}
	if err := ops.dispatch("rollback", []string{"-expected", "stale", "windows-x64", "1"}); err == nil || !strings.Contains(err.Error(), "409") {
		t.Fatalf("stale expected digest accepted: %v", err)
	}
	if err := builder.dispatch("promote", []string{"-expected", "none", "windows-x64", "1"}); err == nil || !strings.Contains(err.Error(), "403") {
		t.Fatalf("uploader promoted a release: %v", err)
	}
}

func TestClientProgressReportsPersistedOffsets(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	root, web := t.TempDir(), filepath.Join(t.TempDir(), "www")
	s := publisher.Service{Root: root, Web: web, Key: priv.Public().(ed25519.PublicKey),
		Identities: map[string][]string{"builder": {"linux-x64"}},
	}
	server := httptest.NewTLSServer(&s)
	defer server.Close()
	u, _ := url.Parse(server.URL)
	c := &config{endpoint: u, releaseKey: priv, state: filepath.Join(t.TempDir(), "state"), out: &bytes.Buffer{},
		client: &http.Client{Transport: &testTransport{identity: "builder", base: server.Client().Transport}}}
	call := func(args ...string) string {
		t.Helper()
		out := &bytes.Buffer{}
		c.out = out
		if err := c.dispatch(args[0], args[1:]); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		return out.String()
	}

	release := filepath.Join(t.TempDir(), "release")
	installer := bytes.Repeat([]byte("a"), (5<<20)+123)
	writeFile(t, filepath.Join(release, "app.zip"), installer)
	writeFile(t, filepath.Join(release, "latest.yml"), []byte("version: 1\n"))
	call("stage", "linux-x64", "1", release)
	signedManifest, err := c.load([]string{"linux-x64", "1"}, false)
	if err != nil {
		t.Fatal(err)
	}
	persisted := int64(2 << 20)
	if _, err := c.do("PUT", "/upload?file=0&offset=0", installer[:persisted], signedManifest); err != nil {
		t.Fatal(err)
	}

	var first progressSnapshot
	if err := json.Unmarshal([]byte(call("progress", "linux-x64", "1")), &first); err != nil {
		t.Fatal(err)
	}
	wantTotal := int64(len(installer) + len("version: 1\n"))
	if !first.Ready || first.Phase != "uploading" || first.BytesDone != persisted || first.BytesTotal != wantTotal || first.FilesDone != 0 {
		t.Fatalf("unexpected partial progress %#v", first)
	}
	if len(first.Files) != 2 || first.Files[0].Offset != persisted || first.Files[1].Offset != 0 {
		t.Fatalf("unexpected per-file progress %#v", first)
	}

	call("upload", "linux-x64", "1", release)
	var complete progressSnapshot
	if err := json.Unmarshal([]byte(call("progress", "linux-x64", "1")), &complete); err != nil {
		t.Fatal(err)
	}
	if !complete.Ready || complete.Phase != "complete" || complete.BytesDone != wantTotal || complete.BytesTotal != wantTotal || complete.FilesDone != 2 {
		t.Fatalf("unexpected complete progress %#v", complete)
	}
}

func TestClientProgressHandlesStagingAndInvalidResponses(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	root, web := t.TempDir(), filepath.Join(t.TempDir(), "www")
	s := publisher.Service{Root: root, Web: web, Key: priv.Public().(ed25519.PublicKey),
		Identities: map[string][]string{"builder": {"linux-x64"}},
	}
	server := httptest.NewTLSServer(&s)
	defer server.Close()
	u, _ := url.Parse(server.URL)
	c := &config{endpoint: u, releaseKey: priv, state: filepath.Join(t.TempDir(), "state"), out: &bytes.Buffer{},
		client: &http.Client{Transport: &testTransport{identity: "builder", base: server.Client().Transport}}}
	release := filepath.Join(t.TempDir(), "release")
	writeFile(t, filepath.Join(release, "app.zip"), []byte("zip"))
	if err := c.stage([]string{"linux-x64", "1", release}); err != nil {
		t.Fatal(err)
	}

	transport := &fixedProgressStatusTransport{}
	c.client.Transport = transport
	callProgress := func() (progressSnapshot, error) {
		t.Helper()
		out := &bytes.Buffer{}
		c.out = out
		err := c.dispatch("progress", []string{"linux-x64", "1"})
		var snapshot progressSnapshot
		if err == nil {
			err = json.Unmarshal(out.Bytes(), &snapshot)
		}
		return snapshot, err
	}

	transport.statusCode, transport.body = http.StatusConflict, "inactive candidate"
	staging, err := callProgress()
	if err != nil || staging.Ready || staging.Phase != "staging" {
		t.Fatalf("inactive candidate was not reported as staging: %#v %v", staging, err)
	}

	transport.statusCode, transport.body = http.StatusOK, `{"offset":4}`
	if _, err := callProgress(); err == nil || !strings.Contains(err.Error(), "outside manifest size") {
		t.Fatalf("out-of-range offset was accepted: %v", err)
	}
	transport.statusCode, transport.body = http.StatusOK, `{"offset":-1}`
	if _, err := callProgress(); err == nil || !strings.Contains(err.Error(), "outside manifest size") {
		t.Fatalf("negative offset was accepted: %v", err)
	}
	transport.statusCode, transport.body = http.StatusOK, `{}`
	if _, err := callProgress(); err == nil || !strings.Contains(err.Error(), "missing offset") {
		t.Fatalf("missing offset was reported as zero progress: %v", err)
	}

	transport.statusCode, transport.body = http.StatusBadGateway, "status unavailable"
	if _, err := callProgress(); err == nil || !strings.Contains(err.Error(), "502") {
		t.Fatalf("server error was hidden: %v", err)
	}
}

type fixedProgressStatusTransport struct {
	statusCode int
	body       string
}

func (t *fixedProgressStatusTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	return &http.Response{
		StatusCode: t.statusCode,
		Status:     fmt.Sprintf("%d %s", t.statusCode, http.StatusText(t.statusCode)),
		Header:     make(http.Header),
		Body:       io.NopCloser(strings.NewReader(t.body)),
		Request:    r,
	}, nil
}

func TestBuildManifestRejectsLinks(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "app.zip"), []byte("zip"))
	if err := os.Symlink(filepath.Join(dir, "app.zip"), filepath.Join(dir, "link.zip")); err != nil {
		t.Skip(err)
	}
	if _, err := buildManifest("macos-arm64", "1", dir, "stable", false, nil, ""); err == nil {
		t.Fatal("symlink was included in the candidate")
	}
	os.Remove(filepath.Join(dir, "link.zip"))
	writeFile(t, filepath.Join(dir, "nested", "sig", "latest-mac.yml.sig"), []byte("sig"))
	m, err := buildManifest("macos-arm64", "1", dir, "stable", false, nil, "")
	if err != nil || len(m.Files) != 2 || m.Files[0].Path != "app.zip" || m.Files[1].Path != "nested/sig/latest-mac.yml.sig" {
		t.Fatalf("unexpected manifest %#v %v", m, err)
	}
	h := sha256.Sum256([]byte("zip"))
	if m.Files[0].SHA256 != hex.EncodeToString(h[:]) || m.Files[0].Size != 3 {
		t.Fatal("digest or size mismatch")
	}
	// 交接模式即使模式再宽，也不会带入签名、入口清单或子目录里的文件。
	writeFile(t, filepath.Join(dir, "nested", "app.zip.sig"), []byte("sig"))
	writeFile(t, filepath.Join(dir, "nested", "latest-mac.yml"), []byte("entry"))
	writeFile(t, filepath.Join(dir, "nested", "inner.exe"), []byte("inner"))
	handoff, err := buildManifest("macos-arm64", "1", dir, "stable", true, []string{"*"}, "")
	if err != nil || len(handoff.Files) != 1 || handoff.Files[0].Path != "app.zip" || !handoff.Handoff {
		t.Fatalf("unexpected handoff manifest %#v %v", handoff, err)
	}
}

func TestSignManifestRequiresKey(t *testing.T) {
	if _, err := signManifest(nil, manifest{Platform: "windows-x64", Version: "1", Files: []artifact{{Path: "a"}}}); err == nil {
		t.Fatal("manifest signed without a key")
	}
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	s, err := signManifest(priv, manifest{Platform: "windows-x64", Version: "1", Files: []artifact{{Path: "a"}}})
	if err != nil || !ed25519.Verify(pub, s.Raw, s.Sig) || strings.Contains(string(s.Raw), "handoff") {
		t.Fatal("signature is not verifiable or leaks an empty handoff flag", err)
	}
	handoff, _ := signManifest(priv, manifest{Platform: "windows-x64", Version: "1", Handoff: true, Files: []artifact{{Path: "a"}}})
	if !strings.Contains(string(handoff.Raw), `"handoff":true`) {
		t.Fatal("handoff flag missing")
	}
}
