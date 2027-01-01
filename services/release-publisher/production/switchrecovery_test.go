package publisher

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// switchOp 记录一次 Store 调用及其 context deadline。
type switchOp struct {
	op, key     string
	deadline    time.Time
	hasDeadline bool
}

// switchStore 在 fakeStore 之上记录全部 Store 调用，并允许按键注入读写失败。
type switchStore struct {
	fakeStore
	ops    []switchOp
	getErr func(key string) error
	putErr func(key string) error
}

func (s *switchStore) record(ctx context.Context, op, key string) {
	deadline, ok := ctx.Deadline()
	s.ops = append(s.ops, switchOp{op: op, key: key, deadline: deadline, hasDeadline: ok})
}
func (s *switchStore) GetBytes(ctx context.Context, key string) ([]byte, error) {
	s.record(ctx, "GET", key)
	if s.getErr != nil {
		if err := s.getErr(key); err != nil {
			return nil, err
		}
	}
	return s.fakeStore.GetBytes(ctx, key)
}
func (s *switchStore) PutBytes(ctx context.Context, key string, data []byte, contentType string) error {
	s.record(ctx, "PUT", key)
	if s.putErr != nil {
		return s.putErr(key)
	}
	return s.fakeStore.PutBytes(ctx, key, data, contentType)
}
func (s *switchStore) Exists(ctx context.Context, key string) (bool, error) {
	s.record(ctx, "HEAD", key)
	return s.fakeStore.Exists(ctx, key)
}
func (s *switchStore) Head(ctx context.Context, key string) (int64, error) {
	s.record(ctx, "HEAD", key)
	// 经由自身 GetBytes 读取，让按键注入的读失败同样作用于 HEAD。
	b, err := s.GetBytes(ctx, key)
	return int64(len(b)), err
}
func (s *switchStore) GetTo(ctx context.Context, key string, out io.Writer) error {
	s.record(ctx, "GET stream", key)
	b, err := s.GetBytes(ctx, key)
	if err != nil {
		return err
	}
	_, err = out.Write(b)
	return err
}
func (s *switchStore) Delete(ctx context.Context, key string) error {
	s.record(ctx, "DELETE", key)
	return s.fakeStore.Delete(ctx, key)
}

func (s *switchStore) count(op string) int {
	n := 0
	for _, o := range s.ops {
		if o.op == op {
			n++
		}
	}
	return n
}

// assertSingleBudget 要求每次 Store 调用都带同一个 ≤2 分钟的 deadline，证明对账没有另起预算。
func (s *switchStore) assertSingleBudget(t *testing.T) {
	t.Helper()
	if len(s.ops) == 0 {
		t.Fatal("no store calls recorded")
	}
	for _, o := range s.ops {
		if !o.hasDeadline || o.deadline != s.ops[0].deadline || time.Until(o.deadline) > controlTimeout {
			t.Fatalf("%s %s deadline = %v (have=%v), first = %v", o.op, o.key, o.deadline, o.hasDeadline, s.ops[0].deadline)
		}
	}
}

type switchFixture struct {
	s      *Service
	store  *switchStore
	intent transition
	one    []byte
	two    []byte
	id2    string
}

const (
	switchSourceKey = "stage/2/windows-x64/latest.yml"
	switchMarkerKey = "stage/2/windows-x64/.sealed.json"
)

// newSwitchFixture 构造 version 2 已封存、current 入口为 current（nil 表示不存在）的 Root，
// 并写入 promote one→two 的 pending-switch.json。
func newSwitchFixture(t *testing.T, current []byte) *switchFixture {
	t.Helper()
	f := &switchFixture{one: []byte("one"), two: []byte("two")}
	f.s = &Service{Root: t.TempDir(), Web: t.TempDir(), Store: &StoreConfig{Prefix: "stage"}}
	f.id2 = hashBytes([]byte("manifest-two"))
	f.intent = transition{Product: "fenjue", Platform: "windows-x64", Version: "2", Expected: hashBytes(f.one), Digest: hashBytes(f.two), Operation: "promote", Actor: "builder", Channel: "stable", ManifestID: f.id2}
	objects := map[string]fakeObject{switchSourceKey: {body: f.two}, switchMarkerKey: {body: f.marker(f.id2, "windows-x64")}}
	if current != nil {
		objects[f.currentKey()] = fakeObject{body: current}
	}
	f.store = &switchStore{fakeStore: fakeStore{objects: objects}}
	f.s.objects = f.store
	f.writeIntent(t, f.intent)
	return f
}

