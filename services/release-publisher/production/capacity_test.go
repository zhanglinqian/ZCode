package publisher

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReservation(t *testing.T) {
	root := t.TempDir()
	files := []artifact{{Path: "file", Size: 8}}
	if err := reserve(root, "a", files, diskReserve+10); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "a"), 0700); err != nil {
		t.Fatal(err)
	}
	if reserve(root, "b", files, diskReserve+10) == nil {
		t.Fatal("overcommitted")
	}
	if err := reserve(root, "a", files, diskReserve+10); err != nil {
		t.Fatal(err)
	}
}
