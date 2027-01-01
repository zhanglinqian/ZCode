package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStartupPendingGate(t *testing.T) {
	for _, name := range []string{"", "pending-switch.json", "pending-seal.json"} {
		t.Run("intent="+name, func(t *testing.T) {
			root := t.TempDir()
			configPath := filepath.Join(root, "config.json")
			config, err := json.Marshal(map[string]string{"Root": root})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(configPath, config, 0600); err != nil {
				t.Fatal(err)
			}
			if name != "" {
				// 不可解析的 intent 也必须阻止启动，门禁应先于 Recover 的解析。
				if err := os.WriteFile(filepath.Join(root, name), []byte("incomplete"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			_, err = loadService(context.Background(), configPath, true, false)
			if name == "" {
				if err != nil {
					t.Fatal(err)
				}
			} else if err == nil || !strings.Contains(err.Error(), "recovery required: "+name) {
				t.Fatalf("startup error = %v, want pending gate for %s", err, name)
			}
		})
	}
}

// seal 对账遇到同时存在的 switch intent 必须先报告 switch，且不触碰任何 intent。
func TestOfflineResumeRejectsSwitchIntent(t *testing.T) {
	root := t.TempDir()
	configPath := filepath.Join(root, "config.json")
	if err := os.WriteFile(configPath, []byte(mustConfig(root)), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pending-switch.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pending-seal.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	log.SetOutput(&out)
	defer log.SetOutput(os.Stderr)
	for _, action := range []string{"resume", "abort"} {
		err := offlineReconcile(context.Background(), configPath, "seal", action)
		if err == nil || !strings.Contains(err.Error(), "switch recovery required") {
			t.Fatalf("offline seal %s error = %v", action, err)
		}
	}
	for _, name := range []string{"pending-switch.json", "pending-seal.json"} {
		if _, err := os.Stat(filepath.Join(root, name)); err != nil {
			t.Fatal(name, "was removed", err)
		}
	}
}

// 没有 Store 的配置在 -require-store 下必须拒绝启动；默认不要求 Store，保持本地目录行为。
// 配置了 Store 时启动日志只做非秘密复核：endpoint/bucket/prefix 出现，AccessKey/SecretKey 不出现。
func TestRequireStoreGate(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "0")
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	withStore, err := json.Marshal(map[string]any{"Root": t.TempDir(), "Store": map[string]string{"Endpoint": server.URL, "Bucket": "fenjue-dist", "Prefix": "rel", "AccessKey": "AKLEAKPROBE", "SecretKey": "sk-secret-value"}})
	if err != nil {
		t.Fatal(err)
	}
	storePath := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(storePath, withStore, 0600); err != nil {
		t.Fatal(err)
	}
	localPath := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(localPath, []byte(mustJSON(t.TempDir())), 0600); err != nil {
		t.Fatal(err)
	}

	if _, err := loadService(context.Background(), localPath, false, true); err == nil || !strings.Contains(err.Error(), "store required") {
		t.Fatalf("-require-store without Store error = %v", err)
	}
	if _, err := loadService(context.Background(), localPath, false, false); err != nil {
		t.Fatalf("default startup without Store failed: %v", err)
	}
	var out bytes.Buffer
	log.SetOutput(&out)
	defer log.SetOutput(os.Stderr)
	if _, err := loadService(context.Background(), storePath, false, true); err != nil {
		t.Fatalf("-require-store with Store failed: %v", err)
	}
	for _, want := range []string{"bucket=fenjue-dist", "prefix=rel", "endpoint=" + server.URL} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("startup log %q missing %q", out.String(), want)
		}
	}
	for _, secret := range []string{"AKLEAKPROBE", "sk-secret-value"} {
		if strings.Contains(out.String(), secret) {
			t.Fatalf("startup log leaked credential %q: %q", secret, out.String())
		}
	}
}

// reconcile 子命令只接受 switch|seal 与 resume|abort 的组合，且必须恰好一个 CONFIG。
func TestParseReconcile(t *testing.T) {
	for _, tc := range []struct {
		args        []string
		kind, act   string
		config      string
		expectError bool
	}{
		{args: []string{"-kind", "switch", "cfg.json"}, kind: "switch", act: "resume", config: "cfg.json"},
		{args: []string{"--kind", "seal", "--action", "abort", "cfg.json"}, kind: "seal", act: "abort", config: "cfg.json"},
		{args: []string{"-kind", "switch", "-action", "resume", "cfg.json"}, kind: "switch", act: "resume", config: "cfg.json"},
		{args: []string{"-kind", "switch", "-action", "abort", "cfg.json"}, kind: "switch", act: "abort", config: "cfg.json"},
		{args: []string{"-kind", "", "cfg.json"}, expectError: true},
		{args: []string{"-kind", "other", "cfg.json"}, expectError: true},
		{args: []string{"-kind", "switch", "-action", "retry", "cfg.json"}, expectError: true},
		{args: []string{"-kind", "switch"}, expectError: true},
		{args: []string{"-kind", "switch", "a.json", "b.json"}, expectError: true},
	} {
		kind, action, config, err := parseReconcile(tc.args)
		if tc.expectError {
			if err == nil {
				t.Fatalf("%v: expected error, got %q/%q/%q", tc.args, kind, action, config)
			}
			continue
		}
		if err != nil || kind != tc.kind || action != tc.act || config != tc.config {
			t.Fatalf("%v: got %q/%q/%q err=%v, want %q/%q/%q", tc.args, kind, action, config, err, tc.kind, tc.act, tc.config)
		}
	}
}

// reconcile 对不存在的 intent 幂等成功；对未知 kind/action 报错且不触碰 intent。
func TestOfflineReconcileWithoutIntentIsNoop(t *testing.T) {
	root := t.TempDir()
	configPath := filepath.Join(root, "config.json")
	if err := os.WriteFile(configPath, []byte(mustJSON(root)), 0600); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"switch", "seal"} {
		for _, action := range []string{"resume", "abort"} {
			if err := offlineReconcile(context.Background(), configPath, kind, action); err != nil {
				t.Fatalf("reconcile %s/%s without intent = %v", kind, action, err)
			}
		}
	}
	if err := offlineReconcile(context.Background(), configPath, "other", "resume"); err == nil {
		t.Fatal("unknown kind accepted")
	}
	if err := os.WriteFile(filepath.Join(root, "pending-switch.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := offlineReconcile(context.Background(), configPath, "switch", "retry"); err == nil {
		t.Fatal("unknown action accepted")
	}
	if _, err := os.Stat(filepath.Join(root, "pending-switch.json")); err != nil {
		t.Fatal("intent removed by rejected action", err)
	}
}

// 读取失败与畸形配置返回错误而不是 panic。
func TestLoadServiceRejectsBadConfig(t *testing.T) {
	if _, err := loadService(context.Background(), filepath.Join(t.TempDir(), "missing.json"), false, false); err == nil {
		t.Fatal("missing config accepted")
	}
	bad := filepath.Join(t.TempDir(), "bad.json")
	if err := os.WriteFile(bad, []byte("{not json"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadService(context.Background(), bad, false, false); err == nil {
		t.Fatal("malformed config accepted")
	}
}

func mustJSON(root string) string {
	b, err := json.Marshal(map[string]string{"Root": root})
	if err != nil {
		panic(err)
	}
	return string(b)
}

func mustConfig(root string) []byte {
	b, err := json.Marshal(map[string]any{"Root": root, "Store": map[string]string{"Bucket": "b"}})
	if err != nil {
		panic(err)
	}
	return b
}
