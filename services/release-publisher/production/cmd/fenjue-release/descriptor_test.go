package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func testDescriptor(endpoint string) uploadDescriptor {
	return uploadDescriptor{
		RunID: "run-123", ProxyEndpoint: endpoint, PeerDeviceID: "peer-123",
		PublisherAuthority: "10.9.0.6:8443", Capability: strings.Repeat("ab", 32),
		ExpiresAt:  time.Now().Add(time.Hour).UnixMilli(),
		LeaseEpoch: 1, LeaseDeadline: time.Now().Add(time.Minute).UnixMilli(),
	}
}

func replaceDescriptor(t *testing.T, path string, descriptor uploadDescriptor) {
	t.Helper()
	raw, err := json.Marshal(descriptor)
	if err != nil {
		t.Fatal(err)
	}
	replacement := path + ".new"
	if err := os.WriteFile(replacement, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, path); err != nil {
		t.Fatal(err)
	}
}

func TestManagedUploadFallback(t *testing.T) {
	for _, tc := range []struct {
		name                   string
		connectCode            int
		hostCode               int
		hostBody               string
		updateDuringStatus     func(*uploadDescriptor)
		wantHost, wantFallback bool
	}{
		{name: "resume", connectCode: 502, hostCode: 200, hostBody: `{"failure":"connectivity"}`, wantHost: true, wantFallback: true},
		{name: "denied CONNECT", connectCode: 403},
		{name: "denied status", connectCode: 502, hostCode: 403, wantHost: true},
		{name: "missing status", connectCode: 502, hostCode: 404, wantHost: true},
		{name: "Host disconnects", connectCode: 502, wantHost: true},
		{name: "redirect", connectCode: 502, hostCode: 307, wantHost: true},
		{name: "null failure", connectCode: 502, hostCode: 200, hostBody: `{"failure":null}`, wantHost: true},
		{name: "unknown failure", connectCode: 502, hostCode: 200, hostBody: `{"failure":"other"}`, wantHost: true},
		{name: "renewed lease", connectCode: 502, hostCode: 200, hostBody: `{"failure":"connectivity"}`, wantHost: true, wantFallback: true,
			updateDuringStatus: func(d *uploadDescriptor) { d.LeaseEpoch++; d.LeaseDeadline += 1000 }},
		{name: "replaced capability", connectCode: 502, hostCode: 200, hostBody: `{"failure":"connectivity"}`, wantHost: true,
			updateDuringStatus: func(d *uploadDescriptor) { d.LeaseEpoch++; d.Capability = strings.Repeat("cd", 32) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "descriptor.json")
			var connects, checks, redirects atomic.Int32
			var descriptor uploadDescriptor
			host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/redirected" {
					redirects.Add(1)
					return
				}
				if r.Header.Get("Proxy-Authorization") != "Bearer "+descriptor.Capability || r.Header.Get("Authorization") != "" {
					t.Error("missing or misplaced proxy authorization")
				}
				if r.Method == http.MethodConnect {
					connects.Add(1)
					if r.RequestURI != descriptor.PublisherAuthority {
						t.Errorf("unexpected CONNECT authority %q", r.RequestURI)
					}
					w.WriteHeader(tc.connectCode)
					return
				}
				checks.Add(1)
				if r.Method != http.MethodGet || r.RequestURI != "/release-upload/run-123/status" {
					t.Errorf("unexpected Host status request %s %s", r.Method, r.RequestURI)
				}
				if tc.hostCode == 0 {
					conn, _, err := w.(http.Hijacker).Hijack()
					if err != nil {
						t.Error(err)
						return
					}
					conn.Close()
					return
				}
				if tc.updateDuringStatus != nil {
					next := descriptor
					tc.updateDuringStatus(&next)
					raw, _ := json.Marshal(next)
					if err := os.WriteFile(path+".new", raw, 0600); err != nil {
						t.Error(err)
					} else if err := os.Rename(path+".new", path); err != nil {
						t.Error(err)
					}
				}
				w.Header().Set("Location", "/redirected")
				w.WriteHeader(tc.hostCode)
				fmt.Fprint(w, tc.hostBody)
			}))
			defer host.Close()
			descriptor = testDescriptor(host.URL)
			replaceDescriptor(t, path, descriptor)

			var publisherCalls []string
			statuses := 0
			c := &config{
				endpoint: mustURL(t, "https://"+descriptor.PublisherAuthority), out: io.Discard,
				uploadClient: &http.Client{Transport: &http.Transport{}},
				client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					publisherCalls = append(publisherCalls, r.Method+" "+r.URL.RequestURI())
					if r.Header.Get("Proxy-Authorization") != "" {
						t.Error("proxy credential reached publisher")
					}
					if r.Method == http.MethodGet {
						statuses++
						if statuses == 2 {
							return fakeResponse(r, `{"offset":2}`), nil
						}
						return fakeResponse(r, `{"offset":0}`), nil
					}
					defer r.Body.Close()
					data, err := io.ReadAll(r.Body)
					if err != nil || string(data) != "llo" {
						t.Errorf("resumed PUT bytes = %q, error = %v", data, err)
					}
					return fakeResponse(r, ""), nil
				})},
			}
			dir := t.TempDir()
			payload := []byte("hello")
			writeFile(t, filepath.Join(dir, "app.zip"), payload)
			err := c.uploadWithDescriptor(signedManifestForPayload(t, "app.zip", payload), dir, path)
			if (err == nil) != tc.wantFallback {
				t.Fatalf("upload error = %v", err)
			}
			want := []string{"GET /status?file=0"}
			if tc.wantFallback {
				want = append(want, "GET /status?file=0", "PUT /upload?file=0&offset=2")
			}
			if !reflect.DeepEqual(publisherCalls, want) || connects.Load() != 1 || (checks.Load() == 1) != tc.wantHost || redirects.Load() != 0 {
				t.Fatalf("publisher requests %v, CONNECT %d, Host status %d, redirects %d", publisherCalls, connects.Load(), checks.Load(), redirects.Load())
			}
		})
	}
}

