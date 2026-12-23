package publisher

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

var candidateLock sync.Mutex
var versionName = regexp.MustCompile("^[0-9][a-zA-Z0-9.-]{0,63}$")

type artifact struct {
	Path   string
	Size   int64
	SHA256 string
}
type releaseManifest struct {
	Platform string
	Version  string
	Files    []artifact
	// Channel 标记发布通道：stable（缺省，兼容旧清单）落 current/，preview 落 current-preview/。
	// 写进已签名清单防止通道被未签名参数篡改；未知值由服务端拒绝。
	Channel string `json:"channel,omitempty"`
	// Product 标记清单属于哪个产品：空值兼容旧清单视为焚诀。其他产品的键前缀由 productPrefix 给出。
	Product string `json:"product,omitempty"`
	// Handoff 标记待签交接候选：只承载安装包与 blockmap，冻结后供签名身份读取，不能封存上线。
	Handoff bool `json:"handoff,omitempty"`
}

// NormalizeChannel 把清单通道归一为合法值；空值兼容旧清单视为 stable，未知值报错。
func NormalizeChannel(channel string) (string, error) {
	switch channel {
	case "":
		return "stable", nil
	case "stable", "preview":
		return channel, nil
	default:
		return "", errors.New("invalid channel")
	}
}

// SealCandidate freezes a service-owned upload directory before inspecting its contents.
func SealCandidate(root, web string, keys keyResolver, raw, sig []byte) error {
	m, frozen, err := freezeCandidate(root, keys, raw, sig)
	if err != nil {
		return err
	}
	// 交接候选只用于签名往返，进入正式目录前必须由完整候选重新封存。
	if m.Handoff {
		return errors.New("handoff candidate is not releasable")
	}
	parent := filepath.Join(web, productPrefix(m.Product), m.Version)
	if err = os.MkdirAll(parent, 0755); err != nil {
		return err
	}
	target := filepath.Join(parent, m.Platform)
	if _, err := os.Lstat(target); err == nil {
		return fs.ErrExist
	} else if !os.IsNotExist(err) {
		return err
	}
	return os.Rename(frozen, target)
}

// FreezeHandoff 校验交接候选后保持冻结，并写入待签任务记录供签名身份发现。
func FreezeHandoff(root string, keys keyResolver, raw, sig []byte) error {
	m, _, err := freezeCandidate(root, keys, raw, sig)
	if err != nil {
		return err
	}
	if !m.Handoff {
		return errors.New("not a handoff candidate")
	}
	task, err := json.Marshal(handoffTask{
		Manifest:  base64.StdEncoding.EncodeToString(raw),
		Signature: base64.StdEncoding.EncodeToString(sig),
	})
	if err != nil {
		return err
	}
	dir := filepath.Join(root, hashBytes(raw))
	if err = os.MkdirAll(dir+".handoff", 0700); err != nil {
		return err
	}
	return atomicFile(dir+".task", task, 0600)
}

// freezeCandidate 把上传目录改名为冻结目录后再核验内容；核验通过前不开放读权限。
func freezeCandidate(root string, keys keyResolver, raw, sig []byte) (releaseManifest, string, error) {
	var m releaseManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return m, "", err
	}
	if !versionName.MatchString(m.Version) || len(m.Files) == 0 {
		return m, "", errors.New("invalid manifest")
	}
	product, productErr := productOf(m.Product)
	if productErr != nil {
		return m, "", productErr
	}
	m.Product = product
	// 按清单声明的产品取验签公钥；业务判断（平台、通道、文件）必须在验签通过之后。
	key, keyErr := keys(product)
	if keyErr != nil {
		return m, "", keyErr
	}
	if err := verifyManifest(key, raw, sig); err != nil {
		return m, "", err
	}
	// source-server 平台只封存远端 Source Server 制品，没有 current 入口：
	// /promote 找不到入口清单文件（entries 无此键）而拒绝，apply 也会以 invalid switch target 兜底。
	if !releasePlatforms[m.Platform] {
		return m, "", errors.New("invalid platform")
	}
	normalizedChannel, channelErr := NormalizeChannel(m.Channel)
	if channelErr != nil {
		return m, "", channelErr
	}
	m.Channel = normalizedChannel
	files := map[string]artifact{}
	for _, f := range m.Files {
		if !fs.ValidPath(f.Path) || f.Path == "." || f.Size < 0 {
			return m, "", errors.New("invalid artifact")
		}
		if _, ok := files[f.Path]; ok {
			return m, "", errors.New("duplicate artifact")
		}
		// 签名与入口清单要到签名之后才存在，交接候选里出现即说明调用方弄错了候选类型。
		if m.Handoff && (f.Path == entries[m.Platform] || strings.HasSuffix(f.Path, ".sig")) {
			return m, "", errors.New("handoff candidate must exclude signed artifacts")
		}
		files[f.Path] = f
	}
	id := hashBytes(raw)
	candidateLock.Lock()
	defer candidateLock.Unlock()
	frozen := filepath.Join(root, id+".frozen")
	if _, err := os.Stat(frozen); os.IsNotExist(err) {
		if err = os.Rename(filepath.Join(root, id), frozen); err != nil {
			return m, "", err
		}
	} else if err != nil {
		return m, "", err
	}
	err := filepath.WalkDir(frozen, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(frozen, path)
		if err != nil {
			return err
		}
		f, ok := files[filepath.ToSlash(rel)]
		if !ok || !d.Type().IsRegular() {
			return errors.New("unexpected artifact")
		}
		delete(files, f.Path)
		return verifyArtifact(path, f.Size, f.SHA256)
	})
	if err != nil {
		return m, "", err
	}
	if len(files) > 0 {
		return m, "", errors.New("missing artifacts")
	}
	// 验签和摘要校验完成后再开放静态读取权限，避免未验证内容被 Nginx 提供下载。
	if err = filepath.WalkDir(frozen, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return os.Chmod(path, 0755)
		}
		return os.Chmod(path, 0644)
	}); err != nil {
		return m, "", err
	}
	return m, frozen, nil
}
