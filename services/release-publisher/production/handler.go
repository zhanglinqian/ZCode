package publisher

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxUploadPart           = 4 << 20
	defaultUploadBodyExpiry = 90 * time.Second
	statusStoreTimeout      = 30 * time.Second
)

type Service struct {
	// 顶层授权表按平台列出焚诀的权限。其他产品各自使用 Products 内的授权表。
	Operators  map[string]map[string][]string
	Signers    map[string][]string
	Root, Web  string
	Key        ed25519.PublicKey
	Identities map[string][]string
	// Products 承载新产品的授权范围与清单验签公钥；为空时服务只有焚诀。
	Products map[string]*ProductConfig
	// Store 配置后，seal/promote/rollback 改为写对象存储（§4.6b）；为空时保持本地目录行为。
	Store   *StoreConfig
	objects objectStore
	writer  sync.Mutex

	// failIfPending 在启动时设置，recoveryRequired 由 writer 保护。
	failIfPending    bool
	recoveryRequired bool

	// per-candidate 锁用于 /status 与同候选上传/冻结/封存互斥；锁顺序固定为 writer → candidate lock。
	candidateMu    sync.Mutex
	candidateLocks map[string]*sync.Mutex
	// uploadBodyExpiry 仅用于测试缩短 /upload body read deadline；0 使用生产默认 90s。
	uploadBodyExpiry time.Duration
}

// candidateLock 返回候选独有的进程内锁，/status 只取这把锁而不等待全局 writer。
func (s *Service) candidateLock(id string) *sync.Mutex {
	s.candidateMu.Lock()
	defer s.candidateMu.Unlock()
	if s.candidateLocks == nil {
		s.candidateLocks = map[string]*sync.Mutex{}
	}
	lock := s.candidateLocks[id]
	if lock == nil {
		lock = &sync.Mutex{}
		s.candidateLocks[id] = lock
	}
	return lock
}

func (s *Service) uploadBodyDeadline() time.Duration {
	if s.uploadBodyExpiry > 0 {
		return s.uploadBodyExpiry
	}
	return defaultUploadBodyExpiry
}

// ConfigureStore 在启动时校验产品配置，有 Store 配置时建立对象存储客户端。
func (s *Service) ConfigureStore() error {
	if err := s.normalizeProducts(); err != nil {
		return err
	}
	if s.Store == nil || strings.TrimSpace(s.Store.Endpoint) == "" {
		return nil
	}
	store, err := newS3Store(*s.Store)
	if err != nil {
		return err
	}
	s.objects = store
	return nil
}

// HasStore 报告配置是否启用了对象存储（Store 段且 Endpoint 非空），供 -require-store 启动门禁判断。
func (s *Service) HasStore() bool {
	return s.Store != nil && strings.TrimSpace(s.Store.Endpoint) != ""
}

