package publisher

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func (f *fakeStore) Head(ctx context.Context, key string) (int64, error) {
	b, err := f.GetBytes(ctx, key)
	return int64(len(b)), err
}
func (f *fakeStore) GetTo(ctx context.Context, key string, w io.Writer) error {
	b, err := f.GetBytes(ctx, key)
	if err != nil {
		return err
	}
	_, err = w.Write(b)
	return err
}

type uncertainStore struct {
	*fakeStore
	journal string
	fail    string
	writes  []string
	deletes int
}

func (u *uncertainStore) PutFile(ctx context.Context, key, path, typ string) error {
	b, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return u.PutBytes(ctx, key, b, typ)
}
func (u *uncertainStore) PutBytes(ctx context.Context, key string, b []byte, typ string) error {
	if _, err := os.Stat(u.journal); err != nil {
		return err
	}
	u.writes = append(u.writes, key)
	if u.fail == "missing" {
		return errors.New("unavailable")
	}
	if err := u.fakeStore.PutBytes(ctx, key, b, typ); err != nil {
		return err
	}
	if strings.HasSuffix(key, u.fail) && u.fail != "" {
		return errors.New("lost response")
	}
	return nil
}
func (u *uncertainStore) Delete(context.Context, string) error { u.deletes++; return nil }
func TestStrictSealResume(t *testing.T) {
	for _, mode := range []string{"missing", "installer.exe", sealMarkerName, "corrupt", "tamper", "renamed", "wrong-marker"} {
		t.Run(mode, func(t *testing.T) {
			ctx := context.Background()
			s, raw, sig, id := newUploadFixture(t, 3, []byte("abc"), false)
			s.Store = &StoreConfig{Prefix: "stage"}
			journal := filepath.Join(s.Root, pendingSealName)
			store := &uncertainStore{fakeStore: &fakeStore{objects: map[string]fakeObject{}}, journal: journal, fail: mode}
			s.objects = store
			if mode == "corrupt" || mode == "tamper" || mode == "renamed" || mode == "wrong-marker" {
				store.fail = sealMarkerName
			}
			if err := s.InitializeRecovery(ctx, true); err != nil {
				t.Fatal(err)
			}
			stageTestCandidate(t, s, raw, sig)
			if uploadTestPart(s, raw, sig, 0, []byte("abc")) != 200 {
				t.Fatal("upload")
			}
			if w := servePublisherRequest(s, "POST", "/seal", nil, raw, sig); w.Code != 409 {
				t.Fatal(w.Code)
			}
			data, err := os.ReadFile(journal)
			if err != nil {
				t.Fatal(err)
			}
			var intent sealIntent
			if json.Unmarshal(data, &intent) != nil || string(intent.Manifest) != string(raw) || string(intent.Signature) != string(sig) || intent.ManifestID != id || len(intent.Files) != 1 || intent.Files[0].Key != "stage/1/windows-x64/installer.exe" || intent.FilesDigest == "" {
				t.Fatal("incomplete intent")
			}
			if store.deletes != 0 || len(store.writes) == 0 {
				t.Fatal("invalid write sequence")
			}
			restart := &Service{Root: s.Root, Key: s.Key, Store: s.Store, objects: store}
			if restart.InitializeRecovery(ctx, true) == nil {
				t.Fatal("pending seal admitted")
			}
			store.fail = ""
			store.writes = nil
			switch mode {
			case "corrupt":
				store.objects[intent.Files[0].Key] = fakeObject{body: []byte("bad")}
			case "wrong-marker":
				store.objects["stage/1/windows-x64/"+sealMarkerName] = fakeObject{body: []byte(`{}`)}
			case "tamper":
				intent.Files[0].Key = "wrong"
				b, _ := json.Marshal(intent)
				if err := atomicFile(journal, b, 0600); err != nil {
					t.Fatal(err)
				}
			case "renamed":
				if err := os.Rename(filepath.Join(s.Root, id+".frozen"), filepath.Join(s.Root, ".sealed-cleanup-"+id)); err != nil {
					t.Fatal(err)
				}
			}
			err = restart.ResumeSeal(ctx)
			if mode == "corrupt" || mode == "tamper" || mode == "wrong-marker" {
				if err == nil || len(store.writes) != 0 || store.deletes != 0 {
					t.Fatal("unsafe recovery")
				}
				if _, err := os.Stat(journal); err != nil {
					t.Fatal(err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			want := map[string]int{"missing": 2, "installer.exe": 1}[mode]
			if len(store.writes) != want || store.deletes != 0 {
				t.Fatalf("writes %v deletes %d", store.writes, store.deletes)
			}
			for _, path := range []string{journal, filepath.Join(s.Root, id+".frozen"), filepath.Join(s.Root, ".sealed-cleanup-"+id)} {
				if _, err := os.Stat(path); !os.IsNotExist(err) {
					t.Fatal(path, err)
				}
			}
			if c, n := statusCall(s, raw, sig, 0); c != 200 || n != 3 {
				t.Fatal(c, n)
			}
		})
	}
}

// abortStore 记录 seal abort 的 HEAD/Delete 调用及其 deadline，并允许按键注入失败；Delete 默认真的删除。
type abortStore struct {
	*fakeStore
	headErr      map[string]error
	deleteErr    map[string]error
	ignoreDelete bool
	ops          []switchOp
}

func (a *abortStore) record(ctx context.Context, op, key string) {
	deadline, ok := ctx.Deadline()
	a.ops = append(a.ops, switchOp{op: op, key: key, deadline: deadline, hasDeadline: ok})
}

func (a *abortStore) Head(ctx context.Context, key string) (int64, error) {
	a.record(ctx, "HEAD", key)
	if err := a.headErr[key]; err != nil {
		return 0, err
	}
	return a.fakeStore.Head(ctx, key)
}

func (a *abortStore) Delete(ctx context.Context, key string) error {
	a.record(ctx, "DELETE", key)
	if err := a.deleteErr[key]; err != nil {
		return err
	}
	if a.ignoreDelete {
		return nil
	}
	return a.fakeStore.Delete(ctx, key)
}

func (a *abortStore) count(op string) int {
	n := 0
	for _, o := range a.ops {
		if o.op == op {
			n++
		}
	}
	return n
}

// assertAbortBudget 要求 HEAD 共用同一个 ≤2 分钟 deadline，每次 Delete 另有 ≤30 秒 deadline 且不晚于总预算。
func (a *abortStore) assertAbortBudget(t *testing.T) {
	t.Helper()
	var budget time.Time
	for _, o := range a.ops {
		if !o.hasDeadline {
			t.Fatalf("%s %s has no deadline", o.op, o.key)
		}
		switch o.op {
		case "HEAD":
			if budget.IsZero() {
				budget = o.deadline
			} else if o.deadline != budget {
				t.Fatalf("HEAD %s deadline %v differs from %v", o.key, o.deadline, budget)
			}
		case "DELETE":
			if o.deadline.After(budget) || time.Until(o.deadline) > sealAbortDeleteTimeout {
				t.Fatalf("DELETE %s deadline %v exceeds 30s or total budget %v", o.key, o.deadline, budget)
			}
		}
	}
	if budget.IsZero() || time.Until(budget) > controlTimeout {
		t.Fatalf("abort budget %v is missing or exceeds 2 minutes", budget)
	}
}

const (
	abortMarkerKey    = "stage/1/windows-x64/" + sealMarkerName
	abortInstallerKey = "stage/1/windows-x64/installer.exe"
)

// newPendingSealFixture 走严格模式 seal 到 marker PUT 被拒绝，留下 journal、冻结目录与已上传制品，
// 返回可离线对账的 service、journal 内容与 journal 路径。
func newPendingSealFixture(t *testing.T, store *abortStore) (*Service, sealIntent, string, []byte, []byte) {
	t.Helper()
	s, raw, sig, id := newUploadFixture(t, 3, []byte("abc"), false)
	s.Store = &StoreConfig{Prefix: "stage"}
	store.failOn = abortMarkerKey
	s.objects = store
	if err := s.InitializeRecovery(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	stageTestCandidate(t, s, raw, sig)
	if uploadTestPart(s, raw, sig, 0, []byte("abc")) != 200 {
		t.Fatal("upload")
	}
	if w := servePublisherRequest(s, "POST", "/seal", nil, raw, sig); w.Code != 409 {
		t.Fatal(w.Code)
	}
	journal := filepath.Join(s.Root, pendingSealName)
	data, err := os.ReadFile(journal)
	if err != nil {
		t.Fatal(err)
	}
	var intent sealIntent
	if err = json.Unmarshal(data, &intent); err != nil || intent.ManifestID != id || len(intent.Files) != 1 || intent.Files[0].Key != abortInstallerKey {
		t.Fatalf("journal = %s err=%v", data, err)
	}
	if _, err := os.Stat(filepath.Join(s.Root, id+".frozen", "installer.exe")); err != nil {
		t.Fatal("frozen artifact missing", err)
	}
	if _, ok := store.objects[abortInstallerKey]; !ok {
		t.Fatal("uploaded artifact missing before abort")
	}
	restart := &Service{Root: s.Root, Key: s.Key, Store: s.Store, objects: store, Identities: s.Identities}
	// setup 期间走的是在线 seal 的 35 分钟预算；清空记录，只观察离线 abort 自己的调用。
	store.ops = nil
	return restart, intent, journal, raw, sig
}

func TestAbortSeal(t *testing.T) {
	t.Run("deletes journal keys then clears intent and frozen dir", func(t *testing.T) {
		store := &abortStore{fakeStore: &fakeStore{objects: map[string]fakeObject{}}, headErr: map[string]error{}, deleteErr: map[string]error{}}
		s, intent, journal, raw, sig := newPendingSealFixture(t, store)
		store.failOn = ""
		if err := s.abortSeal(context.Background()); err != nil {
			t.Fatal(err)
		}
		if _, ok := store.objects[abortInstallerKey]; ok || store.objects[abortMarkerKey].body != nil {
			t.Fatalf("objects = %v", store.objects)
		}
		if store.count("DELETE") != 1 {
			t.Fatalf("deletes = %v", store.ops)
		}
		store.assertAbortBudget(t)
		for _, path := range []string{journal, filepath.Join(s.Root, intent.ManifestID+".frozen"), filepath.Join(s.Root, ".sealed-cleanup-"+intent.ManifestID)} {
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatal(path, err)
			}
		}
		paths, _ := filepath.Glob(filepath.Join(s.Root, "audit", "*.json"))
		if len(paths) != 1 {
			t.Fatalf("audit records = %v", paths)
		}
		b, _ := os.ReadFile(paths[0])
		if !strings.Contains(string(b), `"action":"abort"`) || !strings.Contains(string(b), abortInstallerKey) {
			t.Fatalf("audit = %s", b)
		}
		// 对账后不再有 intent，启动门禁放行；候选已放弃，/status 不再认它。
		if err := s.InitializeRecovery(context.Background(), true); err != nil {
			t.Fatal(err)
		}
		if code, _ := statusCall(s, raw, sig, 0); code != 409 {
			t.Fatalf("status after abort = %d", code)
		}
		// 重跑幂等成功。
		store.ops = nil
		if err := s.Reconcile(context.Background(), "seal", "abort"); err != nil || len(store.ops) != 0 {
			t.Fatalf("second abort err=%v ops=%v", err, store.ops)
		}
	})
	t.Run("sealed marker refuses abort", func(t *testing.T) {
		store := &abortStore{fakeStore: &fakeStore{objects: map[string]fakeObject{}}, headErr: map[string]error{}, deleteErr: map[string]error{}}
		s, _, journal, _, _ := newPendingSealFixture(t, store)
		store.objects[abortMarkerKey] = fakeObject{body: []byte(`{}`)}
		err := s.abortSeal(context.Background())
		if err == nil || !strings.Contains(err.Error(), "still exists") {
			t.Fatalf("err = %v", err)
		}
		if store.count("DELETE") != 0 {
			t.Fatal("sealed version must not be deleted")
		}
		requireSealIntentRetained(t, s, journal, store)
	})
	t.Run("marker head failure refuses abort", func(t *testing.T) {
		store := &abortStore{fakeStore: &fakeStore{objects: map[string]fakeObject{}}, headErr: map[string]error{}, deleteErr: map[string]error{}}
		s, _, journal, _, _ := newPendingSealFixture(t, store)
		store.headErr[abortMarkerKey] = errors.New("store unavailable")
		err := s.abortSeal(context.Background())
		if err == nil || !strings.Contains(err.Error(), "HEAD "+abortMarkerKey) {
			t.Fatalf("err = %v", err)
		}
		if store.count("DELETE") != 0 {
			t.Fatal("unknown marker state must not delete")
		}
		requireSealIntentRetained(t, s, journal, store)
	})
	t.Run("delete failure retains journal", func(t *testing.T) {
		store := &abortStore{fakeStore: &fakeStore{objects: map[string]fakeObject{}}, headErr: map[string]error{}, deleteErr: map[string]error{}}
		s, _, journal, _, _ := newPendingSealFixture(t, store)
		store.deleteErr[abortInstallerKey] = errors.New("delete timed out")
		err := s.abortSeal(context.Background())
		if err == nil || !strings.Contains(err.Error(), "journal retained") {
			t.Fatalf("err = %v", err)
		}
		requireSealIntentRetained(t, s, journal, store)
	})
	t.Run("object still present after delete retains journal", func(t *testing.T) {
		store := &abortStore{fakeStore: &fakeStore{objects: map[string]fakeObject{}}, headErr: map[string]error{}, deleteErr: map[string]error{}}
		s, _, journal, _, _ := newPendingSealFixture(t, store)
		store.ignoreDelete = true
		err := s.abortSeal(context.Background())
		if err == nil || !strings.Contains(err.Error(), "recheck "+abortInstallerKey) || !strings.Contains(err.Error(), "still exists") {
			t.Fatalf("err = %v", err)
		}
		requireSealIntentRetained(t, s, journal, store)
	})
	t.Run("tampered journal refuses abort", func(t *testing.T) {
		store := &abortStore{fakeStore: &fakeStore{objects: map[string]fakeObject{}}, headErr: map[string]error{}, deleteErr: map[string]error{}}
		s, intent, journal, _, _ := newPendingSealFixture(t, store)
		intent.Files[0].Key = "stage/9/windows-x64/other.exe"
		b, _ := json.Marshal(intent)
		if err := atomicFile(journal, b, 0600); err != nil {
			t.Fatal(err)
		}
		if err := s.abortSeal(context.Background()); err == nil || !strings.Contains(err.Error(), "inventory mismatch") {
			t.Fatalf("err = %v", err)
		}
		if store.count("DELETE") != 0 || store.count("HEAD") != 0 {
			t.Fatalf("tampered journal must not reach the store: %v", store.ops)
		}
		requireSealIntentRetained(t, s, journal, store)
	})
	t.Run("missing frozen dir still clears journal", func(t *testing.T) {
		store := &abortStore{fakeStore: &fakeStore{objects: map[string]fakeObject{}}, headErr: map[string]error{}, deleteErr: map[string]error{}}
		s, intent, journal, _, _ := newPendingSealFixture(t, store)
		if err := os.RemoveAll(filepath.Join(s.Root, intent.ManifestID+".frozen")); err != nil {
			t.Fatal(err)
		}
		if err := s.abortSeal(context.Background()); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(journal); !os.IsNotExist(err) {
			t.Fatal("journal retained", err)
		}
	})
	t.Run("through Reconcile dispatcher", func(t *testing.T) {
		store := &abortStore{fakeStore: &fakeStore{objects: map[string]fakeObject{}}, headErr: map[string]error{}, deleteErr: map[string]error{}}
		s, _, journal, _, _ := newPendingSealFixture(t, store)
		if err := s.Reconcile(context.Background(), "seal", "abort"); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(journal); !os.IsNotExist(err) {
			t.Fatal("journal retained", err)
		}
	})
}

// requireSealIntentRetained 断言被拒绝的 abort 没有改任何对象、journal 与冻结目录原样保留、启动门禁仍然生效。
func requireSealIntentRetained(t *testing.T, s *Service, journal string, store *abortStore) {
	t.Helper()
	if _, err := os.Stat(journal); err != nil {
		t.Fatal("journal removed by refused abort", err)
	}
	if _, ok := store.objects[abortInstallerKey]; !ok {
		t.Fatal("uploaded artifact removed by refused abort")
	}
	if err := s.InitializeRecovery(context.Background(), true); err == nil || !strings.Contains(err.Error(), "recovery required: "+pendingSealName) {
		t.Fatalf("startup after refused abort = %v", err)
	}
	paths, _ := filepath.Glob(filepath.Join(s.Root, "audit", "*.json"))
	if len(paths) != 0 {
		t.Fatalf("audit written for refused abort: %v", paths)
	}
}
