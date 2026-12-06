package publisher

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestConcurrentUploadSeal(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	s := Service{Root: t.TempDir(), Web: filepath.Join(t.TempDir(), "www"), Key: pub, Identities: map[string][]string{"builder": {"windows-x64"}}}
	raw := []byte(fmt.Sprintf("{\"platform\":\"windows-x64\",\"version\":\"1\",\"files\":[{\"path\":\"installer.exe\",\"size\":3,\"sha256\":\"%x\"}]}", sha256.Sum256([]byte("abc"))))
	sig := ed25519.Sign(priv, raw)
	call := func(method, path, data string) int {
		r := httptest.NewRequest(method, path, strings.NewReader(data))
		r.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(raw))
		r.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(sig))
		r.Header.Set("X-Publisher-Identity", "builder")
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w.Code
	}
	if call("POST", "/stage", "") != 200 || call("PUT", "/upload?file=0&offset=0", "abc") != 200 {
		t.Fatal("upload failed")
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		if call("POST", "/seal", "") != 200 {
			t.Error("seal failed")
		}
	}()
	go func() {
		defer wg.Done()
		c := call("PUT", "/upload?file=0&offset=0", "abc")
		if c != 200 && c != 409 {
			t.Error(c)
		}
	}()
	wg.Wait()
	if call("PUT", "/upload?file=0&offset=0", "abc") != 409 {
		t.Fatal("sealed candidate writable")
	}
}
