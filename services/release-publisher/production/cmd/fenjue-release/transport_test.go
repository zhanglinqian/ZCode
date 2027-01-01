package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func fakeResponse(r *http.Request, body string) *http.Response {
	return &http.Response{
		StatusCode: http.StatusOK,
		Status:     "200 OK",
		Header:     make(http.Header),
		Body:       io.NopCloser(strings.NewReader(body)),
		Request:    r,
	}
}

func mustURL(t *testing.T, raw string) *url.URL {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func writePEMCert(t *testing.T, cert *x509.Certificate) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "ca.pem")
	writeFile(t, path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw}))
	return path
}

func writeClientKeyPair(t *testing.T) (string, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "fenjue-release-test"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	certPath := filepath.Join(dir, "client.crt")
	keyPath := filepath.Join(dir, "client.key")
	writeFile(t, certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
	writeFile(t, keyPath, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}))
	return certPath, keyPath
}

func writeReleaseKeySeed(t *testing.T) string {
	t.Helper()
	seed := make([]byte, ed25519.SeedSize)
	if _, err := rand.Read(seed); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "release.key")
	writeFile(t, path, seed)
	return path
}

func signedManifestForPayload(t *testing.T, name string, payload []byte) signed {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(payload)
	m := manifest{
		Platform: "linux-x64",
		Version:  "1",
		Files: []artifact{{
			Path:   name,
			Size:   int64(len(payload)),
			SHA256: hex.EncodeToString(sum[:]),
		}},
	}
	s, err := signManifest(priv, m)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestNewConfigSeparatesDirectControlAndUploadClients(t *testing.T) {
	var mu sync.Mutex
	var requests []string
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		requests = append(requests, r.Method+" "+r.URL.RequestURI())
		mu.Unlock()
		fmt.Fprint(w, "ok")
	}))
	defer server.Close()

	caPath := writePEMCert(t, server.Certificate())
	certPath, keyPath := writeClientKeyPair(t)
	// 即使环境里有代理变量，control/upload 在无 descriptor 时都必须直连且互不共享 transport。
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	t.Setenv("ALL_PROXY", "http://127.0.0.1:1")

	cfg, err := newConfig(server.URL, caPath, certPath, keyPath, "", t.TempDir(), "fenjue")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.client == nil || cfg.uploadClient == nil || cfg.client == cfg.uploadClient {
		t.Fatalf("expected separate control and upload clients: %#v", cfg)
	}
	controlTransport, ok := cfg.client.Transport.(*http.Transport)
	if !ok || controlTransport.Proxy != nil {
		t.Fatalf("control transport must set Proxy=nil: %#v", cfg.client.Transport)
	}
	uploadTransport, ok := cfg.uploadClient.Transport.(*http.Transport)
	if !ok || uploadTransport.Proxy != nil {
		t.Fatalf("upload transport without descriptor must stay direct with Proxy=nil: %#v", cfg.uploadClient.Transport)
	}
	if cfg.client.Transport == cfg.uploadClient.Transport {
		t.Fatal("control and upload clients share a transport")
	}
	if controlTransport.TLSClientConfig == uploadTransport.TLSClientConfig {
		t.Fatal("control and upload clients share a TLS config")
	}

	body, err := cfg.do("GET", "/probe", nil, signed{})
	if err != nil || body != "ok" {
		t.Fatalf("control request did not bypass proxy environment: %q %v", body, err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 1 || requests[0] != "GET /probe" {
		t.Fatalf("unexpected requests: %v", requests)
	}
}

func TestUploadClientIsUsedOnlyForUploadPut(t *testing.T) {
	payload := []byte("hello")
	s := signedManifestForPayload(t, "app.zip", payload)
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "app.zip"), payload)

	var mu sync.Mutex
	var controlCalls, uploadCalls []string
	uploaded := false
	control := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		mu.Lock()
		controlCalls = append(controlCalls, r.Method+" "+r.URL.RequestURI())
		done := uploaded
		mu.Unlock()
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/status":
			offset := 0
			if done {
				offset = len(payload)
			}
			return fakeResponse(r, fmt.Sprintf(`{"offset":%d}`, offset)), nil
		case r.Method == http.MethodPut && r.URL.Path == "/sidecar":
			return fakeResponse(r, "ok"), nil
		default:
			return nil, fmt.Errorf("unexpected control call: %s %s", r.Method, r.URL.RequestURI())
		}
	})
	upload := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		mu.Lock()
		uploadCalls = append(uploadCalls, r.Method+" "+r.URL.RequestURI())
		mu.Unlock()
		if r.Method != http.MethodPut || r.URL.Path != "/upload" {
			return nil, fmt.Errorf("unexpected upload call: %s %s", r.Method, r.URL.RequestURI())
		}
		if _, err := io.Copy(io.Discard, r.Body); err != nil {
			return nil, err
		}
		mu.Lock()
		uploaded = true
		mu.Unlock()
		return fakeResponse(r, ""), nil
	})

	out := &bytes.Buffer{}
	c := &config{
		endpoint:     mustURL(t, "https://publisher.test"),
		state:        t.TempDir(),
		out:          out,
		client:       &http.Client{Transport: control},
		uploadClient: &http.Client{Transport: upload},
	}
	if err := c.upload(s, dir); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), fmt.Sprintf("app.zip %d", len(payload))) {
		t.Fatalf("unexpected upload output %q", out.String())
	}
	if _, err := c.do("PUT", "/sidecar?name=notes", []byte("x"), s); err != nil {
		t.Fatal(err)
	}
	if err := c.progress(s); err != nil {
		t.Fatal(err)
	}

	mu.Lock()
	defer mu.Unlock()
	wantControl := "GET /status?file=0,PUT /sidecar?name=notes,GET /status?file=0"
	if got := strings.Join(controlCalls, ","); got != wantControl {
		t.Fatalf("control calls = %q, want %q", got, wantControl)
	}
	if got := strings.Join(uploadCalls, ","); got != "PUT /upload?file=0&offset=0" {
		t.Fatalf("upload calls = %q", got)
	}
}

