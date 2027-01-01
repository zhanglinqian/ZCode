package publisher

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

const (
	pendingSwitchName = "pending-switch.json"
	pendingSealName   = "pending-seal.json"
	controlTimeout    = 2 * time.Minute
	sealTimeout       = 35 * time.Minute
)

// InitializeRecovery 在 listener 接管前运行。严格模式遇到 intent 即退出，避免启动时自动写入。
func (s *Service) InitializeRecovery(ctx context.Context, failIfPending bool) error {
	if failIfPending {
		if err := s.checkPendingIntents(); err != nil {
			return err
		}
		s.failIfPending = true
		return nil
	}
	return s.Recover(ctx)
}

func (s *Service) checkPendingIntents() error {
	for _, name := range []string{pendingSwitchName, pendingSealName} {
		_, err := os.Lstat(filepath.Join(s.Root, name))
		if err == nil {
			return fmt.Errorf("recovery required: %s", name)
		}
		if !os.IsNotExist(err) {
			return fmt.Errorf("check %s: %w", name, err)
		}
	}
	return nil
}

var entries = map[string]string{"macos-arm64": "latest-mac.yml", "android-arm64": "latest.json", "windows-x64": "latest.yml", "linux-x64": "latest-linux.yml"}

// releasePlatforms 是发布服务接受封存的全部平台；entries 的键是其子集（有 current 入口的平台）。
// source-server 对应焚诀独立并存方案 §4.6 的远端 Source Server 制品目录 `<version>/source-server/`。
var releasePlatforms = map[string]bool{"macos-arm64": true, "android-arm64": true, "windows-x64": true, "linux-x64": true, "source-server": true}

// channelDirs 把通道映射到入口目录；stable 缺省落 current/（兼容旧客户端），preview 落 current-preview/。
var channelDirs = map[string]string{"stable": "current", "preview": "current-preview"}

// Product 加入后旧的 pending-switch.json 没有 product 字段，零值空串由 productOf 归一为焚诀。
// ManifestID 是清单原文的 sha256，离线 reconcile 用它核对目标版本的封存标记；旧 intent 没有该字段时跳过核对。
type transition struct {
	Product, Platform, Version, Expected, Digest, Operation, Actor, Channel string
	ManifestID                                                              string
	VerificationVersion                                                     int    `json:"verificationVersion,omitempty"`
	FilesDigest                                                             string `json:"filesDigest,omitempty"`
	Manifest                                                                []byte `json:"manifest,omitempty"`
	Signature                                                               []byte `json:"signature,omitempty"`
}

// switchPreviousDir 按摘要保存切换前的 current 入口内容，供 reconcile abort 恢复 previous current。
const switchPreviousDir = "switch-previous"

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

// savePreviousCurrent 按摘要保存切换前的 current 入口内容。内容寻址使重复 promote 同一 previous 时幂等；
// 已有记录摘要不符说明 Root 被篡改或损坏，拒绝继续而不是覆盖。
func savePreviousCurrent(root, digest string, data []byte) error {
	if hashBytes(data) != digest {
		return errors.New("previous current digest mismatch")
	}
	path := filepath.Join(root, switchPreviousDir, digest)
	if saved, e := os.ReadFile(path); e == nil {
		if hashBytes(saved) != digest {
			return errors.New("previous current record corrupt")
		}
		return nil
	} else if !os.IsNotExist(e) {
		return e
	}
	return atomicFile(path, data, 0600)
}
func (s *Service) apply(ctx context.Context, t transition, replay bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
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
	if t.hasSwitchEvidence() && (s.objects == nil || s.Store == nil) {
		return errors.New("store required for verified switch")
	}
	if s.objects != nil {
		return s.applyThroughStore(ctx, t, replay, channelDir, entry, s.objects)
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
	intent := filepath.Join(s.Root, pendingSwitchName)
	if !replay {
		// 先持久化 previous current 再写 intent：保证"intent 存在"蕴含"previous 可恢复"，abort 才有依据。
		if actual != "" {
			if e = savePreviousCurrent(s.Root, t.Expected, old); e != nil {
				return e
			}
		}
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
func (s *Service) Recover(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, controlTimeout)
	defer cancel()
	data, e := os.ReadFile(filepath.Join(s.Root, pendingSwitchName))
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
	return s.apply(ctx, t, true)
}