func TestManagedUploadTLSFailureAndLostResponse(t *testing.T) {
	for _, trustFixtureName := range []bool{false, true} {
		name := "certificate name mismatch"
		if trustFixtureName {
			name = "persisted PUT with lost response"
		}
		t.Run(name, func(t *testing.T) {
			var persisted, hostChecks atomic.Int32
			publisher := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, err := io.ReadAll(r.Body)
				if err != nil || string(body) != "hello" || r.Method != http.MethodPut || r.URL.Path != "/upload" || r.Header.Get("Proxy-Authorization") != "" {
					t.Error("publisher did not receive the expected PUT")
				}
				persisted.Store(int32(len(body)))
				conn, _, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				conn.Close()
			}))
			defer publisher.Close()
			host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodConnect {
					hostChecks.Add(1)
					fmt.Fprint(w, `{"failure":"connectivity"}`)
					return
				}
				upstream, err := net.DialTimeout("tcp", publisher.Listener.Addr().String(), time.Second)
				if err != nil {
					t.Error(err)
					return
				}
				defer upstream.Close()
				conn, buffered, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				defer conn.Close()
				fmt.Fprint(buffered, "HTTP/1.1 200 Connection Established\r\n\r\n")
				if err := buffered.Flush(); err != nil {
					return
				}
				uploadDone := make(chan struct{})
				go func() {
					defer close(uploadDone)
					io.Copy(upstream, buffered)
					upstream.Close()
				}()
				io.Copy(conn, upstream)
				conn.Close()
				<-uploadDone
			}))
			defer host.Close()
			pool := x509.NewCertPool()
			pool.AddCert(publisher.Certificate())
			tlsConfig := &tls.Config{RootCAs: pool}
			if trustFixtureName {
				// 仅测试证书使用 httptest 的本机 IP SAN。
				tlsConfig.ServerName = "127.0.0.1"
			}
			var statuses int
			c := &config{
				endpoint: mustURL(t, "https://"+publisherAuthority), out: io.Discard,
				uploadClient: &http.Client{Transport: &http.Transport{TLSClientConfig: tlsConfig}},
				client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					if r.Method != http.MethodGet || r.URL.Path != "/status" {
						return nil, fmt.Errorf("unexpected direct publisher request %s %s", r.Method, r.URL.Path)
					}
					statuses++
					return fakeResponse(r, fmt.Sprintf(`{"offset":%d}`, persisted.Load())), nil
				})},
			}
			dir := t.TempDir()
			path := filepath.Join(dir, "descriptor.json")
			replaceDescriptor(t, path, testDescriptor(host.URL))
			payload := []byte("hello")
			writeFile(t, filepath.Join(dir, "app.zip"), payload)
			err := c.uploadWithDescriptor(signedManifestForPayload(t, "app.zip", payload), dir, path)
			if trustFixtureName {
				if err != nil || statuses != 2 || hostChecks.Load() != 1 || persisted.Load() != int32(len(payload)) {
					t.Fatalf("lost response: err=%v, publisher status=%d, Host status=%d, bytes=%d", err, statuses, hostChecks.Load(), persisted.Load())
				}
			} else {
				var hostnameErr x509.HostnameError
				if !errors.As(err, &hostnameErr) || statuses != 1 || hostChecks.Load() != 0 || persisted.Load() != 0 {
					t.Fatalf("TLS failure: err=%v, publisher status=%d, Host status=%d, bytes=%d", err, statuses, hostChecks.Load(), persisted.Load())
				}
			}
		})
	}
}

