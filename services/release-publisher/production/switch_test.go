package publisher

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestSwitchRecovery(t *testing.T) {
	s := Service{Root: t.TempDir(), Web: t.TempDir()}
	v := transition{Platform: "windows-x64", Version: "1", Digest: hashBytes([]byte("one")), Operation: "promote", Actor: "publisher", Channel: "stable"}
	p := filepath.Join(s.Web, "1", v.Platform, entries[v.Platform])
	if e := atomicFile(p, []byte("one"), 0644); e != nil {
		t.Fatal(e)
	}
	if e := s.apply(context.Background(), v, false); e != nil {
		t.Fatal(e)
	}
	b, _ := json.Marshal(v)
	if e := atomicFile(filepath.Join(s.Root, "pending-switch.json"), b, 0600); e != nil {
		t.Fatal(e)
	}
	if e := s.Recover(context.Background()); e != nil {
		t.Fatal(e)
	}
	v.Version = "2"
	v.Digest = hashBytes([]byte("two"))
	if e := atomicFile(filepath.Join(s.Web, "2", v.Platform, entries[v.Platform]), []byte("two"), 0644); e != nil {
		t.Fatal(e)
	}
	if s.apply(context.Background(), v, false) == nil {
		t.Fatal("stale switch accepted")
	}
	v.Expected = hashBytes([]byte("one"))
	if e := s.apply(context.Background(), v, false); e != nil {
		t.Fatal(e)
	}
	v.Expected = v.Digest
	v.Version = "1"
	v.Operation = "rollback"
	v.Digest = hashBytes([]byte("one"))
	if e := s.apply(context.Background(), v, false); e != nil {
		t.Fatal(e)
	}
	got, e := os.ReadFile(filepath.Join(s.Web, "current", v.Platform, entries[v.Platform]))
	if e != nil || string(got) != "one" {
		t.Fatal(e)
	}
}