func (f *switchFixture) marker(manifestID, platform string) []byte {
	b, _ := json.Marshal(map[string]any{"manifestId": manifestID, "product": "fenjue", "version": "2", "platform": platform, "channel": "stable", "sealedAt": 1})
	return b
}

func (f *switchFixture) currentKey() string {
	return joinStoreKey("stage", "current", f.intent.Platform, entries[f.intent.Platform])
}

func (f *switchFixture) writeIntent(t *testing.T, v transition) {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	if err := atomicFile(filepath.Join(f.s.Root, pendingSwitchName), b, 0600); err != nil {
		t.Fatal(err)
	}
}

// current 直接读内存对象，不经过记录型 Store，避免测试辅助调用污染 ops。
func (f *switchFixture) current(t *testing.T) string {
	t.Helper()
	f.store.mu.Lock()
	defer f.store.mu.Unlock()
	object, ok := f.store.objects[f.currentKey()]
	if !ok {
		return ""
	}
	return string(object.body)
}

func (f *switchFixture) intentExists() bool {
	_, err := os.Lstat(filepath.Join(f.s.Root, pendingSwitchName))
	return err == nil
}

func (f *switchFixture) auditRecords(t *testing.T) []string {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(f.s.Root, "audit", "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	out := make([]string, 0, len(paths))
	for _, p := range paths {
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, string(b))
	}
	return out
}

func (f *switchFixture) savePrevious(t *testing.T, data []byte) {
	t.Helper()
	if err := savePreviousCurrent(f.s.Root, hashBytes(data), data); err != nil {
		t.Fatal(err)
	}
}

// requireIntentGated 断言 intent 仍在且 -fail-if-pending 启动被拒：对账失败后 listener 不会开放。
func (f *switchFixture) requireIntentGated(t *testing.T) {
	t.Helper()
	if !f.intentExists() {
		t.Fatal("intent was removed")
	}
	if err := f.s.InitializeRecovery(context.Background(), true); err == nil || !strings.Contains(err.Error(), "recovery required: pending-switch.json") {
		t.Fatalf("startup after failed reconcile = %v", err)
	}
}

// requireUntouched 断言 current 内容未变、没有 Delete、审计未写；失败的 PUT 尝试不改变对象，由各用例另行断言。
func (f *switchFixture) requireUntouched(t *testing.T, current string) {
	t.Helper()
	if got := f.current(t); got != current {
		t.Fatalf("current = %q, want %q", got, current)
	}
	if f.store.count("DELETE") != 0 {
		t.Fatalf("unexpected deletes: %v", f.store.ops)
	}
	if len(f.auditRecords(t)) != 0 {
		t.Fatal("audit written for a refused reconcile")
	}
}

