package publisher

import (
	"context"
	"crypto/ed25519"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// s3Fake 是最小 S3 兼容测试服务端，用于验证真实 s3Store 对失败结果的分类。
// putHook 对每次 PUT 返回 (status, abort)：status 非 0 按该状态拒绝；abort 为 true 时读完 body 后不回响应
// 直接断开连接，模拟"对象可能已提交但响应丢失"。
type s3Fake struct {
	mu      sync.Mutex
	objects map[string][]byte
	puts    []string
	deletes []string
	putHook func(key string) (status int, abort bool)
}

func newS3Fake() *s3Fake { return &s3Fake{objects: map[string][]byte{}} }

func (f *s3Fake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := strings.TrimPrefix(r.URL.Path, "/bucket/")
	switch r.Method {
	case http.MethodPut:
		body, _ := io.ReadAll(r.Body)
		f.puts = append(f.puts, key)
		if f.putHook != nil {
			if status, abort := f.putHook(key); abort {
				// 对象已落盘但不回响应：http.ErrAbortHandler 让 server 直接关闭连接，
				// 客户端在写出完整请求后收到 EOF，无法判断是否已提交。
				f.objects[key] = body
				panic(http.ErrAbortHandler)
			} else if status != 0 {
				http.Error(w, "rejected", status)
				return
			}
		}
		f.objects[key] = body
		w.WriteHeader(http.StatusOK)
	case http.MethodHead, http.MethodGet:
		body, ok := f.objects[key]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		if r.Method == http.MethodGet {
			_, _ = w.Write(body)
		}
	case http.MethodDelete:
		f.deletes = append(f.deletes, key)
		delete(f.objects, key)
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "unsupported", http.StatusMethodNotAllowed)
	}
}

func TestNonStrictSealKeepsObjectsWhenPutOutcomeUncertain(t *testing.T) {
	// objects 是失败后服务端应有的对象数：断连用例里第二个对象已提交但响应丢失，拒绝用例里未写入。
	for _, tc := range []struct {
		name    string
		status  int
		abort   bool
		objects int
	}{
		{"connection closed after body written", 0, true, 2},
		{"gateway timeout", http.StatusGatewayTimeout, false, 1},
		{"service unavailable", http.StatusServiceUnavailable, false, 1},
		{"request timeout", http.StatusRequestTimeout, false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newS3Fake()
			puts := 0
			fake.putHook = func(string) (int, bool) {
				puts++
				if puts == 2 {
					return tc.status, tc.abort
				}
				return 0, false
			}
			server := httptest.NewServer(fake)
			defer server.Close()
			store, err := newS3Store(StoreConfig{Endpoint: server.URL, Bucket: "bucket", AccessKey: "a", SecretKey: "b"})
			if err != nil {
				t.Fatal(err)
			}
			root := t.TempDir()
			pub, _, raw, sig := makeSealFixture(t, root, map[string]string{"first.bin": "aaa", "second.bin": "bbb"})
			err = SealCandidateToStore(context.Background(), root, store, "", func(string) (ed25519.PublicKey, error) { return pub, nil }, raw, sig)
			if err == nil {
				t.Fatal("expected seal failure")
			}
			fake.mu.Lock()
			defer fake.mu.Unlock()
			if len(fake.puts) != 2 || len(fake.deletes) != 0 {
				t.Fatalf("puts=%v deletes=%v; uncertain outcome must not delete", fake.puts, fake.deletes)
			}
			if len(fake.objects) != tc.objects {
				t.Fatalf("objects=%v; want %d retained objects", fake.objects, tc.objects)
			}
			for key := range fake.objects {
				if strings.HasSuffix(key, sealMarkerName) {
					t.Fatal("seal marker written after uncertain failure")
				}
			}
		})
	}
}

