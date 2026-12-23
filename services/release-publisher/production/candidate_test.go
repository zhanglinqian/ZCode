package publisher

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestSealCandidate(t *testing.T) {
	root := t.TempDir()
	web := filepath.Join(root, "web")
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	raw := []byte(fmt.Sprintf(`{"platform":"windows-x64","version":"1","files":[{"path":"app.exe","size":3,"sha256":"%x"}]}`, sha256.Sum256([]byte("abc"))))
	dir := filepath.Join(root, fmt.Sprintf("%x", sha256.Sum256(raw)))
	if err = os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "app.exe"), []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = SealCandidate(root, web, func(string) (ed25519.PublicKey, error) { return pub, nil }, raw, ed25519.Sign(priv, raw)); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(web, "1", "windows-x64", "app.exe"))
	if err != nil || string(b) != "abc" {
		t.Fatal(err)
	}
	artifactPath := filepath.Join(web, "1", "windows-x64", "app.exe")
	info, err := os.Stat(artifactPath)
	if err != nil || info.Mode().Perm() != 0644 {
		t.Fatalf("artifact mode = %v, err = %v; want 0644", info.Mode().Perm(), err)
	}
	info, err = os.Stat(filepath.Dir(artifactPath))
	if err != nil || info.Mode().Perm() != 0755 {
		t.Fatalf("platform directory mode = %v, err = %v; want 0755", info.Mode().Perm(), err)
	}
}