func TestReconcileSwitchResume(t *testing.T) {
	t.Run("committed completes idempotently without store writes", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("two"))
		if err := f.s.ResumeSwitch(context.Background()); err != nil {
			t.Fatal(err)
		}
		if f.intentExists() || f.current(t) != "two" || f.store.count("PUT")+f.store.count("DELETE") != 0 {
			t.Fatalf("intent=%v current=%q ops=%v", f.intentExists(), f.current(t), f.store.ops)
		}
		f.store.assertSingleBudget(t)
		// 审计记录与在线 apply 写的 transition 相同。
		want, _ := json.Marshal(f.intent)
		if records := f.auditRecords(t); len(records) != 1 || records[0] != string(want) {
			t.Fatalf("audit = %v", records)
		}
		// 再次对账：intent 已清，幂等成功且不触碰 Store。
		f.store.ops = nil
		if err := f.s.Reconcile(context.Background(), "switch", "resume"); err != nil || len(f.store.ops) != 0 {
			t.Fatalf("second reconcile err=%v ops=%v", err, f.store.ops)
		}
	})
	t.Run("not committed retries safely", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("one"))
		if err := f.s.ResumeSwitch(context.Background()); err != nil {
			t.Fatal(err)
		}
		if f.intentExists() || f.current(t) != "two" {
			t.Fatalf("intent=%v current=%q", f.intentExists(), f.current(t))
		}
		if f.store.count("PUT") != 1 || f.store.count("DELETE") != 0 {
			t.Fatalf("ops = %v", f.store.ops)
		}
		f.store.assertSingleBudget(t)
		if len(f.auditRecords(t)) != 1 {
			t.Fatal("audit missing")
		}
	})
	t.Run("conflict keeps intent and writes nothing", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("three"))
		err := f.s.ResumeSwitch(context.Background())
		if err == nil || !strings.Contains(err.Error(), "neither") || !strings.Contains(err.Error(), "manual reconciliation") {
			t.Fatalf("err = %v", err)
		}
		// 错误里要带齐人工对账所需信息：位置、实际/目标/previous 摘要。
		for _, want := range []string{hashBytes([]byte("three")), f.intent.Digest, f.intent.Expected, "stable fenjue/current/windows-x64/latest.yml"} {
			if !strings.Contains(err.Error(), want) {
				t.Fatalf("error %q lacks %q", err, want)
			}
		}
		if len(f.store.ops) != 1 || f.store.ops[0].op != "GET" {
			t.Fatalf("ops = %v", f.store.ops)
		}
		f.requireUntouched(t, "three")
		f.requireIntentGated(t)
	})
	t.Run("missing marker keeps intent", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("one"))
		delete(f.store.objects, switchMarkerKey)
		err := f.s.ResumeSwitch(context.Background())
		if err == nil || !strings.Contains(err.Error(), "no sealed marker") {
			t.Fatalf("err = %v", err)
		}
		f.requireUntouched(t, "one")
		f.requireIntentGated(t)
	})
	t.Run("committed with missing marker keeps intent", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("two"))
		delete(f.store.objects, switchMarkerKey)
		err := f.s.ResumeSwitch(context.Background())
		if err == nil || !strings.Contains(err.Error(), "no sealed marker") {
			t.Fatalf("err = %v", err)
		}
		f.requireUntouched(t, "two")
		f.requireIntentGated(t)
	})
	t.Run("marker identity mismatch keeps intent", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("one"))
		// marker 属于另一个 manifest 的同版本目录：版本/平台相同但 manifestId 不同。
		f.store.objects[switchMarkerKey] = fakeObject{body: f.marker("other", "windows-x64")}
		err := f.s.ResumeSwitch(context.Background())
		if err == nil || !strings.Contains(err.Error(), "identity mismatch") {
			t.Fatalf("err = %v", err)
		}
		f.requireUntouched(t, "one")
		f.requireIntentGated(t)
		// 旧 intent 没有 ManifestID：仍按产品/版本/平台/通道核对并通过。
		old := f.intent
		old.ManifestID = ""
		f.writeIntent(t, old)
		if err := f.s.ResumeSwitch(context.Background()); err != nil || f.current(t) != "two" {
			t.Fatalf("legacy intent without manifestId err=%v current=%q", err, f.current(t))
		}
	})
	t.Run("current read failure keeps intent", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("one"))
		f.store.getErr = func(key string) error {
			if key == f.currentKey() {
				return errors.New("store unavailable")
			}
			return nil
		}
		err := f.s.ResumeSwitch(context.Background())
		if err == nil || !strings.Contains(err.Error(), "read current") {
			t.Fatalf("err = %v", err)
		}
		if len(f.store.ops) != 1 {
			t.Fatalf("ops = %v", f.store.ops)
		}
		f.store.getErr = nil
		f.requireUntouched(t, "one")
		f.requireIntentGated(t)
	})
	t.Run("marker read failure keeps intent", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("one"))
		f.store.getErr = func(key string) error {
			if key == switchMarkerKey {
				return errors.New("store unavailable")
			}
			return nil
		}
		err := f.s.ResumeSwitch(context.Background())
		if err == nil || !strings.Contains(err.Error(), "read sealed marker") {
			t.Fatalf("err = %v", err)
		}
		f.store.getErr = nil
		f.requireUntouched(t, "one")
		f.requireIntentGated(t)
	})
	t.Run("unparseable intent is rejected", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("one"))
		if err := os.WriteFile(filepath.Join(f.s.Root, pendingSwitchName), []byte("{not json"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := f.s.ResumeSwitch(context.Background()); err == nil || len(f.store.ops) != 0 {
			t.Fatalf("err=%v ops=%v", err, f.store.ops)
		}
		f.requireIntentGated(t)
	})
	t.Run("local directory mode", func(t *testing.T) {
		f := newSwitchFixture(t, nil)
		s := &Service{Root: f.s.Root, Web: t.TempDir()}
		writeLocalEntry(t, s.Web, "current/windows-x64/latest.yml", "one")
		writeLocalEntry(t, s.Web, "2/windows-x64/latest.yml", "two")
		if err := s.ResumeSwitch(context.Background()); err != nil {
			t.Fatal(err)
		}
		if got := readLocalEntry(t, s.Web, "current/windows-x64/latest.yml"); got != "two" || f.intentExists() {
			t.Fatalf("current=%q intent=%v", got, f.intentExists())
		}
		if len(f.auditRecords(t)) != 1 {
			t.Fatal("audit missing")
		}
	})
}