func (s *Service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// 身份头由受限 socket 对端的 Nginx 覆盖。每次请求携带同一份已签清单。
	actor := r.Header.Get("X-Publisher-Identity")
	// 签名身份只能发现待签任务、读取冻结文件和回传旁路文件；取回旁路文件仍属上传身份。
	// 具体哪张表由 scopeTable 按路径决定。
	scope := s.scopeFor(scopeTable(r.URL.Path, r.Method), actor)
	if len(scope) == 0 {
		http.Error(w, "forbidden", 403)
		return
	}
	raw, e := base64.StdEncoding.DecodeString(r.Header.Get("X-Manifest"))
	sig, err := base64.StdEncoding.DecodeString(r.Header.Get("X-Signature"))
	var m releaseManifest
	if e != nil || err != nil || json.Unmarshal(raw, &m) != nil || !versionName.MatchString(m.Version) || len(m.Files) == 0 {
		http.Error(w, "invalid manifest", 400)
		return
	}
	// 要先知道清单属于哪个产品才能取对应的验签公钥；产品名只做字符归一，不是业务判断。
	product, productErr := productOf(m.Product)
	if productErr != nil {
		http.Error(w, "invalid manifest", 400)
		return
	}
	m.Product = product
	key, keyErr := s.keyFor(product)
	if keyErr != nil || verifyManifest(key, raw, sig) != nil {
		http.Error(w, "invalid manifest", 400)
		return
	}
	var pendingPlatforms []string
	allowed := scope.allows(product, m.Platform)
	if r.URL.Path == "/pending" && r.Method == http.MethodGet {
		pendingPlatforms = scope.platformsOf(product)
		allowed = len(pendingPlatforms) > 0
	}
	if !allowed {
		http.Error(w, "forbidden", 403)
		return
	}
	// 没有配置签名身份的平台不存在签名往返，交接候选无处可去。
	if m.Handoff && !s.productSignable(product, m.Platform) {
		http.Error(w, "forbidden", 403)
		return
	}
	sum := sha256.Sum256(raw)
	id := hex.EncodeToString(sum[:])
	dir := filepath.Join(s.Root, id)
	for _, f := range m.Files {
		if !fs.ValidPath(f.Path) || f.Path == "." || f.Size < 0 {
			http.Error(w, "invalid file", 400)
			return
		}
		// 签名与入口清单要到签名之后才存在，交接候选里出现说明调用方弄错了候选类型。
		if m.Handoff && (f.Path == entries[m.Platform] || strings.HasSuffix(f.Path, ".sig")) {
			http.Error(w, "handoff must exclude signed artifacts", 400)
			return
		}
	}
	// /status 只取 per-candidate lock，不拿全局 writer；S3 慢操作期间仍可读。
	if r.URL.Path == "/status" && r.Method == http.MethodGet {
		s.handleStatus(w, r, m, id)
		return
	}
	// /upload body 的限长读取在全局 writer 与 per-candidate lock 之外完成，读完后重新校验候选。
	if r.URL.Path == "/upload" && r.Method == http.MethodPut {
		s.handleUpload(w, r, m, id)
		return
	}
	ctx := r.Context()
	var operationTimeout time.Duration
	if r.Method == http.MethodPost {
		switch r.URL.Path {
		case "/seal":
			operationTimeout = sealTimeout
		case "/stage", "/promote", "/rollback":
			operationTimeout = controlTimeout
		}
	}
	if operationTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, operationTimeout)
		defer cancel()
	}
	s.writer.Lock()
	defer s.writer.Unlock()
	if s.mutationBlocked() {
		http.Error(w, "recovery required", http.StatusServiceUnavailable)
		return
	}
	if ctx.Err() != nil {
		http.Error(w, "operation rejected", http.StatusConflict)
		return
	}
	switch {
	case (r.URL.Path == "/promote" || r.URL.Path == "/rollback") && r.Method == "POST":
		if !s.failIfPending {
			if err = s.Recover(ctx); err != nil {
				break
			}
		}
		expected := r.URL.Query().Get("expected")
		if expected == "" {
			http.Error(w, "expected digest required", 400)
			return
		}
		if expected == "none" {
			expected = ""
		}
		channel, channelErr := NormalizeChannel(m.Channel)
		if channelErr != nil {
			http.Error(w, channelErr.Error(), 400)
			return
		}
		err = fs.ErrNotExist
		for _, f := range m.Files {
			if f.Path == entries[m.Platform] {
				t := transition{Product: m.Product, Platform: m.Platform, Version: m.Version, Expected: expected, Digest: f.SHA256, Operation: r.URL.Path[1:], Actor: actor, Channel: channel, ManifestID: id}
				if s.failIfPending && s.objects != nil {
					// 清单原文和签名随 intent 持久化，重启后才能重新建立信任链。
					m.Channel = channel
					var inventory sealIntent
					inventory, err = s.sealInventory(m, raw, sig)
					if err != nil {
						break
					}
					t.VerificationVersion, t.FilesDigest = switchVerificationVersion, inventory.FilesDigest
					t.Manifest, t.Signature = raw, sig
				}
				err = s.apply(ctx, t, false)
				break
			}
		}
	case r.URL.Path == "/pending" && r.Method == "GET":
		var list []handoffTask
		var ids []string
		if list, ids, err = pendingHandoffs(s.Root, product, pendingPlatforms); err == nil {
			json.NewEncoder(w).Encode(map[string]any{"tasks": list, "ids": ids})
			return
		}
	case r.URL.Path == "/artifact" && r.Method == "GET":
		var i int
		// 只开放待签任务的冻结文件，普通候选即使短暂处于冻结态也不对签名身份可见。
		if !handoffOpen(s.Root, dir) {
			err = fs.ErrNotExist
		} else if i, err = fileIndex(r, m); err == nil {
			w.Header().Set("Content-Type", "application/octet-stream")
			err = sendFile(filepath.Join(dir+".frozen", m.Files[i].Path), w)
			if err == nil {
				return
			}
		}
	case r.URL.Path == "/sidecar" && r.Method == "PUT":
		var name string
		var data []byte
		if !handoffOpen(s.Root, dir) {
			err = fs.ErrNotExist
		} else if name, data, err = readSidecar(w, r, m); err == nil {
			// 只允许对已冻结的交接候选回传，未冻结的候选内容仍可变化，签名对象不确定。
			if _, err = os.Stat(dir + ".frozen"); err == nil {
				err = atomicFile(filepath.Join(dir+".handoff", name), data, 0600)
			}
		}
	case r.URL.Path == "/sidecar" && r.Method == "GET":
		var data []byte
		if data, err = loadSidecar(dir, r.URL.Query().Get("name")); err == nil {
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Write(data)
			return
		}
	case r.URL.Path == "/freeze" && r.Method == "POST" && m.Handoff:
		err = s.freezeHandoff(raw, sig, id)
	case r.URL.Path == "/stage" && r.Method == "POST":
		handled, stageErr := s.stageCandidate(w, ctx, m, id)
		if handled {
			return
		}
		err = stageErr
	case r.URL.Path == "/seal" && r.Method == "POST":
		err = s.sealCandidate(ctx, raw, sig, id)
		if err == nil {
			// 封存已经生效，完成标记写不进去只影响待签列表，不能把成功报成失败。
			_ = completeHandoffs(s.Root, id)
		}
	default:
		if _, e := os.Stat(filepath.Join(s.Root, id)); e != nil {
			http.Error(w, "inactive candidate", 409)
			return
		}
		if _, e := fileIndex(r, m); e != nil {
			http.Error(w, "invalid index", 400)
			return
		}
		http.NotFound(w, r)
		return
	}
	if err != nil {
		if operationTimeout > 0 && s.failIfPending && s.objects != nil && storeInterrupted(ctx, err) {
			s.recoveryRequired = true
		}
		http.Error(w, "operation rejected", 409)
		return
	}
	json.NewEncoder(w).Encode(map[string]string{"id": id})
}

