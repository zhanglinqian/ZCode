package publisher

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func newUploadFixture(t *testing.T, size int, fullData []byte, handoff bool) (*Service, []byte, []byte, string) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	s := &Service{
		Root:       t.TempDir(),
		Web:        filepath.Join(t.TempDir(), "www"),
		Key:        pub,
		Identities: map[string][]string{"builder": {"windows-x64"}},
		Signers:    map[string][]string{"mac": {"windows-x64"}},
	}
	handoffField := ""
	if handoff {
		handoffField = `,"handoff":true`
	}
	raw := []byte(fmt.Sprintf(`{"platform":"windows-x64","version":"1","files":[{"path":"installer.exe","size":%d,"sha256":"%s"}]%s}`,
		size, sha256Hex(fullData), handoffField))
	sig := ed25519.Sign(priv, raw)
	return s, raw, sig, hashBytes(raw)
}

func servePublisherRequest(s *Service, method, target string, body io.Reader, raw, sig []byte) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, body)
	r.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(raw))
	r.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(sig))
	r.Header.Set("X-Publisher-Identity", "builder")
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

func stageTestCandidate(t *testing.T, s *Service, raw, sig []byte) {
	t.Helper()
	if w := servePublisherRequest(s, "POST", "/stage", nil, raw, sig); w.Code != http.StatusOK {
		t.Fatalf("stage status = %d, body = %s", w.Code, w.Body.String())
	}
}

func uploadTestPart(s *Service, raw, sig []byte, offset int64, data []byte) int {
	w := servePublisherRequest(s, "PUT", fmt.Sprintf("/upload?file=0&offset=%d", offset), bytes.NewReader(data), raw, sig)
	return w.Code
}

