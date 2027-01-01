package publisher

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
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
	"time"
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
		// 模拟远端 4xx 明确拒绝：未提交且确定，调用方可据此清理已上传对象。
		return &storeError{err: os.ErrInvalid}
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
	if got := store.client.Transport.(*http.Transport).ResponseHeaderTimeout; got != 30*time.Second {
		t.Fatalf("S3 response header timeout = %v", got)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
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
	err = s.apply(context.Background(), transition{Platform: "source-server", Version: "4.2.1", Channel: "stable"}, false)
	if err == nil || err.Error() != "invalid switch target" {
		t.Fatalf("expected invalid switch target, got %v", err)
	}
}

// recordingStore 拦截写入前后的 Store 调用，测试只访问内存对象。
type recordingStore struct {
	*fakeStore
	check func(context.Context, string)
	put   func(context.Context, string) error
}

func (s *recordingStore) GetBytes(ctx context.Context, key string) ([]byte, error) {
	s.check(ctx, "GET")
	return s.fakeStore.GetBytes(ctx, key)
}

func (s *recordingStore) Exists(ctx context.Context, key string) (bool, error) {
	s.check(ctx, "HEAD")
	return s.fakeStore.Exists(ctx, key)
}

func (s *recordingStore) PutFile(ctx context.Context, key, path, contentType string) error {
	s.check(ctx, "PUT file")
	if err := s.put(ctx, key); err != nil {
		return err
	}
	return s.fakeStore.PutFile(ctx, key, path, contentType)
}

func (s *recordingStore) PutBytes(ctx context.Context, key string, data []byte, contentType string) error {
	s.check(ctx, "PUT bytes")
	if err := s.fakeStore.PutBytes(ctx, key, data, contentType); err != nil {
		return err
	}
	return s.put(ctx, key)
}

func (s *recordingStore) Delete(ctx context.Context, key string) error {
	s.check(ctx, "DELETE")
	return s.fakeStore.Delete(ctx, key)
}

func TestSwitchCancellationRetainsIntentAndBlocksReplay(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	m := signRelease(priv, "windows-x64", "1", false, map[string][]byte{"latest.yml": []byte("one")})
	s := &Service{
		Root: t.TempDir(), Web: t.TempDir(), Key: pub, Store: &StoreConfig{},
		Identities: map[string][]string{"builder": {"windows-x64"}},
		Operators:  map[string]map[string][]string{"builder": {"promote": {"windows-x64"}}},
	}
	if err := s.InitializeRecovery(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	stageTestCandidate(t, s, m.raw, m.sig)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var deadline time.Time
	var operations []string
	store := &recordingStore{
		fakeStore: &fakeStore{objects: strictSwitchObjects(t, s, m, map[string][]byte{"latest.yml": []byte("one")})},
		check: func(ctx context.Context, operation string) {
			operations = append(operations, operation)
			got, ok := ctx.Deadline()
			if !ok || time.Until(got) > 2*time.Minute || time.Until(got) < time.Minute {
				t.Fatalf("%s: missing or invalid control deadline %v", operation, got)
			}
			if deadline.IsZero() {
				deadline = got
			} else if got != deadline {
				t.Fatalf("%s started a new budget", operation)
			}
		},
		put: func(ctx context.Context, _ string) error {
			// 模拟 current 已提交但响应丢失，取消必须传入原 Store 调用。
			cancel()
			if !errors.Is(ctx.Err(), context.Canceled) {
				t.Fatalf("PUT context after request cancel: %v", ctx.Err())
			}
			return ctx.Err()
		},
	}
	s.objects = store
	r := httptest.NewRequest(http.MethodPost, "/promote?expected=none", nil).WithContext(ctx)
	r.Header.Set("X-Publisher-Identity", "builder")
	r.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(m.raw))
	r.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(m.sig))
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != http.StatusConflict || strings.Join(operations, ",") != "GET,PUT bytes" {
		t.Fatalf("promote status = %d, operations = %v", w.Code, operations)
	}
	if _, err := os.Stat(filepath.Join(s.Root, pendingSwitchName)); err != nil {
		t.Fatal("pending switch was not retained", err)
	}
	w = servePublisherRequest(s, http.MethodPost, "/promote?expected=none", nil, m.raw, m.sig)
	if w.Code != http.StatusServiceUnavailable || len(operations) != 2 {
		t.Fatalf("retry status = %d, operations = %v", w.Code, operations)
	}
	if code, offset := statusCall(s, m.raw, m.sig, 0); code != http.StatusOK || offset != 0 {
		t.Fatalf("status after interruption = %d/%d", code, offset)
	}
}