func TestReconcileSwitchAbort(t *testing.T) {
	t.Run("not committed only clears intent", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("one"))
		if err := f.s.abortSwitch(context.Background()); err != nil {
			t.Fatal(err)
		}
		if f.intentExists() || f.current(t) != "one" || len(f.store.ops) != 1 {
			t.Fatalf("intent=%v current=%q ops=%v", f.intentExists(), f.current(t), f.store.ops)
		}
		f.store.assertSingleBudget(t)
		records := f.auditRecords(t)
		if len(records) != 1 || !strings.Contains(records[0], `"action":"abort"`) || !strings.Contains(records[0], `"restored":false`) {
			t.Fatalf("audit = %v", records)
		}
	})
	t.Run("committed restores previous current", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("two"))
		f.savePrevious(t, f.one)
		if err := f.s.abortSwitch(context.Background()); err != nil {
			t.Fatal(err)
		}
		if f.intentExists() || f.current(t) != "one" || f.store.count("PUT") != 1 || f.store.count("DELETE") != 0 {
			t.Fatalf("intent=%v current=%q ops=%v", f.intentExists(), f.current(t), f.store.ops)
		}
		f.store.assertSingleBudget(t)
		records := f.auditRecords(t)
		if len(records) != 1 || !strings.Contains(records[0], `"restored":true`) {
			t.Fatalf("audit = %v", records)
		}
	})
	t.Run("committed without previous record is refused", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("two"))
		err := f.s.abortSwitch(context.Background())
		if err == nil || !strings.Contains(err.Error(), "read previous current record") {
			t.Fatalf("err = %v", err)
		}
		f.requireUntouched(t, "two")
		f.requireIntentGated(t)
	})
	t.Run("corrupt previous record is refused", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("two"))
		// 记录位于 Expected 寻址的路径但内容不符：Root 被篡改或损坏时不得据此恢复。
		if err := os.MkdirAll(filepath.Join(f.s.Root, switchPreviousDir), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(f.s.Root, switchPreviousDir, f.intent.Expected), []byte("xxx"), 0600); err != nil {
			t.Fatal(err)
		}
		err := f.s.abortSwitch(context.Background())
		if err == nil || !strings.Contains(err.Error(), "digest mismatch") {
			t.Fatalf("err = %v", err)
		}
		f.requireUntouched(t, "two")
		f.requireIntentGated(t)
	})
	t.Run("empty expected is refused", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("two"))
		v := f.intent
		v.Expected = ""
		f.writeIntent(t, v)
		err := f.s.abortSwitch(context.Background())
		if err == nil || !strings.Contains(err.Error(), "no previous current") {
			t.Fatalf("err = %v", err)
		}
		f.requireUntouched(t, "two")
		f.requireIntentGated(t)
	})
	t.Run("conflict is refused", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("three"))
		f.savePrevious(t, f.one)
		err := f.s.abortSwitch(context.Background())
		if err == nil || !strings.Contains(err.Error(), "neither") {
			t.Fatalf("err = %v", err)
		}
		if len(f.store.ops) != 1 {
			t.Fatalf("ops = %v", f.store.ops)
		}
		f.requireUntouched(t, "three")
		f.requireIntentGated(t)
	})
	t.Run("restore failure keeps intent", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("two"))
		f.savePrevious(t, f.one)
		f.store.putErr = func(string) error { return &storeError{uncertain: true, err: errors.New("lost response")} }
		err := f.s.abortSwitch(context.Background())
		if err == nil || !strings.Contains(err.Error(), "restore current") {
			t.Fatalf("err = %v", err)
		}
		f.store.putErr = nil
		f.requireUntouched(t, "two")
		f.requireIntentGated(t)
	})
	t.Run("readback mismatch keeps intent", func(t *testing.T) {
		f := newSwitchFixture(t, []byte("two"))
		f.savePrevious(t, f.one)
		// Store 返回成功但落盘内容不符：回读摘要不等于 previous，不得清 intent，留给人工处理。
		f.s.objects = &tamperingStore{switchStore: f.store}
		if err := f.s.abortSwitch(context.Background()); err == nil || !strings.Contains(err.Error(), "restored current digest") {
			t.Fatalf("err = %v", err)
		}
		f.s.objects = f.store
		if got := f.current(t); got != "tampered" {
			t.Fatalf("current = %q", got)
		}
		if len(f.auditRecords(t)) != 0 {
			t.Fatal("audit written for failed restore")
		}
		f.requireIntentGated(t)
	})
	t.Run("android requires previous sidecar signature", func(t *testing.T) {
		f := newAndroidSwitchFixture(t, []byte("two"))
		f.savePrevious(t, []byte("one"))
		err := f.s.abortSwitch(context.Background())
		if err == nil || !strings.Contains(err.Error(), "sidecar") {
			t.Fatalf("err = %v", err)
		}
		f.requireUntouched(t, "two")
		f.requireIntentGated(t)
		// 签名对象在位后恢复成功；abort 不删除任何对象。
		sigKey := joinStoreKey("stage", "current", "android-arm64", "signatures", hashBytes([]byte("one"))+".sig")
		f.store.objects[sigKey] = fakeObject{body: []byte("sig")}
		if err := f.s.abortSwitch(context.Background()); err != nil || f.current(t) != "one" || f.store.count("DELETE") != 0 {
			t.Fatalf("abort with sidecar err=%v current=%q ops=%v", err, f.current(t), f.store.ops)
		}
	})
	t.Run("local directory mode restores file", func(t *testing.T) {
		f := newSwitchFixture(t, nil)
		s := &Service{Root: f.s.Root, Web: t.TempDir()}
		writeLocalEntry(t, s.Web, "current/windows-x64/latest.yml", "two")
		f.savePrevious(t, f.one)
		if err := s.abortSwitch(context.Background()); err != nil {
			t.Fatal(err)
		}
		if got := readLocalEntry(t, s.Web, "current/windows-x64/latest.yml"); got != "one" || f.intentExists() {
			t.Fatalf("current=%q intent=%v", got, f.intentExists())
		}
	})
}

