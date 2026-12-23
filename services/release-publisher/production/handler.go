package publisher

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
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
	s.writer.Lock()
	defer s.writer.Unlock()
	switch {
	case (r.URL.Path == "/promote" || r.URL.Path == "/rollback") && r.Method == "POST":
		if err = s.Recover(); err != nil {
			break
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
				err = s.apply(transition{m.Product, m.Platform, m.Version, expected, f.SHA256, r.URL.Path[1:], actor, channel}, false)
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
		err = FreezeHandoff(s.Root, s.keyFor, raw, sig)
	case r.URL.Path == "/stage" && r.Method == "POST":
		frozen := false
		for _, p := range []string{dir + ".frozen", filepath.Join(s.Web, productPrefix(m.Product), m.Version, m.Platform)} {
			if _, e := os.Stat(p); !os.IsNotExist(e) {
				frozen = true
			}
		}
		if !frozen && s.objects != nil {
			sealed, existsErr := s.objects.Exists(r.Context(), joinStoreKey(s.Store.normalizedPrefix(), productPrefix(m.Product), m.Version, m.Platform, sealMarkerName))
			if existsErr != nil {
				http.Error(w, "operation rejected", 409)
				return
			}
			frozen = sealed
		}
		if frozen {
			http.Error(w, "frozen", 409)
			return
		}
		_, statErr := os.Stat(dir)
		fresh := os.IsNotExist(statErr)
		if err = os.MkdirAll(dir, 0700); err == nil {
			// 冻结的待签件按路径、长度和摘要复用，完整候选无需重传安装包；失败时只清理本次新建的目录。
			if err = reuseFrozen(s.Root, dir, m); err != nil && fresh {
				os.RemoveAll(dir)
			}
		}
		if err == nil && admit(s.Root, id, m.Files) != nil {
			if fresh {
				os.RemoveAll(dir)
			}
			http.Error(w, "capacity unavailable", 507)
			return
		}
	case r.URL.Path == "/seal" && r.Method == "POST":
		if s.objects != nil {
			err = SealCandidateToStore(r.Context(), s.Root, s.objects, s.Store.normalizedPrefix(), s.keyFor, raw, sig)
		} else {
			err = SealCandidate(s.Root, s.Web, s.keyFor, raw, sig)
		}
		if err == nil {
			// 封存已经生效，完成标记写不进去只影响待签列表，不能把成功报成失败。
			_ = completeHandoffs(s.Root, id)
		}
	default:
		if _, e := os.Stat(dir); e != nil {
			http.Error(w, "inactive candidate", 409)
			return
		}
		i, e := fileIndex(r, m)
		if e != nil {
			http.Error(w, "invalid index", 400)
			return
		}
		f := m.Files[i]
		path := filepath.Join(dir, f.Path)
		if r.Method == "GET" && r.URL.Path == "/status" {
			info, e := os.Stat(path)
			var offset int64
			if e == nil {
				offset = info.Size()
			} else if !os.IsNotExist(e) {
				http.Error(w, "stat failed", 500)
				return
			}
			json.NewEncoder(w).Encode(map[string]int64{"offset": offset})
			return
		}
		if r.Method != "PUT" || r.URL.Path != "/upload" {
			http.NotFound(w, r)
			return
		}
		offset, e := strconv.ParseInt(r.URL.Query().Get("offset"), 10, 64)
		if e != nil {
			http.Error(w, "invalid offset", 400)
			return
		}
		data, e := io.ReadAll(http.MaxBytesReader(w, r.Body, 4<<20))
		if e != nil {
			http.Error(w, "invalid body", 400)
			return
		}
		err = os.MkdirAll(filepath.Dir(path), 0700)
		if err == nil {
			err = appendPart(path, offset, f.Size, data)
		}
	}
	if err != nil {
		http.Error(w, "operation rejected", 409)
		return
	}
	json.NewEncoder(w).Encode(map[string]string{"id": id})
}
