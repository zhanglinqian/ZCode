package publisher

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
)

func TestVerifyArtifact(t *testing.T) {
	p := filepath.Join(t.TempDir(), "app")
	if err := os.WriteFile(p, []byte("abc"), 0600); err != nil {
		t.Fatal(err)
	}
	h := sha256.Sum256([]byte("abc"))
	digest := hex.EncodeToString(h[:])
	if err := verifyArtifact(p, 3, digest); err != nil {
		t.Fatal(err)
	}
	if verifyArtifact(p, 4, digest) == nil || verifyArtifact(p, 3, "invalid") == nil {
		t.Fatal("accepted incorrect manifest")
	}
}