// mutationBlocked 在 writer 下检查持久 intent 和本进程已观察到的 Store 中断。
func (s *Service) mutationBlocked() bool {
	if !s.failIfPending {
		return false
	}
	if !s.recoveryRequired && s.checkPendingIntents() != nil {
		s.recoveryRequired = true
	}
	return s.recoveryRequired
}

func storeInterrupted(ctx context.Context, err error) bool {
	return ctx.Err() != nil || errors.Is(err, context.Canceled) || isTimeout(err)
}

// freezeHandoff 在全局 writer 下只把 active→.frozen 的切换放进 per-candidate lock；
// 摘要核验与任务记录写入不再阻塞 /status。
func (s *Service) freezeHandoff(raw, sig []byte, id string) error {
	m, err := parseCandidate(s.keyFor, raw, sig)
	if err != nil {
		return err
	}
	lock := s.candidateLock(id)
	lock.Lock()
	frozen, err := freezeCandidateDir(s.Root, raw)
	lock.Unlock()
	if err != nil {
		return err
	}
	if err = verifyFrozenCandidate(frozen, m); err != nil {
		return err
	}
	return recordFrozenHandoff(s.Root, m, raw, sig)
}

// sealCandidate 在全局 writer 下完成 active→.frozen 切换后释放 per-candidate lock，
// S3 I/O 只保留全局 writer，/status 仍可读取冻结态 offset。
func (s *Service) sealCandidate(ctx context.Context, raw, sig []byte, id string) error {
	m, err := parseCandidate(s.keyFor, raw, sig)
	if err != nil {
		return err
	}
	lock := s.candidateLock(id)
	lock.Lock()
	frozen, err := freezeCandidateDir(s.Root, raw)
	lock.Unlock()
	if err != nil {
		return err
	}
	if err = verifyFrozenCandidate(frozen, m); err != nil {
		return err
	}
	if m.Handoff {
		return errors.New("handoff candidate is not releasable")
	}
	if s.objects != nil {
		prefix := ""
		if s.Store != nil {
			prefix = s.Store.normalizedPrefix()
		}
		if s.failIfPending {
			if err = s.startSeal(ctx, m, raw, sig); err != nil {
				return err
			}
			_ = completeHandoffs(s.Root, id)
			return nil
		}
		if err = sealFrozenCandidateToStore(ctx, s.objects, prefix, m, frozen, id); err != nil {
			return err
		}
		// 本地冻结目录清理短暂持有 per-candidate lock，/status 不会看到半清理目录。
		lock.Lock()
		err = os.RemoveAll(frozen)
		lock.Unlock()
		return err
	}
	lock.Lock()
	err = sealFrozenCandidate(s.Web, m, frozen)
	lock.Unlock()
	return err
}