func TestRequestsPropagateContext(t *testing.T) {
	out := filepath.Join(t.TempDir(), "artifact")
	cases := []struct {
		name string
		call func(*config) error
	}{
		{
			name: "do",
			call: func(c *config) error {
				_, err := c.do("GET", "/status?file=0", nil, signed{})
				return err
			},
		},
		{
			name: "receive",
			call: func(c *config) error {
				return c.receive("GET", "/artifact?file=0", signed{}, out)
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			started := make(chan struct{})
			var once sync.Once
			transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				once.Do(func() { close(started) })
				<-r.Context().Done()
				return nil, r.Context().Err()
			})
			c := &config{
				endpoint: mustURL(t, "https://publisher.test"),
				ctx:      ctx,
				out:      &bytes.Buffer{},
				client:   &http.Client{Transport: transport},
			}
			done := make(chan error, 1)
			go func() { done <- tc.call(c) }()
			select {
			case <-started:
			case <-time.After(2 * time.Second):
				t.Fatal("request did not reach transport")
			}
			cancel()
			select {
			case err := <-done:
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("got %v, want context.Canceled", err)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("request did not stop on context cancellation")
			}
		})
	}
}

func TestUploadCancelDoesNotQueryStatusAgain(t *testing.T) {
	payload := []byte("hello")
	s := signedManifestForPayload(t, "app.zip", payload)
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "app.zip"), payload)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	statusCalls := 0
	started := make(chan struct{})
	var once sync.Once
	control := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method != http.MethodGet || r.URL.Path != "/status" {
			return nil, fmt.Errorf("unexpected control call: %s %s", r.Method, r.URL.RequestURI())
		}
		mu.Lock()
		statusCalls++
		mu.Unlock()
		return fakeResponse(r, `{"offset":0}`), nil
	})
	upload := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method != http.MethodPut || r.URL.Path != "/upload" {
			return nil, fmt.Errorf("unexpected upload call: %s %s", r.Method, r.URL.RequestURI())
		}
		once.Do(func() { close(started) })
		<-r.Context().Done()
		return nil, r.Context().Err()
	})
	c := &config{
		endpoint:     mustURL(t, "https://publisher.test"),
		ctx:          ctx,
		state:        t.TempDir(),
		out:          &bytes.Buffer{},
		client:       &http.Client{Transport: control},
		uploadClient: &http.Client{Transport: upload},
	}
	done := make(chan error, 1)
	go func() { done <- c.upload(s, dir) }()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("upload PUT did not start")
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("got %v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("upload did not stop on context cancellation")
	}
	mu.Lock()
	defer mu.Unlock()
	if statusCalls != 1 {
		t.Fatalf("status calls = %d, want 1 (cancel must not trigger status fallback)", statusCalls)
	}
}

