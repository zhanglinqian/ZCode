package publisher

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

var entries = map[string]string{"macos-arm64": "latest-mac.yml", "android-arm64": "latest.json", "windows-x64": "latest.yml", "linux-x64": "latest-linux.yml"}

// releasePlatforms 是发布服务接受封存的全部平台；entries 的键是其子集（有 current 入口的平台）。
// source-server 对应焚诀独立并存方案 §4.6 的远端 Source Server 制品目录 `<version>/source-server/`。
var releasePlatforms = map[string]bool{"macos-arm64": true, "android-arm64": true, "windows-x64": true, "linux-x64": true, "source-server": true}

// channelDirs 把通道映射到入口目录；stable 缺省落 current/（兼容旧客户端），preview 落 current-preview/。
var channelDirs = map[string]string{"stable": "current", "preview": "current-preview"}

// Product 加入后旧的 pending-switch.json 没有 product 字段，零值空串由 productOf 归一为焚诀。
type transition struct {
	Product, Platform, Version, Expected, Digest, Operation, Actor, Channel string
}

func hashBytes(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }
func syncDir(path string) error {
	d, e := os.Open(path)
	if e != nil {
		return e
	}
	defer d.Close()
	return d.Sync()
}
func atomicFile(path string, b []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	if e := os.MkdirAll(dir, 0755); e != nil {
		return e
	}
	f, e := os.CreateTemp(dir, ".pending-")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	if _, e = f.Write(b); e == nil {
		e = f.Chmod(mode)
	}
	if e == nil {
		e = f.Sync()
	}
	c := f.Close()
	if e != nil {
		return e
	}
	if c != nil {
		return c
	}
	if e = os.Rename(f.Name(), path); e != nil {
		return e
	}
	return syncDir(dir)
}
func (s *Service) apply(t transition, replay bool) error {
	// 兼容升级前写下的 pending-switch.json（没有 product 字段）：归一为焚诀后再拼路径。
	product, e := productOf(t.Product)
	if e != nil {
		return e
	}
	t.Product = product
	entry := entries[t.Platform]
	if entry == "" || !versionName.MatchString(t.Version) {
		return errors.New("invalid switch target")
	}
	channelDir, ok := channelDirs[t.Channel]
	if !ok {
		return errors.New("invalid channel")
	}
	if s.objects != nil {
		return s.applyThroughStore(t, replay, channelDir, entry, s.objects)
	}
	source := filepath.Join(s.Web, productPrefix(t.Product), t.Version, t.Platform)
	data, e := os.ReadFile(filepath.Join(source, entry))
	if e != nil {
		return e
	}
	if hashBytes(data) != t.Digest {
		return errors.New("target digest changed")
	}
	current := filepath.Join(s.Web, productPrefix(t.Product), channelDir, t.Platform, entry)
	old, e := os.ReadFile(current)
	actual := ""
	if e == nil {
		actual = hashBytes(old)
	} else if !os.IsNotExist(e) {
		return e
	}
	if actual != t.Expected && !(replay && actual == t.Digest) {
		return errors.New("current digest conflict")
	}
	record, e := json.Marshal(t)
	if e != nil {
		return e
	}
	intent := filepath.Join(s.Root, "pending-switch.json")
	if !replay {
		if e = atomicFile(intent, record, 0600); e != nil {
			return e
		}
	}
	if needsSidecarSignature(t.Platform) {
		rel := filepath.Join("signatures", t.Digest+".sig")
		sig, e := os.ReadFile(filepath.Join(source, rel))
		if e != nil {
			return e
		}
		if e = atomicFile(filepath.Join(filepath.Dir(current), rel), sig, 0644); e != nil {
			return e
		}
	}
	if e = atomicFile(current, data, 0644); e != nil {
		return e
	}
	if e = atomicFile(filepath.Join(s.Root, "audit", hashBytes(record)+".json"), record, 0600); e != nil {
		return e
	}
	if e = os.Remove(intent); e != nil {
		return e
	}
	return syncDir(s.Root)
}
func (s *Service) Recover() error {
	data, e := os.ReadFile(filepath.Join(s.Root, "pending-switch.json"))
	if os.IsNotExist(e) {
		return nil
	}
	if e != nil {
		return e
	}
	var t transition
	if e = json.Unmarshal(data, &t); e != nil {
		return e
	}
	return s.apply(t, true)
}