func TestDescriptorValidation(t *testing.T) {
	valid := testDescriptor("http://127.0.0.1:12345")
	for _, tc := range []struct {
		name   string
		mutate func(*uploadDescriptor)
	}{
		{"proxy hostname", func(d *uploadDescriptor) { d.ProxyEndpoint = "http://localhost:12345" }},
		{"proxy path", func(d *uploadDescriptor) { d.ProxyEndpoint += "/status" }},
		{"proxy user info", func(d *uploadDescriptor) { d.ProxyEndpoint = "http://user@127.0.0.1:12345" }},
		{"publisher authority", func(d *uploadDescriptor) { d.PublisherAuthority = "10.9.0.6:443" }},
		{"run ID", func(d *uploadDescriptor) { d.RunID = "../other" }},
		{"short capability", func(d *uploadDescriptor) { d.Capability = "abc" }},
		{"zero epoch", func(d *uploadDescriptor) { d.LeaseEpoch = 0 }},
		{"expired lease", func(d *uploadDescriptor) { d.LeaseDeadline = time.Now().UnixMilli() }},
		{"lease outlives expiry", func(d *uploadDescriptor) { d.LeaseDeadline = d.ExpiresAt + 1 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := valid
			tc.mutate(&d)
			path := filepath.Join(t.TempDir(), "descriptor.json")
			replaceDescriptor(t, path, d)
			if _, err := readUploadDescriptor(path); !errors.Is(err, errInvalidUploadLease) {
				t.Fatalf("invalid descriptor accepted: %v", err)
			}
		})
	}
}

func TestDescriptorRejectsExposedPOSIXFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows descriptors use a Host-managed ACL")
	}
	path := filepath.Join(t.TempDir(), "descriptor.json")
	replaceDescriptor(t, path, testDescriptor("http://127.0.0.1:12345"))
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := readUploadDescriptor(path); !errors.Is(err, errInvalidUploadLease) {
		t.Fatalf("exposed descriptor accepted: %v", err)
	}
}