func TestSealCancellationSkipsStoreCleanup(t *testing.T) {
	s, raw, sig, id := newUploadFixture(t, 3, []byte("abc"), false)
	stageTestCandidate(t, s, raw, sig)
	if code := uploadTestPart(s, raw, sig, 0, []byte("abc")); code != http.StatusOK {
		t.Fatalf("upload status = %d", code)
	}
	if err := s.InitializeRecovery(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var deadline time.Time
	var operations []string
	s.Store = &StoreConfig{}
	s.objects = &recordingStore{
		fakeStore: &fakeStore{objects: map[string]fakeObject{}},
		check: func(ctx context.Context, op string) {
			operations = append(operations, op)
			got, ok := ctx.Deadline()
			if !ok || time.Until(got) > 35*time.Minute || time.Until(got) < 34*time.Minute {
				t.Fatalf("%s: invalid seal deadline %v", op, got)
			}
			if deadline.IsZero() {
				deadline = got
			} else if got != deadline {
				t.Fatalf("%s started a new seal budget", op)
			}
		},
		put: func(ctx context.Context, key string) error {
			if strings.HasSuffix(key, sealMarkerName) {
				cancel()
				return ctx.Err()
			}
			return nil
		},
	}
	r := httptest.NewRequest(http.MethodPost, "/seal", nil).WithContext(ctx)
	r.Header.Set("X-Publisher-Identity", "builder")
	r.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(raw))
	r.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(sig))
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != http.StatusConflict || strings.Join(operations, ",") != "HEAD,PUT file,PUT bytes" {
		t.Fatalf("seal status = %d, operations = %v", w.Code, operations)
	}
	if _, err := os.Stat(filepath.Join(s.Root, id+".frozen", "installer.exe")); err != nil {
		t.Fatal("frozen artifact was not retained", err)
	}
	if w := servePublisherRequest(s, http.MethodPost, "/stage", nil, raw, sig); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("mutation after canceled seal = %d", w.Code)
	}
}

func TestRecoverUsesBoundedStoreContext(t *testing.T) {
	s := &Service{Root: t.TempDir(), Store: &StoreConfig{}}
	intent, err := json.Marshal(transition{Version: "1", Platform: "windows-x64", Channel: "stable"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(s.Root, pendingSwitchName), intent, 0600); err != nil {
		t.Fatal(err)
	}
	var observed bool
	s.objects = &recordingStore{
		fakeStore: &fakeStore{},
		check: func(ctx context.Context, op string) {
			observed = true
			if deadline, ok := ctx.Deadline(); op != "GET" || !ok || time.Until(deadline) > 2*time.Minute {
				t.Fatalf("Recover Store operation %s: deadline = %v", op, deadline)
			}
		},
	}
	if err := s.Recover(context.Background()); !observed || !errors.Is(err, errObjectNotFound) {
		t.Fatalf("Recover observed Store = %v, error = %v", observed, err)
	}
}

func TestStageStoreRespectsEarlierRequestDeadline(t *testing.T) {
	s, raw, sig, _ := newUploadFixture(t, 3, []byte("abc"), false)
	s.Store = &StoreConfig{}
	deadline := time.Now().Add(10 * time.Second)
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	var checked bool
	s.objects = &recordingStore{
		fakeStore: &fakeStore{},
		check: func(ctx context.Context, op string) {
			got, ok := ctx.Deadline()
			if op != "HEAD" || !ok || got != deadline {
				t.Fatalf("stage %s deadline = %v, want %v", op, got, deadline)
			}
			checked = true
		},
	}
	r := httptest.NewRequest(http.MethodPost, "/stage", nil).WithContext(ctx)
	r.Header.Set("X-Publisher-Identity", "builder")
	r.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(raw))
	r.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(sig))
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if !checked || w.Code != http.StatusOK {
		t.Fatalf("stage called HEAD = %v, status = %d", checked, w.Code)
	}
}