// tamperingStore 让写入落盘成错误内容，模拟 Store 返回成功但对象不符。
type tamperingStore struct {
	*switchStore
}

func (t *tamperingStore) PutBytes(ctx context.Context, key string, data []byte, contentType string) error {
	return t.switchStore.fakeStore.PutBytes(ctx, key, []byte("tampered"), contentType)
}

// newAndroidSwitchFixture 构造 Android 平台的已提交切换：入口为 latest.json，恢复时需签名对象在位。
func newAndroidSwitchFixture(t *testing.T, current []byte) *switchFixture {
	t.Helper()
	f := newSwitchFixture(t, nil)
	delete(f.store.objects, switchSourceKey)
	delete(f.store.objects, switchMarkerKey)
	f.intent.Platform = "android-arm64"
	f.intent.ManifestID = f.id2
	f.store.objects[joinStoreKey("stage", "2", "android-arm64", "latest.json")] = fakeObject{body: f.two}
	f.store.objects[joinStoreKey("stage", "2", "android-arm64", sealMarkerName)] = fakeObject{body: f.marker(f.id2, "android-arm64")}
	f.store.objects[f.currentKey()] = fakeObject{body: current}
	f.writeIntent(t, f.intent)
	return f
}

func writeLocalEntry(t *testing.T, web, rel, data string) {
	t.Helper()
	path := filepath.Join(web, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0644); err != nil {
		t.Fatal(err)
	}
}

