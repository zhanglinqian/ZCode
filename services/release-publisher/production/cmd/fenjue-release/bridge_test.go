package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBridgeHelperUsesPrivateLoopbackControl(t *testing.T) {
	directory := t.TempDir()
	t.Setenv("FENJUE_RELEASE_UPLOAD_CONTROL_DIR", directory)
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	token := strings.Repeat("a", 64)
	peerID := strings.Repeat("b", 32)
	descriptorPath := filepath.Join(directory, "run.json")
	requests := make(chan string, 3)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.URL.Path
		var body map[string]any
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer "+token ||
			json.NewDecoder(r.Body).Decode(&body) != nil || body["runId"] != "run-1" {
			t.Error("unexpected bridge control request")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.URL.Path == "/prepare" {
			if body["peerDeviceId"] != peerID || body["expiresAt"] == nil {
				t.Error("missing prepare fields")
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"descriptorPath": descriptorPath})
		}
	}))
	defer server.Close()
	contents, err := json.Marshal(map[string]string{"endpoint": server.URL, "capability": token})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, "control.json"), contents, 0600); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	for _, command := range []string{"prepare", "renew", "stop"} {
		args := []string{"bridge", command, "-run-id", "run-1"}
		if command == "prepare" {
			args = append(args, "-peer-device-id", peerID, "-expires-at", time.Now().Add(time.Hour).Format(time.RFC3339))
		}
		if err := run(args, &stdout, &stderr); err != nil {
			t.Fatal(err)
		}
	}
	if stdout.String() != descriptorPath+"\n" || stderr.Len() != 0 {
		t.Fatal("helper output must contain only the descriptor path")
	}
	close(requests)
	for _, want := range []string{"/prepare", "/renew", "/stop"} {
		if actual := <-requests; actual != want {
			t.Fatalf("expected control endpoint %s, got %s", want, actual)
		}
	}
}