// streamingStore 记录写入次数，证明制品以多次小写入参与摘要，而不是整件装入内存。
type streamingStore struct {
	fakeStore
	chunks int
}

func (s *streamingStore) Head(ctx context.Context, key string) (int64, error) {
	return s.fakeStore.Head(ctx, key)
}

func (s *streamingStore) GetTo(ctx context.Context, key string, out io.Writer) error {
	b, err := s.fakeStore.GetBytes(ctx, key)
	if err != nil {
		return err
	}
	for len(b) > 0 {
		n := 32
		if n > len(b) {
			n = len(b)
		}
		s.chunks++
		if _, err = out.Write(b[:n]); err != nil {
			return err
		}
		b = b[n:]
	}
	return nil
}

func TestVerifyStoredFileUsesStreamingDigest(t *testing.T) {
	payload := bytes.Repeat([]byte("abc"), 64)
	store := &streamingStore{fakeStore: fakeStore{objects: map[string]fakeObject{"obj": {body: payload}}}}
	f := sealFile{Path: "obj", Key: "obj", Size: int64(len(payload)), SHA256: hashBytes(payload)}
	ok, err := verifyStoredFile(context.Background(), store, "obj", f)
	if err != nil || !ok || store.chunks < 4 {
		t.Fatalf("verified = %v err = %v chunks = %d", ok, err, store.chunks)
	}
	store.objects["obj"] = fakeObject{body: append([]byte(nil), payload[:len(payload)-1]...)}
	if _, err := verifyStoredFile(context.Background(), store, "obj", f); err == nil {
		t.Fatal("accepted truncated object")
	}
	if ok, err := verifyStoredFile(context.Background(), store, "missing", f); err != nil || ok {
		t.Fatalf("missing object = %v err = %v", ok, err)
	}
}

func TestS3StoreHeadAndStream(t *testing.T) {
	var mu sync.Mutex
	objects := map[string][]byte{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		body, ok := objects[r.URL.Path]
		mu.Unlock()
		if !ok {
			http.NotFound(w, r)
			return
		}
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Length", strconv.Itoa(len(body)))
			return
		}
		_, _ = w.Write(body)
	}))
	defer server.Close()
	store, err := newS3Store(StoreConfig{Endpoint: server.URL, Bucket: "bucket", Prefix: "pre", AccessKey: "a", SecretKey: "b"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	marker := []byte(`{"manifestId":"id"}`)
	mu.Lock()
	objects["/bucket/pre/1/windows-x64/.sealed.json"] = marker
	mu.Unlock()
	size, err := store.Head(ctx, "1/windows-x64/.sealed.json")
	if err != nil || size != int64(len(marker)) {
		t.Fatalf("HEAD size = %d err = %v", size, err)
	}
	if size, err := store.Head(ctx, "missing"); !errors.Is(err, errObjectNotFound) || size != 0 {
		t.Fatalf("HEAD missing size = %d err = %v", size, err)
	}
	var out bytes.Buffer
	if err := store.GetTo(ctx, "1/windows-x64/.sealed.json", &out); err != nil || !bytes.Equal(out.Bytes(), marker) {
		t.Fatalf("GET stream = %q err = %v", out.String(), err)
	}
	if err := store.GetTo(ctx, "missing", &out); !errors.Is(err, errObjectNotFound) {
		t.Fatalf("GET missing err = %v", err)
	}
	if got := store.physicalKey("1/windows-x64/app"); got != "pre/1/windows-x64/app" {
		t.Fatalf("physical key = %q", got)
	}
}
