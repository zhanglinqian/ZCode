package publisher

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRetryAndResume(t *testing.T) {
	path := filepath.Join(t.TempDir(), "artifact")
	for _, part := range []struct {
		offset int64
		data   string
	}{{0, "abc"}, {0, "abc"}, {3, "def"}} {
		if err := appendPart(path, part.offset, 6, []byte(part.data)); err != nil {
			t.Fatal(err)
		}
	}
	if err := appendPart(path, 0, 6, []byte("xxx")); err == nil {
		t.Fatal("conflicting retry accepted")
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != "abcdef" {
		t.Fatal(string(got), err)
	}
}
