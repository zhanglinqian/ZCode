package publisher

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

type fakeObject struct {
	body        []byte
	contentType string
}

type fakeStore struct {
	mu      sync.Mutex
	objects map[string]fakeObject
	failOn  string
}

func (f *fakeStore) PutFile(ctx context.Context, key, localPath, contentType string) error {
	data, err := os.ReadFile(localPath)
	if err != nil {
		return err
	}
	return f.PutBytes(ctx, key, data, contentType)
}

func (f *fakeStore) PutBytes(_ context.Context, key string, data []byte, contentType string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failOn == key {
		return os.ErrInvalid
	}
	f.objects[key] = fakeObject{body: append([]byte(nil), data...), contentType: contentType}
	return nil
}

func (f *fakeStore) GetBytes(_ context.Context, key string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	object, ok := f.objects[key]
	if !ok {
		return nil, errObjectNotFound
	}
	return object.body, nil
}

func (f *fakeStore) Exists(_ context.Context, key string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.objects[key]
	return ok, nil
}

func (f *fakeStore) Delete(_ context.Context, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.objects, key)
	return nil
}

func TestJoinStoreKey(t *testing.T) {
	if got := joinStoreKey("fenjue-dist/", "/4.0.42", "windows-x64/", "latest.yml"); got != "fenjue-dist/4.0.42/windows-x64/latest.yml" {
		t.Fatalf("unexpected key: %q", got)
	}
	if got := joinStoreKey("", "a"); got != "a" {
		t.Fatalf("unexpected key: %q", got)
	}
}

func TestAWSURIEncode(t *testing.T) {
	if got := awsURIEncode("Fen Jue-4.0.42-win-x64.exe"); got != "Fen%20Jue-4.0.42-win-x64.exe" {
		t.Fatalf("unexpected encoding: %q", got)
	}
	if got := awsURIEncode("a+b~c_d.e"); got != "a%2Bb~c_d.e" {
		t.Fatalf("unexpected encoding: %q", got)
	}
}

func TestS3StoreRoundTrip(t *testing.T) {
	var mu sync.Mutex
	objects := map[string][]byte{}
	authHeaders := []string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 Credential=ak/") {
			t.Errorf("missing sigv4 auth: %q", auth)
		}
		if r.Header.Get("x-amz-content-sha256") == "" || r.Header.Get("x-amz-date") == "" {
			t.Errorf("missing sigv4 headers")
		}
		mu.Lock()
		authHeaders = append(authHeaders, auth)
		mu.Unlock()
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			objects[r.URL.Path] = body
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		case http.MethodGet, http.MethodHead:
			mu.Lock()
			body, ok := objects[r.URL.Path]
			mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Length", strconv.Itoa(len(body)))
			if r.Method == http.MethodGet {
				_, _ = w.Write(body)
			}
		case http.MethodDelete:
			mu.Lock()
			delete(objects, r.URL.Path)
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer server.Close()

	store, err := newS3Store(StoreConfig{
		Endpoint:  server.URL,
		Bucket:    "fenjue-dist",
		Prefix:    "prefix",
		Region:    "us-east-1",
		AccessKey: "ak",
		SecretKey: "sk",
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	dir := t.TempDir()
	local := filepath.Join(dir, "blob.bin")
	payload := []byte("hello object storage")
	if err = os.WriteFile(local, payload, 0600); err != nil {
		t.Fatal(err)
	}
	if err = store.PutFile(ctx, "v1/windows-x64/blob.bin", local, "application/octet-stream"); err != nil {
		t.Fatal(err)
	}
	exists, err := store.Exists(ctx, "v1/windows-x64/blob.bin")
	if err != nil || !exists {
		t.Fatalf("expected exists, got %v err=%v", exists, err)
	}
	got, err := store.GetBytes(ctx, "v1/windows-x64/blob.bin")
	if err != nil || string(got) != string(payload) {
		t.Fatalf("roundtrip mismatch: %q err=%v", got, err)
	}
	if missing, err := store.Exists(ctx, "missing"); err != nil || missing {
		t.Fatalf("expected missing, got %v err=%v", missing, err)
	}
	if _, err = store.GetBytes(ctx, "missing"); err != errObjectNotFound {
		t.Fatalf("expected errObjectNotFound, got %v", err)
	}
	if err = store.Delete(ctx, "v1/windows-x64/blob.bin"); err != nil {
		t.Fatal(err)
	}
	if exists, _ = store.Exists(ctx, "v1/windows-x64/blob.bin"); exists {
		t.Fatalf("expected deleted")
	}
	if len(authHeaders) == 0 {
		t.Fatalf("no signed requests observed")
	}
}

func makeSealFixture(t *testing.T, root string, files map[string]string) (ed25519.PublicKey, ed25519.PrivateKey, []byte, []byte) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "candidate")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	entries := make([]artifact, 0, len(files))
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		entries = append(entries, artifact{Path: name, Size: int64(len(content)), SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(content)))})
	}
	// 候选目录以已签清单原始字节的 sha256 命名（与 freezeCandidate 查找一致）。
	raw := []byte(`{"platform":"windows-x64","version":"1","files":[]}`)
	raw = buildManifestJSON(entries)
	id := fmt.Sprintf("%x", sha256.Sum256(raw))
	if err := os.Rename(dir, filepath.Join(root, id)); err != nil {
		t.Fatal(err)
	}
	return pub, priv, raw, ed25519.Sign(priv, raw)
}

