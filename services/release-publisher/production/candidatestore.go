package publisher

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"time"
)

// SealCandidateToStore 是 SealCandidate 的对象存储版本：校验冻结候选后逐文件上传到
// `<prefix>/[<product>/]<version>/<platform>/`（焚诀无产品段），全部成功再写 `.sealed.json` 封存标记。
//
// 与本地文件系统不同，S3 没有目录级原子 rename；这里用「标记最后写入 + 失败时清理确定未提交的已上传对象」
// 保证桶内永远看不到半成品版本目录：只要 `.sealed.json` 不存在，该目录就视为未封存。
// 清理是否执行由 storeUncertain 决定：响应丢失、5xx、超时等不确定失败不 Delete，残留对象留给下次 seal 覆盖。
func SealCandidateToStore(ctx context.Context, root string, objects objectStore, prefix string, keys keyResolver, raw, sig []byte) error {
	ctx, cancel := context.WithTimeout(ctx, sealTimeout)
	defer cancel()
	m, frozen, err := freezeCandidate(root, keys, raw, sig)
	if err != nil {
		return err
	}
	if err = sealFrozenCandidateToStore(ctx, objects, prefix, m, frozen, hashBytes(raw)); err != nil {
		return err
	}
	// 清理本地冻结目录；失败不影响已封存结果。
	if err = os.RemoveAll(frozen); err != nil {
		return err
	}
	return nil
}

// sealFrozenCandidateToStore 只负责把已冻结并核验过的候选上传到对象存储并写封存标记；
// 本地冻结目录的清理留给调用方，以便在持有 per-candidate lock 时完成，避免 /status 看到半清理状态。
func sealFrozenCandidateToStore(ctx context.Context, objects objectStore, prefix string, m releaseManifest, frozen, id string) error {
	if m.Handoff {
		return errors.New("handoff candidate is not releasable")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	target := joinStoreKey(prefix, productPrefix(m.Product), m.Version, m.Platform)
	sealed, err := objects.Exists(ctx, joinStoreKey(target, sealMarkerName))
	if err != nil {
		return err
	}
	if sealed {
		return fs.ErrExist
	}
	uploaded := make([]string, 0, len(m.Files)+1)
	// 只有失败确定未被远端提交才清理；请求已发出后响应丢失、5xx、超时、取消都不能排除对象已存在，
	// 此时保留残留（位于无 marker 的版本目录下，按规则视为未封存，下次 seal 直接覆盖）比误删安全。
	cleanup := func() {
		for _, key := range uploaded {
			if ctx.Err() != nil {
				return
			}
			_ = objects.Delete(ctx, key)
		}
	}
	for _, file := range m.Files {
		local := filepath.Join(frozen, filepath.FromSlash(file.Path))
		key := joinStoreKey(target, file.Path)
		if err = objects.PutFile(ctx, key, local, contentTypeFor(file.Path)); err != nil {
			if !storeUncertain(err) {
				cleanup()
			}
			return err
		}
		uploaded = append(uploaded, key)
	}
	marker, err := json.Marshal(map[string]any{
		"manifestId": id,
		"product":    m.Product,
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
		if !storeUncertain(err) {
			cleanup()
		}
		return err
	}
	return nil
}
