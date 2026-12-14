package publisher

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"
)

// SealCandidateToStore 是 SealCandidate 的对象存储版本：校验冻结候选后逐文件上传到
// `<prefix>/<version>/<platform>/`，全部成功再写 `.sealed.json` 封存标记。
//
// 与本地文件系统不同，S3 没有目录级原子 rename；这里用「标记最后写入 + 失败清理已上传对象」
// 保证桶内永远看不到半成品版本目录：只要 `.sealed.json` 不存在，该目录就视为未封存。
func SealCandidateToStore(ctx context.Context, root string, objects objectStore, prefix string, key ed25519.PublicKey, raw, sig []byte) error {
	m, frozen, err := freezeCandidate(root, key, raw, sig)
	if err != nil {
		return err
	}
	if m.Handoff {
		return errors.New("handoff candidate is not releasable")
	}
	target := joinStoreKey(prefix, m.Version, m.Platform)
	sealed, err := objects.Exists(ctx, joinStoreKey(target, sealMarkerName))
	if err != nil {
		return err
	}
	if sealed {
		return fs.ErrExist
	}
	uploaded := make([]string, 0, len(m.Files)+1)
	cleanup := func() {
		for _, key := range uploaded {
			_ = objects.Delete(context.WithoutCancel(ctx), key)
		}
	}
	for _, file := range m.Files {
		local := filepath.Join(frozen, filepath.FromSlash(file.Path))
		key := joinStoreKey(target, file.Path)
		if err = objects.PutFile(ctx, key, local, contentTypeFor(file.Path)); err != nil {
			cleanup()
			return err
		}
		uploaded = append(uploaded, key)
	}
	marker, err := json.Marshal(map[string]any{
		"manifestId": hashBytes(raw),
		"version":    m.Version,
		"platform":   m.Platform,
		"channel":    m.Channel,
		"sealedAt":   time.Now().UnixMilli(),
	})
	if err != nil {
		cleanup()
		return err
	}
	if err = objects.PutBytes(ctx, joinStoreKey(target, sealMarkerName), marker, "application/json"); err != nil {
		cleanup()
		return err
	}
	// 清理本地冻结目录；失败不影响已封存结果。
	if err = os.RemoveAll(frozen); err != nil {
		return err
	}
	return nil
}
