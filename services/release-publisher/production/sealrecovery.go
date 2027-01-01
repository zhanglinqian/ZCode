package publisher

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"time"
)

// 严格封存只允许有长度和流式读取能力的 Store，不能用 GetBytes 加载整个制品。
type sealStore interface {
	objectStore
	Head(context.Context, string) (int64, error)
	GetTo(context.Context, string, io.Writer) error
}

type sealFile struct {
	Path   string `json:"path"`
	Key    string `json:"key"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}
type sealIdentity struct {
	ManifestID  string `json:"manifestId"`
	FilesDigest string `json:"filesDigest"`
	Product     string `json:"product"`
	Version     string `json:"version"`
	Platform    string `json:"platform"`
	Channel     string `json:"channel"`
}
type sealIntent struct {
	sealIdentity
	Manifest  []byte     `json:"manifest"`
	Signature []byte     `json:"signature"`
	Bucket    string     `json:"bucket"`
	Files     []sealFile `json:"files"`
}

func (s *Service) sealInventory(m releaseManifest, raw, sig []byte) (sealIntent, error) {
	target := joinStoreKey(s.Store.normalizedPrefix(), productPrefix(m.Product), m.Version, m.Platform)
	files := make([]sealFile, 0, len(m.Files))
	for _, f := range m.Files {
		digest, err := hex.DecodeString(f.SHA256)
		if err != nil || len(digest) != sha256.Size || f.Path == sealMarkerName || m.Handoff {
			return sealIntent{}, errors.New("invalid seal artifact")
		}
		key := joinStoreKey(target, f.Path)
		files = append(files, sealFile{f.Path, s.physicalKey(key), f.Size, f.SHA256})
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	b, err := json.Marshal(files)
	if err != nil {
		return sealIntent{}, err
	}
	return sealIntent{sealIdentity: sealIdentity{hashBytes(raw), hashBytes(b), m.Product, m.Version, m.Platform, m.Channel}, Manifest: raw, Signature: sig, Bucket: s.Store.Bucket, Files: files}, nil
}

// 沿用既有 S3 适配器的前缀规则。journal 保存实际桶内 key，调用仍用原 Store 接口的逻辑 key。
func (s *Service) physicalKey(key string) string {
	if resolver, ok := s.objects.(interface{ physicalKey(string) string }); ok {
		return resolver.physicalKey(key)
	}
	return key
}

func (s *Service) startSeal(ctx context.Context, m releaseManifest, raw, sig []byte) error {
	intent, err := s.sealInventory(m, raw, sig)
	if err != nil {
		return err
	}
	marker := joinStoreKey(s.Store.normalizedPrefix(), productPrefix(m.Product), m.Version, m.Platform, sealMarkerName)
	exists, err := s.objects.Exists(ctx, marker)
	if err != nil {
		return err
	}
	if exists {
		return os.ErrExist
	}
	b, err := json.Marshal(intent)
	if err != nil {
		return err
	}
	if err = atomicFile(filepath.Join(s.Root, pendingSealName), b, 0600); err != nil {
		return err
	}
	// PUT 出错时无法判断远端是否已提交，必须保留 intent 和冻结文件，禁止在线回滚。
	return s.finishSeal(ctx, intent, false)
}

// ResumeSeal 仅供离线命令调用。以签名原文重新生成全部路径，不信任 journal 里可编辑的对象键。
func (s *Service) ResumeSeal(ctx context.Context) error {
	s.writer.Lock()
	defer s.writer.Unlock()
	ctx, cancel := context.WithTimeout(ctx, sealTimeout)
	defer cancel()
	// 两类 intent 同时存在时不能只处理 seal；先报告 switch，避免恢复顺序被配置细节掩盖。
	if _, err := os.Lstat(filepath.Join(s.Root, pendingSwitchName)); !os.IsNotExist(err) {
		return errors.New("switch recovery required")
	}
	if _, err := s.requireSealStore(); err != nil {
		return err
	}
	intent, err := s.loadSealIntent()
	if err != nil {
		return err
	}
	if err = s.finishSeal(ctx, intent, true); err != nil {
		return err
	}
	_ = completeHandoffs(s.Root, intent.ManifestID)
	return nil
}

// requireSealStore 供离线 seal 对账使用：seal 必须有能 HEAD/流式读取的 Store。
func (s *Service) requireSealStore() (sealStore, error) {
	if s.objects == nil || s.Store == nil {
		return nil, errors.New("store required")
	}
	store, ok := s.objects.(sealStore)
	if !ok {
		return nil, errors.New("store cannot verify seal")
	}
	return store, nil
}

// loadSealIntent 读取 journal，用其中的签名 manifest 原文重新生成 inventory 并与 journal 逐字段比对；
// 不信任 journal 里可编辑的对象键。ResumeSeal 与 abortSeal 共用。
func (s *Service) loadSealIntent() (sealIntent, error) {
	b, err := os.ReadFile(filepath.Join(s.Root, pendingSealName))
	if err != nil {
		return sealIntent{}, err
	}
	var saved sealIntent
	if err = json.Unmarshal(b, &saved); err != nil {
		return saved, err
	}
	m, err := parseCandidate(s.keyFor, saved.Manifest, saved.Signature)
	if err != nil {
		return saved, err
	}
	intent, err := s.sealInventory(m, saved.Manifest, saved.Signature)
	if err != nil {
		return intent, err
	}
	if !reflect.DeepEqual(saved, intent) {
		return intent, errors.New("seal inventory mismatch")
	}
	return intent, nil
}

// sealAbortRecord 是 seal abort 的审计记录；键来自重新生成的 inventory 而非 journal 原文。
type sealAbortRecord struct {
	Action string `json:"action"`
	sealIdentity
	Keys []string `json:"keys"`
}

// sealAbortDeleteTimeout 限制 abort 中单次 Delete 的时长，避免个别对象拖垮 2 分钟总预算。
const sealAbortDeleteTimeout = 30 * time.Second

// abortSeal 放弃未封存的候选（全程 ≤2 分钟，每次 Delete ≤30 秒）：
// 先以签名 manifest 重新生成 deterministic keys（不信任 journal 里可编辑的键），再 bounded HEAD 确认
// marker 明确不存在——存在即已封存、不可删；随后逐个 Delete，全部完成后再次确认 marker 与对象均不存在，
// 才写审计、清 journal 与本地冻结目录。任一不确定（验签/清单不符、marker 或对象 HEAD 失败、Delete 失败/超时）
// 都不继续，保留 journal 供重跑；已删除的部分不回滚，它们位于无 marker 的版本目录下，按规则视为未封存。
func (s *Service) abortSeal(ctx context.Context) error {
	s.writer.Lock()
	defer s.writer.Unlock()
	ctx, cancel := context.WithTimeout(ctx, controlTimeout)
	defer cancel()
	// 两类 intent 同时存在时先对账 switch，与 ResumeSeal 保持同一恢复顺序。
	if _, err := os.Lstat(filepath.Join(s.Root, pendingSwitchName)); !os.IsNotExist(err) {
		return errors.New("switch recovery required")
	}
	store, err := s.requireSealStore()
	if err != nil {
		return err
	}
	intent, err := s.loadSealIntent()
	if err != nil {
		return err
	}
	target := joinStoreKey(s.storePrefix(), productPrefix(intent.Product), intent.Version, intent.Platform)
	marker := joinStoreKey(target, sealMarkerName)
	if err = requireObjectAbsent(ctx, store, marker); err != nil {
		return fmt.Errorf("abort refused, sealed marker must be confirmed absent: %w", err)
	}
	keys := make([]string, 0, len(intent.Files))
	for _, f := range intent.Files {
		keys = append(keys, joinStoreKey(target, f.Path))
	}
	for _, key := range keys {
		deleteCtx, deleteCancel := context.WithTimeout(ctx, sealAbortDeleteTimeout)
		err = store.Delete(deleteCtx, key)
		deleteCancel()
		if err != nil {
			return fmt.Errorf("delete %s: %w; journal retained", key, err)
		}
	}
	// 删除完成后再次确认 marker 与全部对象确实不存在，Store 状态不明时不清 journal。
	if err = requireObjectAbsent(ctx, store, marker); err != nil {
		return fmt.Errorf("recheck sealed marker: %w", err)
	}
	for _, key := range keys {
		if err = requireObjectAbsent(ctx, store, key); err != nil {
			return fmt.Errorf("recheck %s: %w", key, err)
		}
	}
	if err = writeAudit(s.Root, sealAbortRecord{Action: "abort", sealIdentity: intent.sealIdentity, Keys: keys}); err != nil {
		return err
	}
	return s.cleanupSeal(intent.ManifestID, filepath.Join(s.Root, intent.ManifestID+".frozen"), filepath.Join(s.Root, ".sealed-cleanup-"+intent.ManifestID))
}

// requireObjectAbsent 用 bounded HEAD 确认对象明确不存在；存在或读失败都返回错误。
func requireObjectAbsent(ctx context.Context, store sealStore, key string) error {
	_, err := store.Head(ctx, key)
	if errors.Is(err, errObjectNotFound) {
		return nil
	}
	if err == nil {
		return errors.New("object still exists: " + key)
	}
	return fmt.Errorf("HEAD %s: %w", key, err)
}

// loadSealMarker 读取并解析封存标记；不存在时返回 errObjectNotFound，尺寸或内容非法返回错误。
func loadSealMarker(ctx context.Context, store sealStore, key string) (sealIdentity, error) {
	size, err := store.Head(ctx, key)
	if errors.Is(err, errObjectNotFound) {
		return sealIdentity{}, errObjectNotFound
	}
	if err != nil {
		return sealIdentity{}, err
	}
	if size <= 0 || size > 64<<10 {
		return sealIdentity{}, errors.New("invalid marker size")
	}
	var b bytes.Buffer
	if err = store.GetTo(ctx, key, &boundedSealWriter{&b, size}); err != nil {
		return sealIdentity{}, err
	}
	var got sealIdentity
	if int64(b.Len()) != size || json.Unmarshal(b.Bytes(), &got) != nil {
		return sealIdentity{}, errors.New("invalid seal marker")
	}
	return got, nil
}

func readSealMarker(ctx context.Context, store sealStore, key string, want sealIdentity) (bool, error) {
	got, err := loadSealMarker(ctx, store, key)
	if errors.Is(err, errObjectNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if got != want {
		return false, errors.New("seal marker mismatch")
	}
	return true, nil
}

type boundedSealWriter struct {
	out       io.Writer
	remaining int64
}

func (w *boundedSealWriter) Write(p []byte) (int, error) {
	if int64(len(p)) > w.remaining {
		return 0, errors.New("object exceeds expected length")
	}
	n, err := w.out.Write(p)
	w.remaining -= int64(n)
	return n, err
}

func verifyStoredFile(ctx context.Context, store sealStore, key string, f sealFile) (bool, error) {
	return verifyStoredFileTo(ctx, store, key, f, nil)
}

// 可选输出只用于切换所需的控制文件，保证 PUT 使用已核验的同一份字节。
func verifyStoredFileTo(ctx context.Context, store sealStore, key string, f sealFile, output io.Writer) (bool, error) {
	size, err := store.Head(ctx, key)
	if errors.Is(err, errObjectNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if size != f.Size {
		return false, errors.New("artifact length mismatch")
	}
	hash := sha256.New()
	var sink io.Writer = hash
	if output != nil {
		sink = io.MultiWriter(hash, output)
	}
	w := &boundedSealWriter{sink, size}
	if err = store.GetTo(ctx, key, w); err != nil {
		return false, err
	}
	if w.remaining != 0 || hex.EncodeToString(hash.Sum(nil)) != f.SHA256 {
		return false, errors.New("artifact digest mismatch")
	}
	return true, nil
}

func (s *Service) finishSeal(ctx context.Context, intent sealIntent, resume bool) error {
	store, ok := s.objects.(sealStore)
	if !ok {
		return errors.New("store cannot verify seal")
	}
	target := joinStoreKey(s.Store.normalizedPrefix(), productPrefix(intent.Product), intent.Version, intent.Platform)
	marker := joinStoreKey(target, sealMarkerName)
	frozen := filepath.Join(s.Root, intent.ManifestID+".frozen")
	tomb := filepath.Join(s.Root, ".sealed-cleanup-"+intent.ManifestID)
	sealed := false
	var err error
	if resume {
		sealed, err = readSealMarker(ctx, store, marker, intent.sealIdentity)
		if err != nil {
			return err
		}
		if !sealed {
			if _, err = os.Lstat(tomb); !os.IsNotExist(err) {
				return errors.New("missing marker after local cleanup")
			}
			m, err := parseCandidate(s.keyFor, intent.Manifest, intent.Signature)
			if err != nil {
				return err
			}
			if err = verifyFrozenCandidate(frozen, m); err != nil {
				return err
			}
		}
	}
	var missing []sealFile
	for _, f := range intent.Files {
		key := joinStoreKey(target, f.Path)
		exists, err := verifyStoredFile(ctx, store, key, f)
		if err != nil {
			return fmt.Errorf("verify %s: %w", f.Path, err)
		}
		if !exists {
			if sealed {
				return errors.New("sealed artifact missing")
			}
			missing = append(missing, f)
		}
	}
	for _, f := range missing {
		key := joinStoreKey(target, f.Path)
		if err = store.PutFile(ctx, key, filepath.Join(frozen, f.Path), contentTypeFor(f.Path)); err != nil {
			return err
		}
		ok, err := verifyStoredFile(ctx, store, key, f)
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("uploaded artifact missing")
		}
	}
	if !sealed {
		b, err := json.Marshal(struct {
			sealIdentity
			SealedAt int64 `json:"sealedAt"`
		}{intent.sealIdentity, time.Now().UnixMilli()})
		if err != nil {
			return err
		}
		if err = store.PutBytes(ctx, marker, b, "application/json"); err != nil {
			return err
		}
		ok, err := readSealMarker(ctx, store, marker, intent.sealIdentity)
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("seal marker missing")
		}
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	return s.cleanupSeal(intent.ManifestID, frozen, tomb)
}

func (s *Service) cleanupSeal(id, frozen, tomb string) error {
	lock := s.candidateLock(id)
	lock.Lock()
	defer lock.Unlock()
	// 先原子移走冻结目录，避免 /status 将递归清理中的文件误读为零进度。
	_, err := os.Lstat(tomb)
	if os.IsNotExist(err) {
		_, frozenErr := os.Lstat(frozen)
		switch {
		case os.IsNotExist(frozenErr):
			// 冻结目录已不在（人工清理或 abort 前已删本地副本）：只需继续清 journal。
		case frozenErr != nil:
			return frozenErr
		default:
			if err = os.Rename(frozen, tomb); err != nil {
				return err
			}
		}
	} else if err != nil {
		return err
	} else if _, err = os.Lstat(frozen); !os.IsNotExist(err) {
		return errors.New("ambiguous frozen candidate")
	}
	if err = syncDir(s.Root); err != nil {
		return err
	}
	if err = os.Remove(filepath.Join(s.Root, pendingSealName)); err != nil {
		return err
	}
	if err = syncDir(s.Root); err != nil {
		return err
	}
	// 此时 marker 已确认（resume）或已确认不存在（abort），残留的 tombstone 不再参与候选解析。
	_ = os.RemoveAll(tomb)
	return nil
}