func TestDescriptorRenewalAndRollback(t *testing.T) {
	path := filepath.Join(t.TempDir(), "descriptor.json")
	d := testDescriptor("http://127.0.0.1:12345")
	replaceDescriptor(t, path, d)
	lease, err := watchUploadLease(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer lease.close()
	renewed := d
	renewed.LeaseEpoch++
	renewed.LeaseDeadline += 2000
	replaceDescriptor(t, path, renewed)
	if got, err := lease.refresh(); err != nil || got.LeaseEpoch != renewed.LeaseEpoch {
		t.Fatalf("renewal was not accepted: %v", err)
	}
	replaceDescriptor(t, path, d)
	if _, err := lease.refresh(); !errors.Is(err, errInvalidUploadLease) {
		t.Fatalf("epoch rollback was not rejected: %v", err)
	}
}

func TestManagedUploadCancellationDoesNotQueryStatus(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	connectStarted := make(chan struct{})
	var hostChecks atomic.Int32
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			hostChecks.Add(1)
			return
		}
		close(connectStarted)
		<-r.Context().Done()
	}))
	defer host.Close()
	var publisherChecks atomic.Int32
	c := &config{
		ctx: ctx, endpoint: mustURL(t, "https://"+publisherAuthority), out: io.Discard,
		uploadClient: &http.Client{Transport: &http.Transport{}},
		client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			publisherChecks.Add(1)
			return fakeResponse(r, `{"offset":0}`), nil
		})},
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "descriptor.json")
	replaceDescriptor(t, path, testDescriptor(host.URL))
	payload := []byte("hello")
	writeFile(t, filepath.Join(dir, "app.zip"), payload)
	s := signedManifestForPayload(t, "app.zip", payload)
	done := make(chan error, 1)
	go func() { done <- c.uploadWithDescriptor(s, dir, path) }()
	select {
	case <-connectStarted:
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("CONNECT did not reach Host")
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) || publisherChecks.Load() != 1 || hostChecks.Load() != 0 {
			t.Fatalf("cancel error=%v, publisher requests=%d, Host status=%d", err, publisherChecks.Load(), hostChecks.Load())
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancel did not stop CONNECT")
	}
}

func TestDescriptorFlagRequiresUpload(t *testing.T) {
	err := run([]string{"-proxy-descriptor", "host.json", "seal"}, io.Discard, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "requires a file and the upload command") {
		t.Fatalf("unexpected error %v", err)
	}
}

func TestDescriptorWatcherCancelsRevokedLease(t *testing.T) {
	path := filepath.Join(t.TempDir(), "descriptor.json")
	descriptor := testDescriptor("http://127.0.0.1:12345")
	replaceDescriptor(t, path, descriptor)
	lease, err := watchUploadLease(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer lease.close()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	select {
	case <-lease.ctx.Done():
		if !errors.Is(context.Cause(lease.ctx), errInvalidUploadLease) {
			t.Fatalf("unexpected cause %v", context.Cause(lease.ctx))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("descriptor removal did not cancel upload context")
	}
}

func TestManagedUploadStrictP2PConnectivityFailure(t *testing.T) {
	for _, tc := range []struct {
		name                string
		connectCode         int
		hostCode            int
		hostBody            string
		wantHost, wantRetry bool
	}{
		{name: "confirmed connectivity", connectCode: 502, hostCode: 200, hostBody: `{"failure":"connectivity"}`, wantHost: true, wantRetry: true},
		{name: "denied CONNECT", connectCode: 403},
		{name: "denied status", connectCode: 502, hostCode: 403, wantHost: true},
		{name: "missing status", connectCode: 502, hostCode: 404, wantHost: true},
		{name: "unknown failure", connectCode: 502, hostCode: 200, hostBody: `{"failure":"other"}`, wantHost: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "descriptor.json")
			var connects, checks atomic.Int32
			var descriptor uploadDescriptor
			host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Proxy-Authorization") != "Bearer "+descriptor.Capability || r.Header.Get("Authorization") != "" {
					t.Error("missing or misplaced proxy authorization")
				}
				if r.Method == http.MethodConnect {
					connects.Add(1)
					w.WriteHeader(tc.connectCode)
					return
				}
				checks.Add(1)
				w.WriteHeader(tc.hostCode)
				fmt.Fprint(w, tc.hostBody)
			}))
			defer host.Close()
			descriptor = testDescriptor(host.URL)
			replaceDescriptor(t, path, descriptor)

			var publisherCalls []string
			c := &config{
				endpoint: mustURL(t, "https://"+descriptor.PublisherAuthority), out: io.Discard,
				uploadClient: &http.Client{Transport: &http.Transport{}}, requireP2P: true,
				client: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					publisherCalls = append(publisherCalls, r.Method+" "+r.URL.RequestURI())
					if r.Method != http.MethodGet {
						t.Errorf("unexpected direct publisher request %s %s", r.Method, r.URL.RequestURI())
					}
					return fakeResponse(r, `{"offset":0}`), nil
				})},
			}
			dir := t.TempDir()
			payload := []byte("hello")
			writeFile(t, filepath.Join(dir, "app.zip"), payload)
			err := c.uploadWithDescriptor(signedManifestForPayload(t, "app.zip", payload), dir, path)
			if tc.wantRetry {
				if !errors.Is(err, errUploadConnectivity) || exitCode(err) != 75 {
					t.Fatalf("expected retry error with exit 75, got %v (exit %d)", err, exitCode(err))
				}
			} else if err == nil || errors.Is(err, errUploadConnectivity) || exitCode(err) != 1 {
				t.Fatalf("expected terminal error with exit 1, got %v (exit %d)", err, exitCode(err))
			}
			if !reflect.DeepEqual(publisherCalls, []string{"GET /status?file=0"}) || connects.Load() != 1 ||
				(checks.Load() == 1) != tc.wantHost {
				t.Fatalf("publisher requests %v, CONNECT %d, Host status %d", publisherCalls, connects.Load(), checks.Load())
			}
		})
	}
}

