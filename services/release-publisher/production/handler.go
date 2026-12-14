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
	Operators  map[string]map[string][]string
	Signers    map[string][]string
	Root, Web  string
	Key        ed25519.PublicKey
	Identities map[string][]string
	// Store 配置后，seal/promote/rollback 改为写对象存储（§4.6b）；为空时保持本地目录行为。
	Store   *StoreConfig
	objects objectStore
	writer  sync.Mutex
}

// ConfigureStore 在加载配置后调用：有 Store 配置时建立对象存储客户端。
func (s *Service) ConfigureStore() error {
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
	platforms := s.Identities[actor]
	// 签名身份只能发现待签任务、读取冻结文件和回传旁路文件；取回旁路文件仍属上传身份。
	signerCall := r.URL.Path == "/pending" || r.URL.Path == "/artifact" || (r.URL.Path == "/sidecar" && r.Method == "PUT")
	if r.URL.Path == "/promote" || r.URL.Path == "/rollback" {
		platforms = s.Operators[actor][r.URL.Path[1:]]
	} else if signerCall {
		platforms = s.Signers[actor]
	}
	if len(platforms) == 0 {
		http.Error(w, "forbidden", 403)
		return
	}
	raw, e := base64.StdEncoding.DecodeString(r.Header.Get("X-Manifest"))
	sig, err := base64.StdEncoding.DecodeString(r.Header.Get("X-Signature"))
	var m releaseManifest
	if e != nil || err != nil || verifyManifest(s.Key, raw, sig) != nil || json.Unmarshal(raw, &m) != nil || !versionName.MatchString(m.Version) || len(m.Files) == 0 {
		http.Error(w, "invalid manifest", 400)
		return
	}
	// 待签任务列表的范围由签名身份的可签平台决定，请求头清单只证明持有发布签名密钥。
	allowed := r.URL.Path == "/pending"
	for _, p := range platforms {
		if p == m.Platform {
			allowed = true
		}
	}
	if !allowed {
		http.Error(w, "forbidden", 403)
		return
	}
	// 没有配置签名身份的平台不存在签名往返，交接候选无处可去。
	if m.Handoff && !signable(s.Signers, m.Platform) {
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
				err = s.apply(transition{m.Platform, m.Version, expected, f.SHA256, r.URL.Path[1:], actor, channel}, false)
				break
			}
		}
	case r.URL.Path == "/pending" && r.Method == "GET":
		var list []handoffTask
		var ids []string
		if list, ids, err = pendingHandoffs(s.Root, platforms); err == nil {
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
		err = FreezeHandoff(s.Root, s.Key, raw, sig)
	case r.URL.Path == "/stage" && r.Method == "POST":
		frozen := false
		for _, p := range []string{dir + ".frozen", filepath.Join(s.Web, m.Version, m.Platform)} {
			if _, e := os.Stat(p); !os.IsNotExist(e) {
				frozen = true
			}
		}
		if !frozen && s.objects != nil {
			sealed, existsErr := s.objects.Exists(r.Context(), joinStoreKey(s.Store.normalizedPrefix(), m.Version, m.Platform, sealMarkerName))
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
			err = SealCandidateToStore(r.Context(), s.Root, s.objects, s.Store.normalizedPrefix(), s.Key, raw, sig)
		} else {
			err = SealCandidate(s.Root, s.Web, s.Key, raw, sig)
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