func TestNonStrictSealKeepsObjectsWhenMarkerPutUncertain(t *testing.T) {
	// marker PUT 响应丢失时 marker 可能已存在：此时删制品会留下"已封存但对象缺失"的损坏版本。
	fake := newS3Fake()
	fake.putHook = func(key string) (int, bool) {
		if strings.HasSuffix(key, sealMarkerName) {
			return 0, true
		}
		return 0, false
	}
	server := httptest.NewServer(fake)
	defer server.Close()
	store, err := newS3Store(StoreConfig{Endpoint: server.URL, Bucket: "bucket", AccessKey: "a", SecretKey: "b"})
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	pub, _, raw, sig := makeSealFixture(t, root, map[string]string{"first.bin": "aaa", "second.bin": "bbb"})
	if err = SealCandidateToStore(context.Background(), root, store, "", func(string) (ed25519.PublicKey, error) { return pub, nil }, raw, sig); err == nil {
		t.Fatal("expected seal failure")
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if len(fake.deletes) != 0 || len(fake.objects) != 3 {
		t.Fatalf("deletes=%v objects=%d; marker uncertainty must keep artifacts", fake.deletes, len(fake.objects))
	}
}

func TestNonStrictSealCleansUpAfterDefinitiveRejection(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
	}{
		{"forbidden", http.StatusForbidden},
		{"bad request", http.StatusBadRequest},
		{"not found", http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newS3Fake()
			puts := 0
			fake.putHook = func(string) (int, bool) {
				puts++
				if puts == 2 {
					return tc.status, false
				}
				return 0, false
			}
			server := httptest.NewServer(fake)
			defer server.Close()
			store, err := newS3Store(StoreConfig{Endpoint: server.URL, Bucket: "bucket", AccessKey: "a", SecretKey: "b"})
			if err != nil {
				t.Fatal(err)
			}
			root := t.TempDir()
			pub, _, raw, sig := makeSealFixture(t, root, map[string]string{"first.bin": "aaa", "second.bin": "bbb"})
			if err = SealCandidateToStore(context.Background(), root, store, "", func(string) (ed25519.PublicKey, error) { return pub, nil }, raw, sig); err == nil {
				t.Fatal("expected seal failure")
			}
			fake.mu.Lock()
			defer fake.mu.Unlock()
			if len(fake.deletes) != 1 || len(fake.objects) != 0 {
				t.Fatalf("deletes=%v objects=%v; definitive rejection must clean up", fake.deletes, fake.objects)
			}
			// 4xx 拒绝后冻结目录保留，修正权限/配置后可直接重试并成功。
			store2 := &fakeStore{objects: map[string]fakeObject{}}
			if err = SealCandidateToStore(context.Background(), root, store2, "", func(string) (ed25519.PublicKey, error) { return pub, nil }, raw, sig); err != nil {
				t.Fatalf("retry after cleanup failed: %v", err)
			}
		})
	}
}

// 本地文件读取失败发生在请求发出之前，属于确定未提交，仍按原规则清理已上传对象。
func TestNonStrictSealCleansUpWhenLocalFileUnreadable(t *testing.T) {
	fake := newS3Fake()
	server := httptest.NewServer(fake)
	defer server.Close()
	store, err := newS3Store(StoreConfig{Endpoint: server.URL, Bucket: "bucket", AccessKey: "a", SecretKey: "b"})
	if err != nil {
		t.Fatal(err)
	}
	frozen := t.TempDir()
	if err := os.WriteFile(frozen+"/first.bin", []byte("aaa"), 0600); err != nil {
		t.Fatal(err)
	}
	m := releaseManifest{Platform: "windows-x64", Version: "1", Channel: "stable", Files: []artifact{
		{Path: "first.bin", Size: 3, SHA256: hashBytes([]byte("aaa"))},
		{Path: "second.bin", Size: 3, SHA256: hashBytes([]byte("bbb"))},
	}}
	err = sealFrozenCandidateToStore(context.Background(), store, "", m, frozen, "id")
	if err == nil {
		t.Fatal("expected local file failure")
	}
	if storeUncertain(err) {
		t.Fatalf("local file read failure classified as uncertain: %v", err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if len(fake.deletes) != 1 || len(fake.objects) != 0 {
		t.Fatalf("deletes=%v objects=%v; certain failure must clean up", fake.deletes, fake.objects)
	}
}

func TestStoreUncertainClassification(t *testing.T) {
	plain := errors.New("unknown failure")
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{nil, false},
		{errObjectNotFound, false},
		{&storeError{err: plain}, false},
		{&storeError{uncertain: true, err: plain}, true},
		{plain, true},
		{context.Canceled, true},
		{context.DeadlineExceeded, true},
		{&storeError{err: context.Canceled}, true},
	} {
		if got := storeUncertain(tc.err); got != tc.want {
			t.Fatalf("storeUncertain(%v) = %v, want %v", tc.err, got, tc.want)
		}
	}
}

func TestStoreSummaryExcludesSecrets(t *testing.T) {
	c := &StoreConfig{Endpoint: "https://AKLEAK:SKLEAK@10.0.0.1:9000", Bucket: "fenjue-dist", Prefix: "/rel/", Region: "", AccessKey: "AKLEAK", SecretKey: "SKLEAK"}
	got := c.Summary()
	for _, secret := range []string{"AKLEAK", "SKLEAK", "@"} {
		if strings.Contains(got, secret) {
			t.Fatalf("summary leaked %q: %q", secret, got)
		}
	}
	for _, want := range []string{"endpoint=https://10.0.0.1:9000", "bucket=fenjue-dist", "prefix=rel", "region=us-east-1"} {
		if !strings.Contains(got, want) {
			t.Fatalf("summary %q missing %q", got, want)
		}
	}
	if c := (&StoreConfig{Endpoint: "::bad"}).Summary(); !strings.Contains(c, "endpoint=<invalid endpoint>") {
		t.Fatalf("invalid endpoint summary = %q", c)
	}
}