func statusCall(s *Service, raw, sig []byte, file int) (int, int64) {
	w := servePublisherRequest(s, "GET", fmt.Sprintf("/status?file=%d", file), nil, raw, sig)
	var out struct {
		Offset int64 `json:"offset"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out.Offset
}

type errorBody struct {
	err error
}

func (b *errorBody) Read([]byte) (int, error) { return 0, b.err }
func (b *errorBody) Close() error             { return nil }

type gatedBody struct {
	started chan struct{}
	release chan struct{}
	data    []byte
	once    sync.Once
	sent    bool
}

func newGatedBody(data []byte) *gatedBody {
	return &gatedBody{started: make(chan struct{}), release: make(chan struct{}), data: data}
}

func (b *gatedBody) Read(p []byte) (int, error) {
	b.once.Do(func() { close(b.started) })
	if !b.sent {
		<-b.release
		b.sent = true
		return copy(p, b.data), nil
	}
	return 0, io.EOF
}

func (b *gatedBody) Close() error { return nil }

type deadlineRecorder struct {
	*httptest.ResponseRecorder
	mu        sync.Mutex
	deadlines []time.Time
}

func (d *deadlineRecorder) SetReadDeadline(deadline time.Time) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.deadlines = append(d.deadlines, deadline)
	return nil
}

func TestUploadBodyTooLargeReturns413AndKeepsOffset(t *testing.T) {
	data := make([]byte, maxUploadPart+1)
	s, raw, sig, _ := newUploadFixture(t, len(data), data, false)
	stageTestCandidate(t, s, raw, sig)

	w := servePublisherRequest(s, "PUT", "/upload?file=0&offset=0", bytes.NewReader(data), raw, sig)
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, body = %s; want 413", w.Code, w.Body.String())
	}
	if code, offset := statusCall(s, raw, sig, 0); code != http.StatusOK || offset != 0 {
		t.Fatalf("status = %d offset = %d after oversized body; want 200/0", code, offset)
	}
}

func TestUploadBodyMalformedReturns400AndKeepsOffset(t *testing.T) {
	s, raw, sig, _ := newUploadFixture(t, 5, []byte("abcde"), false)
	stageTestCandidate(t, s, raw, sig)

	w := servePublisherRequest(s, "PUT", "/upload?file=0&offset=0", &errorBody{err: errors.New("malformed body")}, raw, sig)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid body") {
		t.Fatalf("malformed body status = %d, body = %s", w.Code, w.Body.String())
	}
	if code, offset := statusCall(s, raw, sig, 0); code != http.StatusOK || offset != 0 {
		t.Fatalf("status = %d offset = %d after malformed body; want 200/0", code, offset)
	}

	w = servePublisherRequest(s, "PUT", "/upload?file=0&offset=not-a-number", bytes.NewReader([]byte("abc")), raw, sig)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid offset") {
		t.Fatalf("invalid offset status = %d, body = %s", w.Code, w.Body.String())
	}
	if code, offset := statusCall(s, raw, sig, 0); code != http.StatusOK || offset != 0 {
		t.Fatalf("status = %d offset = %d after invalid offset; want 200/0", code, offset)
	}
}

func TestUploadDisconnectClassifiedAndKeepsOffset(t *testing.T) {
	s, raw, sig, _ := newUploadFixture(t, 5, []byte("abcde"), false)
	stageTestCandidate(t, s, raw, sig)

	w := servePublisherRequest(s, "PUT", "/upload?file=0&offset=0", &errorBody{err: io.ErrUnexpectedEOF}, raw, sig)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "disconnect") {
		t.Fatalf("disconnect status = %d, body = %s", w.Code, w.Body.String())
	}
	if code, offset := statusCall(s, raw, sig, 0); code != http.StatusOK || offset != 0 {
		t.Fatalf("status = %d offset = %d after disconnect; want 200/0", code, offset)
	}
}

func rawUploadRequest(t *testing.T, addr string, raw, sig []byte, declared, sent int) net.Conn {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	request := fmt.Sprintf("PUT /upload?file=0&offset=0 HTTP/1.1\r\nHost: %s\r\nX-Manifest: %s\r\nX-Signature: %s\r\nX-Publisher-Identity: builder\r\nContent-Length: %d\r\n\r\n",
		addr, base64.StdEncoding.EncodeToString(raw), base64.StdEncoding.EncodeToString(sig), declared)
	if _, err = io.WriteString(conn, request); err != nil {
		conn.Close()
		t.Fatal(err)
	}
	if sent > 0 {
		if _, err = io.WriteString(conn, "ab"[:sent]); err != nil {
			conn.Close()
			t.Fatal(err)
		}
	}
	return conn
}

func TestUploadBodyTimeoutReturns408AndKeepsOffset(t *testing.T) {
	s, raw, sig, _ := newUploadFixture(t, 5, []byte("abcde"), false)
	s.uploadBodyExpiry = 120 * time.Millisecond
	stageTestCandidate(t, s, raw, sig)
	server := httptest.NewServer(s)
	defer server.Close()

	conn := rawUploadRequest(t, server.Listener.Addr().String(), raw, sig, 5, 2)
	defer conn.Close()
	if err := conn.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusRequestTimeout {
		t.Fatalf("timeout status = %d; want 408", resp.StatusCode)
	}
	if code, offset := statusCall(s, raw, sig, 0); code != http.StatusOK || offset != 0 {
		t.Fatalf("status = %d offset = %d after timeout; want 200/0", code, offset)
	}
}

func TestUploadDisconnectOnSocketKeepsOffset(t *testing.T) {
	s, raw, sig, _ := newUploadFixture(t, 5, []byte("abcde"), false)
	stageTestCandidate(t, s, raw, sig)
	server := httptest.NewServer(s)
	defer server.Close()

	conn := rawUploadRequest(t, server.Listener.Addr().String(), raw, sig, 5, 2)
	defer conn.Close()
	tcp, ok := conn.(*net.TCPConn)
	if !ok {
		t.Fatalf("expected TCP connection, got %T", conn)
	}
	if err := tcp.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	if err := conn.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(body), "disconnect") {
		t.Fatalf("disconnect on socket status = %d body = %q", resp.StatusCode, string(body))
	}
	if code, offset := statusCall(s, raw, sig, 0); code != http.StatusOK || offset != 0 {
		t.Fatalf("status = %d offset = %d after socket disconnect; want 200/0", code, offset)
	}
}

func TestUploadDeadlineClearedAfterRead(t *testing.T) {
	s, raw, sig, _ := newUploadFixture(t, 3, []byte("abc"), false)
	stageTestCandidate(t, s, raw, sig)

	rec := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
	r := httptest.NewRequest("PUT", "/upload?file=0&offset=0", bytes.NewReader([]byte("abc")))
	r.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(raw))
	r.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(sig))
	r.Header.Set("X-Publisher-Identity", "builder")
	s.ServeHTTP(rec, r)
	if rec.Code != http.StatusOK {
		t.Fatalf("upload status = %d, body = %s", rec.Code, rec.Body.String())
	}
	rec.mu.Lock()
	deadlines := append([]time.Time(nil), rec.deadlines...)
	rec.mu.Unlock()
	if len(deadlines) < 2 {
		t.Fatalf("expected SetReadDeadline before and after body read, got %v", deadlines)
	}
	if deadlines[0].IsZero() || !deadlines[len(deadlines)-1].IsZero() {
		t.Fatalf("expected non-zero body deadline then cleared deadline, got %v", deadlines)
	}
}

func TestUploadBodyReadOutsideLocksAndRevalidatesBeforePersist(t *testing.T) {
	s, raw, sig, id := newUploadFixture(t, 6, []byte("abcdef"), false)
	stageTestCandidate(t, s, raw, sig)
	if code := uploadTestPart(s, raw, sig, 0, []byte("abc")); code != http.StatusOK {
		t.Fatalf("initial upload status = %d", code)
	}

	body := newGatedBody([]byte("def"))
	uploadDone := make(chan int, 1)
	go func() {
		w := servePublisherRequest(s, "PUT", "/upload?file=0&offset=3", body, raw, sig)
		uploadDone <- w.Code
	}()
	select {
	case <-body.started:
	case <-time.After(2 * time.Second):
		t.Fatal("upload body read did not start")
	}

	statusDone := make(chan statusResult, 1)
	go func() {
		code, offset := statusCall(s, raw, sig, 0)
		statusDone <- statusResult{code: code, offset: offset}
	}()
	select {
	case res := <-statusDone:
		if res.code != http.StatusOK || res.offset != 3 {
			t.Fatalf("status during body read = %d/%d; want 200/3", res.code, res.offset)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("/status blocked while upload body read in progress")
	}

	// seal 能立即进入全局 writer，说明上传 body 读取期间没有持有 writer；它会先把 active 冻结。
	sealDone := make(chan int, 1)
	go func() {
		w := servePublisherRequest(s, "POST", "/seal", nil, raw, sig)
		sealDone <- w.Code
	}()
	select {
	case code := <-sealDone:
		if code != http.StatusConflict {
			t.Fatalf("seal of partial candidate status = %d; want 409", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("/seal blocked while upload body read in progress")
	}
	if _, err := os.Stat(filepath.Join(s.Root, id+".frozen")); err != nil {
		t.Fatalf("candidate was not frozen: %v", err)
	}
	if code, offset := statusCall(s, raw, sig, 0); code != http.StatusOK || offset != 3 {
		t.Fatalf("status after freeze rename = %d/%d; want 200/3", code, offset)
	}

	close(body.release)
	select {
	case code := <-uploadDone:
		if code != http.StatusConflict {
			t.Fatalf("upload after freeze status = %d; want 409", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("upload did not finish after body release")
	}
	got, err := os.ReadFile(filepath.Join(s.Root, id+".frozen", "installer.exe"))
	if err != nil || string(got) != "abc" {
		t.Fatalf("frozen content changed after rejected upload: %q err=%v", got, err)
	}
	if _, err := os.Stat(filepath.Join(s.Root, id)); !os.IsNotExist(err) {
		t.Fatalf("active candidate reappeared or remained: %v", err)
	}
}

type statusResult struct {
	code   int
	offset int64
}

func TestStatusDoesNotWaitGlobalWriter(t *testing.T) {
	s, raw, sig, _ := newUploadFixture(t, 3, []byte("abc"), false)
	stageTestCandidate(t, s, raw, sig)
	if code := uploadTestPart(s, raw, sig, 0, []byte("abc")); code != http.StatusOK {
		t.Fatalf("upload status = %d", code)
	}
	s.writer.Lock()
	done := make(chan statusResult, 1)
	go func() {
		code, offset := statusCall(s, raw, sig, 0)
		done <- statusResult{code: code, offset: offset}
	}()
	select {
	case res := <-done:
		s.writer.Unlock()
		if res.code != http.StatusOK || res.offset != 3 {
			t.Fatalf("status while writer held = %d/%d; want 200/3", res.code, res.offset)
		}
	case <-time.After(2 * time.Second):
		s.writer.Unlock()
		t.Fatal("/status waited for global writer")
	}
}

func TestStatusConcurrentWithAppendAndFreeze(t *testing.T) {
	data := make([]byte, 4096)
	for i := range data {
		data[i] = byte(i)
	}
	s, raw, sig, _ := newUploadFixture(t, len(data), data, true)
	stageTestCandidate(t, s, raw, sig)

	stop := make(chan struct{})
	var readers sync.WaitGroup
	errCh := make(chan error, 4)
	for i := 0; i < 3; i++ {
		readers.Add(1)
		go func() {
			defer readers.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				code, offset := statusCall(s, raw, sig, 0)
				if code != http.StatusOK {
					select {
					case errCh <- fmt.Errorf("status code %d", code):
					default:
					}
					return
				}
				if offset < 0 || offset > int64(len(data)) {
					select {
					case errCh <- fmt.Errorf("status offset %d out of range", offset):
					default:
					}
					return
				}
			}
		}()
	}
	const part = 512
	for offset := 0; offset < len(data); offset += part {
		if code := uploadTestPart(s, raw, sig, int64(offset), data[offset:offset+part]); code != http.StatusOK {
			t.Fatalf("upload offset %d status = %d", offset, code)
		}
	}
	if w := servePublisherRequest(s, "POST", "/freeze", nil, raw, sig); w.Code != http.StatusOK {
		t.Fatalf("freeze status = %d, body = %s", w.Code, w.Body.String())
	}
	close(stop)
	readers.Wait()
	select {
	case err := <-errCh:
		t.Fatal(err)
	default:
	}
	if code, offset := statusCall(s, raw, sig, 0); code != http.StatusOK || offset != int64(len(data)) {
		t.Fatalf("status after freeze = %d/%d; want 200/%d", code, offset, len(data))
	}
}

type blockingStore struct {
	mu      sync.Mutex
	objects map[string][]byte
	started chan struct{}
	release chan struct{}
	once    sync.Once
}

func newBlockingStore() *blockingStore {
	return &blockingStore{
		objects: map[string][]byte{},
		started: make(chan struct{}),
		release: make(chan struct{}),
	}
}

func (b *blockingStore) PutFile(ctx context.Context, key, localPath, contentType string) error {
	b.once.Do(func() { close(b.started) })
	<-b.release
	data, err := os.ReadFile(localPath)
	if err != nil {
		return err
	}
	return b.PutBytes(ctx, key, data, contentType)
}

func (b *blockingStore) PutBytes(_ context.Context, key string, data []byte, _ string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.objects[key] = append([]byte(nil), data...)
	return nil
}

func (b *blockingStore) GetBytes(_ context.Context, key string) ([]byte, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	data, ok := b.objects[key]
	if !ok {
		return nil, errObjectNotFound
	}
	return append([]byte(nil), data...), nil
}

func (b *blockingStore) Exists(_ context.Context, key string) (bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	_, ok := b.objects[key]
	return ok, nil
}

func (b *blockingStore) Delete(_ context.Context, key string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.objects, key)
	return nil
}

func (b *blockingStore) Head(ctx context.Context, key string) (int64, error) {
	data, err := b.GetBytes(ctx, key)
	return int64(len(data)), err
}

func (b *blockingStore) GetTo(ctx context.Context, key string, out io.Writer) error {
	data, err := b.GetBytes(ctx, key)
	if err != nil {
		return err
	}
	_, err = out.Write(data)
	return err
}

func TestStatusAvailableDuringSlowStoreSealAndReportsSealedSize(t *testing.T) {
	s, raw, sig, _ := newUploadFixture(t, 3, []byte("abc"), false)
	s.Store = &StoreConfig{Bucket: "test"}
	store := newBlockingStore()
	s.objects = store
	stageTestCandidate(t, s, raw, sig)
	if code := uploadTestPart(s, raw, sig, 0, []byte("abc")); code != http.StatusOK {
		t.Fatalf("upload status = %d", code)
	}

	sealDone := make(chan int, 1)
	go func() {
		w := servePublisherRequest(s, "POST", "/seal", nil, raw, sig)
		sealDone <- w.Code
	}()
	select {
	case <-store.started:
	case <-time.After(2 * time.Second):
		t.Fatal("seal did not reach store upload")
	}
	statusDone := make(chan statusResult, 1)
	go func() {
		code, offset := statusCall(s, raw, sig, 0)
		statusDone <- statusResult{code: code, offset: offset}
	}()
	select {
	case res := <-statusDone:
		if res.code != http.StatusOK || res.offset != 3 {
			t.Fatalf("status during slow seal = %d/%d; want 200/3", res.code, res.offset)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("/status blocked during slow store seal")
	}
	close(store.release)
	select {
	case code := <-sealDone:
		if code != http.StatusOK {
			t.Fatalf("seal status = %d", code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("seal did not finish")
	}
	if code, offset := statusCall(s, raw, sig, 0); code != http.StatusOK || offset != 3 {
		t.Fatalf("status after sealed cleanup = %d/%d; want 200/3 from marker", code, offset)
	}
}