func TestApplyDeadline(t *testing.T) {
	future := time.Now().Add(time.Hour).UTC().Truncate(time.Second)
	ctx, cancel, err := applyDeadline(context.Background(), future.Format(time.RFC3339Nano))
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()
	got, ok := ctx.Deadline()
	if !ok || !got.Equal(future) {
		t.Fatalf("deadline = %v (%v), want %v", got, ok, future)
	}

	if _, _, err := applyDeadline(context.Background(), "not-a-time"); err == nil || !strings.Contains(err.Error(), "deadline-at") {
		t.Fatalf("invalid deadline error = %v", err)
	}

	past := time.Now().Add(-time.Second).UTC().Format(time.RFC3339Nano)
	ctx, cancel, err = applyDeadline(context.Background(), past)
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()
	if !errors.Is(ctx.Err(), context.DeadlineExceeded) {
		t.Fatalf("past deadline context error = %v", ctx.Err())
	}
}

func TestRunContextHonorsDeadlineAt(t *testing.T) {
	var mu sync.Mutex
	requests := 0
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		requests++
		mu.Unlock()
		select {
		case <-r.Context().Done():
		case <-time.After(2 * time.Second):
		}
	}))
	defer server.Close()

	caPath := writePEMCert(t, server.Certificate())
	certPath, keyPath := writeClientKeyPair(t)
	releaseKeyPath := writeReleaseKeySeed(t)
	args := func(deadlineAt string) []string {
		return []string{
			"-endpoint", server.URL,
			"-ca", caPath,
			"-cert", certPath,
			"-key", keyPath,
			"-release-key", releaseKeyPath,
			"-state", t.TempDir(),
			"-deadline-at", deadlineAt,
			"pending",
		}
	}

	t.Run("future", func(t *testing.T) {
		deadline := time.Now().Add(250 * time.Millisecond)
		start := time.Now()
		err := runContext(context.Background(), args(deadline.UTC().Format(time.RFC3339Nano)), io.Discard, io.Discard)
		elapsed := time.Since(start)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("run error = %v, want context.DeadlineExceeded", err)
		}
		if elapsed < 100*time.Millisecond || elapsed > 3*time.Second {
			t.Fatalf("deadline elapsed %v, expected around 250ms", elapsed)
		}
		mu.Lock()
		defer mu.Unlock()
		if requests != 1 {
			t.Fatalf("requests = %d, want 1", requests)
		}
	})

	t.Run("past", func(t *testing.T) {
		mu.Lock()
		before := requests
		mu.Unlock()
		past := time.Now().Add(-time.Second).UTC().Format(time.RFC3339Nano)
		err := runContext(context.Background(), args(past), io.Discard, io.Discard)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("run error = %v, want context.DeadlineExceeded", err)
		}
		mu.Lock()
		defer mu.Unlock()
		if requests != before {
			t.Fatalf("expired deadline issued a request: %d -> %d", before, requests)
		}
	})
}

func TestMainSignalCancelsRequest(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("SIGINT semantics differ on Windows")
	}
	goBin, err := exec.LookPath("go")
	if err != nil {
		t.Skip("go tool unavailable")
	}
	bin := filepath.Join(t.TempDir(), "fenjue-release")
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	build := exec.Command(goBin, "build", "-o", bin, ".")
	build.Dir = wd
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build fenjue-release: %v\n%s", err, out)
	}

	requested := make(chan struct{}, 1)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case requested <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	}))
	defer server.Close()

	caPath := writePEMCert(t, server.Certificate())
	certPath, keyPath := writeClientKeyPair(t)
	cmd := exec.Command(bin,
		"-endpoint", server.URL,
		"-ca", caPath,
		"-cert", certPath,
		"-key", keyPath,
		"-release-key", writeReleaseKeySeed(t),
		"-state", t.TempDir(),
		"pending",
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	cmd.Stdout = io.Discard
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
	})
	select {
	case <-requested:
	case <-time.After(5 * time.Second):
		t.Fatal("CLI did not send the request")
	}
	if err := cmd.Process.Signal(os.Interrupt); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("signal cancellation exited with status 0")
		}
		stderrText := stderr.String()
		if !strings.Contains(stderrText, "signal received") && !strings.Contains(stderrText, "context canceled") {
			t.Fatalf("stderr does not report cancellation: %q", stderrText)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("CLI did not exit after SIGINT")
	}
}
