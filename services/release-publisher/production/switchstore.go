package publisher

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// applyThroughStore 是 apply 的对象存储版本：入口清单与 Android 签名均从桶读取/写入。
// 单对象 PUT 在 S3 兼容实现里是原子的，因此 `current/<platform>/<entry>` 的切换等价于
// 本地文件的原子替换；意图文件与审计仍留在本地 Root，崩溃恢复语义不变。
func (s *Service) applyThroughStore(t transition, replay bool, channelDir, entry string, objects objectStore) error {
	ctx := context.Background()
	prefix := s.Store.normalizedPrefix()

	sourceKey := joinStoreKey(prefix, productPrefix(t.Product), t.Version, t.Platform, entry)
	data, e := objects.GetBytes(ctx, sourceKey)
	if e != nil {
		return e
	}
	if hashBytes(data) != t.Digest {
		return errors.New("target digest changed")
	}

	currentKey := joinStoreKey(prefix, productPrefix(t.Product), channelDir, t.Platform, entry)
	actual := ""
	old, e := objects.GetBytes(ctx, currentKey)
	if e == nil {
		actual = hashBytes(old)
	} else if !errors.Is(e, errObjectNotFound) {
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
		sigRel := joinStoreKey("signatures", t.Digest+".sig")
		sigKey := joinStoreKey(prefix, productPrefix(t.Product), t.Version, t.Platform, sigRel)
		sig, e := objects.GetBytes(ctx, sigKey)
		if e != nil {
			return e
		}
		if e = objects.PutBytes(ctx, joinStoreKey(prefix, productPrefix(t.Product), channelDir, t.Platform, sigRel), sig, contentTypeFor(sigRel)); e != nil {
			return e
		}
	}

	if e = objects.PutBytes(ctx, currentKey, data, contentTypeFor(entry)); e != nil {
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