func TestStrictP2PForbidsDirectUpload(t *testing.T) {
	payload := []byte("hello")
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "app.zip"), payload)
	calls := 0
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		return nil, errors.New("unexpected request")
	})
	c := &config{
		endpoint: mustURL(t, "https://publisher.test"), out: io.Discard, requireP2P: true,
		client:       &http.Client{Transport: transport},
		uploadClient: &http.Client{Transport: transport},
	}
	err := c.upload(signedManifestForPayload(t, "app.zip", payload), dir)
	if err == nil || exitCode(err) != 1 || calls != 0 {
		t.Fatalf("direct upload was not rejected before network: err=%v exit=%d calls=%d", err, exitCode(err), calls)
	}
}

func TestRunContextStrictP2PRequiresDescriptor(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("strict upload without descriptor issued %s %s", r.Method, r.RequestURI)
	}))
	defer server.Close()
	caPath := writePEMCert(t, server.Certificate())
	certPath, keyPath := writeClientKeyPair(t)
	releaseKeyPath := writeReleaseKeySeed(t)
	state := t.TempDir()
	payload := []byte("hello")
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "app.zip"), payload)
	cfg, err := newConfig("https://"+publisherAuthority, caPath, certPath, keyPath, releaseKeyPath, state, "fenjue")
	if err != nil {
		t.Fatal(err)
	}
	s, err := signManifest(cfg.releaseKey, manifest{
		Platform: "linux-x64", Version: "1",
		Files: []artifact{{Path: "app.zip", Size: int64(len(payload)), SHA256: hex.EncodeToString(func() []byte {
			sum := sha256.Sum256(payload)
			return sum[:]
		}())}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := cfg.save("linux-x64", "1", false, s); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FENJUE_RELEASE_REQUIRE_P2P", "1")
	err = runContext(context.Background(), []string{
		"-endpoint", "https://" + publisherAuthority,
		"-ca", caPath, "-cert", certPath, "-key", keyPath,
		"-release-key", releaseKeyPath, "-state", state,
		"upload", "linux-x64", "1", dir,
	}, io.Discard, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "descriptor") || errors.Is(err, errUploadConnectivity) || exitCode(err) != 1 {
		t.Fatalf("strict upload without descriptor error = %v (exit %d)", err, exitCode(err))
	}
}

func TestExitCodeDistinguishesConnectivityRetry(t *testing.T) {
	if got := exitCode(errUploadConnectivity); got != 75 {
		t.Fatalf("connectivity exit = %d, want 75", got)
	}
	if got := exitCode(fmt.Errorf("wrapped: %w", errUploadConnectivity)); got != 75 {
		t.Fatalf("wrapped connectivity exit = %d, want 75", got)
	}
	for _, err := range []error{errors.New("terminal"), errInvalidUploadLease, context.Canceled, context.DeadlineExceeded} {
		if got := exitCode(err); got != 1 {
			t.Fatalf("exitCode(%v) = %d, want 1", err, got)
		}
	}
}