// stageCandidate 在全局 writer 下检查冻结/封存状态，并在 per-candidate lock 内创建/复用活动候选目录。
func (s *Service) stageCandidate(w http.ResponseWriter, ctx context.Context, m releaseManifest, id string) (bool, error) {
	dir := filepath.Join(s.Root, id)
	frozen := false
	for _, p := range []string{dir + ".frozen", filepath.Join(s.Web, productPrefix(m.Product), m.Version, m.Platform)} {
		if _, e := os.Stat(p); !os.IsNotExist(e) {
			frozen = true
		}
	}
	if !frozen && s.objects != nil {
		prefix := ""
		if s.Store != nil {
			prefix = s.Store.normalizedPrefix()
		}
		sealed, existsErr := s.objects.Exists(ctx, joinStoreKey(prefix, productPrefix(m.Product), m.Version, m.Platform, sealMarkerName))
		if existsErr != nil {
			return false, existsErr
		}
		frozen = sealed
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if frozen {
		http.Error(w, "frozen", 409)
		return true, nil
	}
	// 本地目录变更才需要 per-candidate lock；S3 存在性检查只受全局 writer 串行化，不阻塞 /status。
	lock := s.candidateLock(id)
	lock.Lock()
	_, statErr := os.Stat(dir)
	fresh := os.IsNotExist(statErr)
	err := os.MkdirAll(dir, 0700)
	if err == nil {
		// 冻结的待签件按路径、长度和摘要复用，完整候选无需重传安装包；失败时只清理本次新建的目录。
		if err = reuseFrozen(s.Root, dir, m); err != nil && fresh {
			os.RemoveAll(dir)
		}
	}
	if err == nil && admit(s.Root, id, m.Files) != nil {
		if fresh {
			os.RemoveAll(dir)
		}
		lock.Unlock()
		http.Error(w, "capacity unavailable", 507)
		return true, nil
	}
	lock.Unlock()
	return false, err
}

// handleStatus 在 per-candidate lock 内解析 active → .frozen → matching sealed marker，
// 不等待全局 writer。文件不存在时 offset 为 0；封存且本地已清理时返回签名清单大小。
func (s *Service) handleStatus(w http.ResponseWriter, r *http.Request, m releaseManifest, id string) {
	dir := filepath.Join(s.Root, id)
	lock := s.candidateLock(id)
	lock.Lock()
	dataDir, local := resolveCandidateDir(dir)
	if local {
		i, err := fileIndex(r, m)
		if err != nil {
			lock.Unlock()
			http.Error(w, "invalid index", 400)
			return
		}
		info, err := os.Stat(filepath.Join(dataDir, m.Files[i].Path))
		var offset int64
		if err == nil {
			offset = info.Size()
		} else if !os.IsNotExist(err) {
			lock.Unlock()
			http.Error(w, "stat failed", 500)
			return
		}
		lock.Unlock()
		json.NewEncoder(w).Encode(map[string]int64{"offset": offset})
		return
	}
	if sealedCandidateCleanup(dir) && (s.objects == nil || s.Store == nil) {
		lock.Unlock()
		http.Error(w, "recovery required", http.StatusServiceUnavailable)
		return
	}
	sealed, err := s.sealedCandidateMarker(r.Context(), m, id)
	if err != nil {
		lock.Unlock()
		http.Error(w, "stat failed", 500)
		return
	}
	if !sealed {
		lock.Unlock()
		http.Error(w, "inactive candidate", 409)
		return
	}
	i, err := fileIndex(r, m)
	if err != nil {
		lock.Unlock()
		http.Error(w, "invalid index", 400)
		return
	}
	offset := m.Files[i].Size
	lock.Unlock()
	json.NewEncoder(w).Encode(map[string]int64{"offset": offset})
}

// resolveCandidateDir 在锁内选择当前数据目录：活动目录优先，其次冻结目录。
func resolveCandidateDir(dir string) (string, bool) {
	if _, err := os.Stat(dir); err == nil {
		return dir, true
	}
	if _, err := os.Stat(dir + ".frozen"); err == nil {
		return dir + ".frozen", true
	}
	return "", false
}

// sealedCandidateCleanup 报告冻结目录是否已被已核验的 seal 移入 tombstone。
func sealedCandidateCleanup(dir string) bool {
	_, err := os.Lstat(filepath.Join(filepath.Dir(dir), ".sealed-cleanup-"+filepath.Base(dir)))
	return err == nil
}

// sealedCandidateMarker 校验对象存储里的封存标记确实属于当前候选与清单。
func (s *Service) sealedCandidateMarker(ctx context.Context, m releaseManifest, id string) (bool, error) {
	if s.objects == nil {
		return false, nil
	}
	prefix := ""
	if s.Store != nil {
		prefix = s.Store.normalizedPrefix()
	}
	key := joinStoreKey(prefix, productPrefix(m.Product), m.Version, m.Platform, sealMarkerName)
	storeCtx, cancel := context.WithTimeout(ctx, statusStoreTimeout)
	defer cancel()
	data, err := s.objects.GetBytes(storeCtx, key)
	if errors.Is(err, errObjectNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var marker struct {
		ManifestID string `json:"manifestId"`
		Product    string `json:"product"`
		Version    string `json:"version"`
		Platform   string `json:"platform"`
		Channel    string `json:"channel"`
	}
	if json.Unmarshal(data, &marker) != nil {
		return false, nil
	}
	product, productErr := productOf(m.Product)
	channel, channelErr := NormalizeChannel(m.Channel)
	if productErr != nil || channelErr != nil {
		return false, nil
	}
	if marker.ManifestID != id || marker.Product != product || marker.Version != m.Version || marker.Platform != m.Platform || marker.Channel != channel {
		return false, nil
	}
	return true, nil
}

// handleUpload 在锁外限长读取 body，随后按 writer → candidate lock 顺序重新校验候选与 offset 再落盘。
func (s *Service) handleUpload(w http.ResponseWriter, r *http.Request, m releaseManifest, id string) {
	dir := filepath.Join(s.Root, id)
	// 保持原有校验顺序：候选不存在先返回 409，再校验 file 与 offset。
	if _, e := os.Stat(dir); e != nil {
		http.Error(w, "inactive candidate", 409)
		return
	}
	i, e := fileIndex(r, m)
	if e != nil {
		http.Error(w, "invalid index", 400)
		return
	}
	offset, e := strconv.ParseInt(r.URL.Query().Get("offset"), 10, 64)
	if e != nil {
		http.Error(w, "invalid offset", 400)
		return
	}

	// body 读取必须在全局 writer 和 per-candidate lock 之外，并施加独立的绝对 read deadline。
	controller := http.NewResponseController(w)
	_ = controller.SetReadDeadline(time.Now().Add(s.uploadBodyDeadline()))
	limited := http.MaxBytesReader(w, r.Body, maxUploadPart)
	data, readErr := io.ReadAll(limited)
	if readErr != nil {
		// 先把 read deadline 压到当前时刻再关闭 body，避免 net/http 在失败路径排空剩余 body 时阻塞响应；
		// 关闭后再清除 deadline，避免影响后续连接上的请求。
		_ = controller.SetReadDeadline(time.Now())
		_ = limited.Close()
	}
	_ = controller.SetReadDeadline(time.Time{})
	if readErr != nil {
		code, message := classifyUploadBodyError(readErr)
		http.Error(w, message, code)
		return
	}

	s.writer.Lock()
	defer s.writer.Unlock()
	if s.mutationBlocked() {
		http.Error(w, "recovery required", http.StatusServiceUnavailable)
		return
	}
	if r.Context().Err() != nil {
		return
	}
	lock := s.candidateLock(id)
	lock.Lock()
	defer lock.Unlock()

	// 读 body 窗口内可能发生了 freeze/seal，落盘前重新校验 active/frozen/sealed/index/offset/size。
	if _, e := os.Stat(dir); e != nil {
		http.Error(w, "inactive candidate", 409)
		return
	}
	if _, e := os.Stat(dir + ".frozen"); e == nil {
		http.Error(w, "inactive candidate", 409)
		return
	} else if !os.IsNotExist(e) {
		http.Error(w, "operation rejected", 409)
		return
	}
	if s.Web != "" {
		if _, e := os.Stat(filepath.Join(s.Web, productPrefix(m.Product), m.Version, m.Platform)); e == nil {
			http.Error(w, "frozen", 409)
			return
		} else if !os.IsNotExist(e) {
			http.Error(w, "operation rejected", 409)
			return
		}
	}
	if i, e = fileIndex(r, m); e != nil {
		http.Error(w, "invalid index", 400)
		return
	}
	f := m.Files[i]
	n := int64(len(data))
	if n == 0 || n > maxUploadPart || offset < 0 || offset > f.Size || n > f.Size-offset {
		http.Error(w, "operation rejected", 409)
		return
	}
	path := filepath.Join(dir, f.Path)
	err := os.MkdirAll(filepath.Dir(path), 0700)
	if err == nil {
		err = appendPart(path, offset, f.Size, data)
	}
	if err != nil {
		http.Error(w, "operation rejected", 409)
		return
	}
	json.NewEncoder(w).Encode(map[string]string{"id": id})
}

// classifyUploadBodyError 区分 body read 超时、超限、客户端断开与其它畸形错误。
func classifyUploadBodyError(err error) (int, string) {
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		return http.StatusRequestEntityTooLarge, "body too large"
	}
	if isTimeout(err) {
		return http.StatusRequestTimeout, "body timeout"
	}
	if isUploadDisconnect(err) {
		return http.StatusBadRequest, "disconnect"
	}
	return http.StatusBadRequest, "invalid body"
}

func isTimeout(err error) bool {
	if errors.Is(err, os.ErrDeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func isUploadDisconnect(err error) bool {
	if errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) ||
		errors.Is(err, net.ErrClosed) || errors.Is(err, context.Canceled) ||
		errors.Is(err, http.ErrBodyReadAfterClose) {
		return true
	}
	var opErr *net.OpError
	return errors.As(err, &opErr)
}