func readLocalEntry(t *testing.T, web, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(web, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// promote 的 PUT 已提交但响应丢失时 intent 保留、previous current 已持久化；离线 abort 按 previous 摘要恢复。
func TestPromotePersistsPreviousCurrentAndAbortRestores(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	m := signRelease(priv, "windows-x64", "2", false, map[string][]byte{"latest.yml": []byte("two")})
	s := &Service{
		Root: t.TempDir(), Web: t.TempDir(), Key: pub, Store: &StoreConfig{},
		Identities: map[string][]string{"builder": {"windows-x64"}},
		Operators:  map[string]map[string][]string{"builder": {"promote": {"windows-x64"}}},
	}
	if err := s.InitializeRecovery(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	stageTestCandidate(t, s, m.raw, m.sig)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	objects := strictSwitchObjects(t, s, m, map[string][]byte{"latest.yml": []byte("two")})
	objects["current/windows-x64/latest.yml"] = fakeObject{body: []byte("one")}
	store := &recordingStore{
		fakeStore: &fakeStore{objects: objects},
		check:     func(context.Context, string) {},
		put: func(ctx context.Context, _ string) error {
			// 模拟 current 已提交但响应丢失，取消必须传入原 Store 调用。
			cancel()
			return ctx.Err()
		},
	}
	s.objects = store
	r := httptest.NewRequest(http.MethodPost, "/promote?expected="+hashBytes([]byte("one")), nil).WithContext(ctx)
	r.Header.Set("X-Publisher-Identity", "builder")
	r.Header.Set("X-Manifest", base64.StdEncoding.EncodeToString(m.raw))
	r.Header.Set("X-Signature", base64.StdEncoding.EncodeToString(m.sig))
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != http.StatusConflict {
		t.Fatalf("promote status = %d", w.Code)
	}
	if _, err := os.Stat(filepath.Join(s.Root, pendingSwitchName)); err != nil {
		t.Fatal("pending switch was not retained", err)
	}
	saved, err := os.ReadFile(filepath.Join(s.Root, switchPreviousDir, hashBytes([]byte("one"))))
	if err != nil || string(saved) != "one" {
		t.Fatalf("previous current not persisted: %q err=%v", saved, err)
	}
	var persisted transition
	b, _ := os.ReadFile(filepath.Join(s.Root, pendingSwitchName))
	var sealed sealIdentity
	if err := json.Unmarshal(objects["2/windows-x64/"+sealMarkerName].body, &sealed); err != nil {
		t.Fatal(err)
	}
	if json.Unmarshal(b, &persisted) != nil || persisted.VerificationVersion != switchVerificationVersion ||
		persisted.ManifestID != hashBytes(m.raw) || persisted.FilesDigest != sealed.FilesDigest ||
		!bytes.Equal(persisted.Manifest, m.raw) || !ed25519.Verify(pub, persisted.Manifest, persisted.Signature) ||
		persisted.Expected != hashBytes([]byte("one")) || persisted.Digest != hashBytes([]byte("two")) {
		t.Fatal("pending switch did not persist verifiable evidence")
	}
	// 严格模式下 intent 存在即拒绝 mutate。
	if w := servePublisherRequest(s, http.MethodPost, "/stage", nil, m.raw, m.sig); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("mutation after interrupted promote = %d", w.Code)
	}
	// 离线 abort：current 已是 two，按 previous 摘要恢复 one。
	restart := &Service{Root: s.Root, Key: s.Key, Store: s.Store, objects: store}
	if err := restart.abortSwitch(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got, _ := store.GetBytes(context.Background(), "current/windows-x64/latest.yml"); string(got) != "one" {
		t.Fatalf("abort did not restore previous current: %q", got)
	}
	if _, err := os.Stat(filepath.Join(s.Root, pendingSwitchName)); !os.IsNotExist(err) {
		t.Fatal("intent retained after abort", err)
	}
	paths, _ := filepath.Glob(filepath.Join(s.Root, "audit", "*.json"))
	if len(paths) != 1 {
		t.Fatalf("audit records = %v", paths)
	}
	if b, _ := os.ReadFile(paths[0]); !strings.Contains(string(b), `"restored":true`) {
		t.Fatalf("audit = %s", b)
	}
	// 重复 promote 同一 previous 时 previous 记录按摘要幂等，不重写也不报错。
	if err := savePreviousCurrent(s.Root, hashBytes([]byte("one")), []byte("one")); err != nil {
		t.Fatal(err)
	}
	if err := savePreviousCurrent(s.Root, hashBytes([]byte("one")), []byte("bad")); err == nil {
		t.Fatal("mismatched previous content accepted")
	}
	if err := os.WriteFile(filepath.Join(s.Root, switchPreviousDir, hashBytes([]byte("one"))), []byte("bad"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := savePreviousCurrent(s.Root, hashBytes([]byte("one")), []byte("one")); err == nil {
		t.Fatal("corrupt previous record accepted")
	}
}

// Reconcile 分发器：未知 kind/action 报错且不触碰 intent；seal 对账遇到 switch intent 先拒绝。
func TestReconcileDispatcher(t *testing.T) {
	f := newSwitchFixture(t, []byte("one"))
	if err := f.s.Reconcile(context.Background(), "other", "resume"); err == nil {
		t.Fatal("unknown kind accepted")
	}
	if err := f.s.Reconcile(context.Background(), "switch", "retry"); err == nil {
		t.Fatal("unknown action accepted")
	}
	if len(f.store.ops) != 0 || !f.intentExists() {
		t.Fatalf("rejected dispatch touched state: ops=%v intent=%v", f.store.ops, f.intentExists())
	}
	// 没有 seal intent 时 seal 动作幂等成功；两类 intent 并存时 seal 动作必须先报告 switch。
	if err := f.s.Reconcile(context.Background(), "seal", "abort"); err != nil {
		t.Fatalf("seal abort without seal intent = %v", err)
	}
	if err := os.WriteFile(filepath.Join(f.s.Root, pendingSealName), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"resume", "abort"} {
		if err := f.s.Reconcile(context.Background(), "seal", action); err == nil || !strings.Contains(err.Error(), "switch recovery required") {
			t.Fatalf("seal %s with switch intent err = %v", action, err)
		}
	}
	for _, name := range []string{pendingSwitchName, pendingSealName} {
		if _, err := os.Lstat(filepath.Join(f.s.Root, name)); err != nil {
			t.Fatal(name, "removed by refused seal reconcile", err)
		}
	}
	// 没有 switch intent 时 switch 各动作幂等成功。
	if err := os.Remove(filepath.Join(f.s.Root, pendingSwitchName)); err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"resume", "abort"} {
		if err := f.s.Reconcile(context.Background(), "switch", action); err != nil {
			t.Fatalf("switch %s without intent = %v", action, err)
		}
	}
}

func strictSwitchObjects(t *testing.T, s *Service, signed signedManifest, files map[string][]byte) map[string]fakeObject {
	t.Helper()
	m, err := parseCandidate(s.keyFor, signed.raw, signed.sig)
	if err != nil {
		t.Fatal(err)
	}
	inventory, err := s.sealInventory(m, signed.raw, signed.sig)
	if err != nil {
		t.Fatal(err)
	}
	marker, err := json.Marshal(inventory.sealIdentity)
	if err != nil {
		t.Fatal(err)
	}
	prefix := joinStoreKey(s.storePrefix(), productPrefix(m.Product), m.Version, m.Platform)
	objects := map[string]fakeObject{joinStoreKey(prefix, sealMarkerName): {body: marker}}
	for name, data := range files {
		objects[joinStoreKey(prefix, name)] = fakeObject{body: data}
	}
	return objects
}

// 只允许 current 入口走 GetBytes，版本制品和旁路文件必须走 HEAD + GetTo。
type verifiedSwitchStore struct {
	*switchStore
	t          *testing.T
	currentKey string
}

func (s *verifiedSwitchStore) GetBytes(ctx context.Context, key string) ([]byte, error) {
	if key != s.currentKey {
		s.t.Fatalf("unexpected buffered GET for %s", key)
	}
	return s.switchStore.GetBytes(ctx, key)
}

func TestStrictSwitchVerifiesSignedInventory(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	entry := []byte("release-two")
	digest := hashBytes(entry)
	sigPath := "signatures/" + digest + ".sig"
	files := map[string][]byte{"latest.json": entry, sigPath: []byte("sidecar"), "app.apk": []byte("payload")}
	signed := signRelease(priv, "android-arm64", "2", false, files)
	const target = "stage/2/android-arm64/"
	const current = "stage/current/android-arm64/"
	const entryKey = current + "latest.json"
	for _, tc := range []struct {
		name, mode, fault string
		committed         bool
		wantWrites        int
	}{
		{name: "online promote", mode: "promote", wantWrites: 2},
		{name: "online rollback", mode: "rollback", wantWrites: 2},
		{name: "online missing artifact", mode: "promote", fault: "missing artifact"},
		{name: "online corrupt sidecar", mode: "rollback", fault: "corrupt sidecar"},
		{name: "retry", mode: "resume", wantWrites: 2},
		{name: "committed audit only", mode: "resume", committed: true},
		{name: "Recover verifies then retries", mode: "recover", wantWrites: 2},
		{name: "Recover rejects bad artifact", mode: "recover", fault: "bad artifact"},
		{name: "missing signature", mode: "resume", fault: "missing signature"},
		{name: "bad signature", mode: "resume", fault: "bad signature"},
		{name: "manifest ID mismatch", mode: "resume", fault: "manifest ID"},
		{name: "intent digest mismatch", mode: "resume", fault: "intent digest"},
		{name: "marker digest mismatch", mode: "resume", fault: "marker digest"},
		{name: "legacy marker", mode: "resume", fault: "legacy marker"},
		{name: "entry digest mismatch", mode: "resume", fault: "entry digest"},
		{name: "missing artifact after commit", mode: "resume", fault: "missing artifact", committed: true},
		{name: "wrong artifact length", mode: "resume", fault: "bad length"},
		{name: "read failure", mode: "resume", fault: "read failure"},
		{name: "current sidecar missing after commit", mode: "resume", fault: "current sidecar missing", committed: true},
		{name: "current sidecar corrupt after commit", mode: "resume", fault: "current sidecar corrupt", committed: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := &Service{Root: t.TempDir(), Key: pub, Store: &StoreConfig{Prefix: "stage"},
				Operators: map[string]map[string][]string{"builder": {"promote": {"android-arm64"}, "rollback": {"android-arm64"}}},
			}
			objects := strictSwitchObjects(t, s, signed, files)
			previous := []byte("previous")
			objects[entryKey] = fakeObject{body: previous}
			if tc.committed {
				objects[entryKey] = fakeObject{body: entry}
				objects[current+sigPath] = fakeObject{body: files[sigPath]}
			}
			store := &switchStore{fakeStore: fakeStore{objects: objects}}
			s.objects = &verifiedSwitchStore{switchStore: store, t: t, currentKey: entryKey}
			marker := objects[target+sealMarkerName]
			var identity sealIdentity
			if err := json.Unmarshal(marker.body, &identity); err != nil {
				t.Fatal(err)
			}
			intent := transition{Product: "fenjue", Version: "2", Channel: "stable", Platform: "android-arm64",
				Operation: "promote", Actor: "builder", Expected: hashBytes(previous), Digest: digest,
				ManifestID: identity.ManifestID, FilesDigest: identity.FilesDigest, VerificationVersion: switchVerificationVersion,
				Manifest: signed.raw, Signature: signed.sig,
			}
			switch tc.fault {
			case "missing signature":
				intent.Signature = nil
			case "bad signature":
				intent.Signature = []byte("invalid")
			case "manifest ID":
				intent.ManifestID = hashBytes([]byte("different"))
			case "intent digest":
				intent.FilesDigest = hashBytes([]byte("different"))
			case "entry digest":
				intent.Digest = hashBytes([]byte("different"))
			case "marker digest", "legacy marker":
				identity.FilesDigest = ""
				if tc.fault == "marker digest" {
					identity.FilesDigest = hashBytes([]byte("different"))
				}
				marker.body, _ = json.Marshal(identity)
				objects[target+sealMarkerName] = marker
			case "missing artifact":
				delete(objects, target+"app.apk")
			case "bad artifact":
				objects[target+"app.apk"] = fakeObject{body: []byte("PAYLOAD")}
			case "bad length":
				objects[target+"app.apk"] = fakeObject{body: []byte("x")}
			case "corrupt sidecar":
				objects[target+sigPath] = fakeObject{body: []byte("SIDECAR")}
			case "current sidecar missing":
				delete(objects, current+sigPath)
			case "current sidecar corrupt":
				objects[current+sigPath] = fakeObject{body: []byte("SIDECAR")}
			case "read failure":
				store.getErr = func(key string) error {
					if key == target+"app.apk" {
						return errors.New("injected read failure")
					}
					return nil
				}
			}
			journal := filepath.Join(s.Root, pendingSwitchName)
			online := tc.mode == "promote" || tc.mode == "rollback"
			var err error
			if online {
				if err = s.InitializeRecovery(context.Background(), true); err != nil {
					t.Fatal(err)
				}
				w := servePublisherRequest(s, http.MethodPost, "/"+tc.mode+"?expected="+intent.Expected, nil, signed.raw, signed.sig)
				want := http.StatusOK
				if tc.fault != "" {
					want = http.StatusConflict
				}
				if w.Code != want {
					t.Fatalf("status = %d, want %d: %s", w.Code, want, w.Body.String())
				}
			} else {
				if err = atomicFile(journal, mustTransitionJSON(t, intent), 0600); err != nil {
					t.Fatal(err)
				}
				if tc.mode == "recover" {
					err = s.Recover(context.Background())
				} else {
					err = s.Reconcile(context.Background(), "switch", "resume")
				}
				if (err != nil) != (tc.fault != "") {
					t.Fatalf("unexpected reconcile outcome: %v", err)
				}
			}
			if store.count("PUT") != tc.wantWrites || store.count("DELETE") != 0 {
				t.Fatalf("unexpected Store writes: %v", store.ops)
			}
			if len(store.ops) != 0 {
				store.assertSingleBudget(t)
			}
			_, statErr := os.Stat(journal)
			if !online && tc.fault != "" {
				if statErr != nil || s.InitializeRecovery(context.Background(), true) == nil {
					t.Fatalf("failed reconciliation did not keep startup gated: %v", statErr)
				}
			} else if !os.IsNotExist(statErr) {
				t.Fatalf("unexpected intent state: %v", statErr)
			}
			audits, _ := filepath.Glob(filepath.Join(s.Root, "audit", "*.json"))
			if tc.fault == "" {
				if len(audits) != 1 || string(objects[entryKey].body) != string(entry) || string(objects[current+sigPath].body) != string(files[sigPath]) {
					t.Fatalf("switch incomplete, audit = %v", audits)
				}
			} else if len(audits) != 0 {
				t.Fatalf("audit written for rejected switch: %v", audits)
			}
		})
	}
}

func mustTransitionJSON(t *testing.T, intent transition) []byte {
	t.Helper()
	b, err := json.Marshal(intent)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