func buildManifestJSON(entries []artifact) []byte {
	parts := make([]string, 0, len(entries))
	for _, entry := range entries {
		parts = append(parts, fmt.Sprintf(`{"path":%q,"size":%d,"sha256":%q}`, entry.Path, entry.Size, entry.SHA256))
	}
	return []byte(fmt.Sprintf(`{"platform":"windows-x64","version":"1","files":[%s]}`, strings.Join(parts, ",")))
}

func TestSealCandidateToStoreWritesMarkerLastAndCleansUp(t *testing.T) {
	root := t.TempDir()
	pub, priv, raw, sig := makeSealFixture(t, root, map[string]string{"app.exe": "abc"})
	store := &fakeStore{objects: map[string]fakeObject{}}
	if err := SealCandidateToStore(context.Background(), root, store, "prefix", func(string) (ed25519.PublicKey, error) { return pub, nil }, raw, sig); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.objects["prefix/1/windows-x64/app.exe"]; !ok {
		t.Fatalf("artifact missing in store")
	}
	if _, ok := store.objects["prefix/1/windows-x64/.sealed.json"]; !ok {
		t.Fatalf("seal marker missing")
	}
	// 再次封存应报告已存在（frozen 目录保留，marker 已存在）。
	if err := SealCandidateToStore(context.Background(), root, store, "prefix", func(string) (ed25519.PublicKey, error) { return pub, nil }, raw, sig); err == nil {
		t.Fatalf("expected duplicate seal error")
	}

	// 上传中途失败：已上传对象被清理，marker 不写入，重试可成功。
	root2 := t.TempDir()
	pub2, _, raw2, sig2 := makeSealFixture(t, root2, map[string]string{"app.exe": "abc"})
	store2 := &fakeStore{objects: map[string]fakeObject{}, failOn: "prefix/1/windows-x64/app.exe"}
	if err := SealCandidateToStore(context.Background(), root2, store2, "prefix", func(string) (ed25519.PublicKey, error) { return pub2, nil }, raw2, sig2); err == nil {
		t.Fatalf("expected upload failure")
	}
	if len(store2.objects) != 0 {
		t.Fatalf("expected partial uploads cleaned up, got %d objects", len(store2.objects))
	}
	store2.failOn = ""
	if err := SealCandidateToStore(context.Background(), root2, store2, "prefix", func(string) (ed25519.PublicKey, error) { return pub2, nil }, raw2, sig2); err != nil {
		t.Fatalf("retry should succeed after frozen candidate is preserved: %v", err)
	}
	_ = priv
}

// TestSourceServerPlatformSealsWithoutEntry 验证 source-server 平台只封存不切换：
// 桶内落到 <prefix>/<version>/source-server/，而 promote/apply 因没有入口清单被拒绝。
func TestSourceServerPlatformSealsWithoutEntry(t *testing.T) {
	root := t.TempDir()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "candidate")
	if err = os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	descriptor := `{"version":"4.2.1","archives":[]}`
	if err = os.WriteFile(filepath.Join(dir, "source-server-release.json"), []byte(descriptor), 0600); err != nil {
		t.Fatal(err)
	}
	raw := []byte(fmt.Sprintf(`{"platform":"source-server","version":"4.2.1","files":[{"path":"source-server-release.json","size":%d,"sha256":"%x"}]}`,
		len(descriptor), sha256.Sum256([]byte(descriptor))))
	if err = os.Rename(dir, filepath.Join(root, fmt.Sprintf("%x", sha256.Sum256(raw)))); err != nil {
		t.Fatal(err)
	}
	store := &fakeStore{objects: map[string]fakeObject{}}
	if err = SealCandidateToStore(context.Background(), root, store, "", func(string) (ed25519.PublicKey, error) { return pub, nil }, raw, ed25519.Sign(priv, raw)); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.objects["4.2.1/source-server/source-server-release.json"]; !ok {
		t.Fatalf("source-server descriptor missing in store, got %v", store.objects)
	}
	if _, ok := store.objects["4.2.1/source-server/.sealed.json"]; !ok {
		t.Fatalf("seal marker missing")
	}
	if _, ok := entries["source-server"]; ok {
		t.Fatalf("source-server must not have a current entry")
	}
	s := &Service{Root: root, Web: filepath.Join(root, "web")}
	err = s.apply(transition{Platform: "source-server", Version: "4.2.1", Channel: "stable"}, false)
	if err == nil || err.Error() != "invalid switch target" {
		t.Fatalf("expected invalid switch target, got %v", err)
	}
}
