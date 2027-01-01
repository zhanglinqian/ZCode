package publisher

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// applyThroughStore 是 apply 的对象存储版本：入口清单与 Android 签名均从桶读取/写入。
// 单对象 PUT 在 S3 兼容实现里是原子的，因此 `current/<platform>/<entry>` 的切换等价于
// 本地文件的原子替换；意图文件与审计仍留在本地 Root，崩溃恢复语义不变。
func (s *Service) applyThroughStore(ctx context.Context, t transition, replay bool, channelDir, entry string, objects objectStore) error {
	prefix := s.Store.normalizedPrefix()

	verified := t.hasSwitchEvidence()
	var data []byte
	var sidecar switchSidecar
	var e error
	if verified {
		data, sidecar, e = s.verifySwitchObjects(ctx, t, entry, objects)
	} else {
		sourceKey := joinStoreKey(prefix, productPrefix(t.Product), t.Version, t.Platform, entry)
		data, e = objects.GetBytes(ctx, sourceKey)
		if e == nil && hashBytes(data) != t.Digest {
			e = errors.New("target digest changed")
		}
	}
	if e != nil {
		return e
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
		return fmt.Errorf("current digest conflict: actual %q, previous %q, target %q", actual, t.Expected, t.Digest)
	}
	if verified && replay && actual == t.Digest {
		// current 已提交。Android 的入口签名也必须完整，才可补审计并清 intent。
		if sidecar.file.Path != "" {
			key := joinStoreKey(prefix, productPrefix(t.Product), channelDir, t.Platform, sidecar.file.Path)
			if e = requireVerifiedSwitchFile(ctx, objects, key, sidecar.file, nil); e != nil {
				return e
			}
		}
		if e = ctx.Err(); e != nil {
			return e
		}
		return completeSwitch(s.Root, t)
	}
	record, e := json.Marshal(t)
	if e != nil {
		return e
	}
	intent := filepath.Join(s.Root, pendingSwitchName)
	if e = ctx.Err(); e != nil {
		return e
	}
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
		sigRel := joinStoreKey("signatures", t.Digest+".sig")
		sig := sidecar.data
		if !verified {
			sigKey := joinStoreKey(prefix, productPrefix(t.Product), t.Version, t.Platform, sigRel)
			sig, e = objects.GetBytes(ctx, sigKey)
			if e != nil {
				return e
			}
		}
		if e = objects.PutBytes(ctx, joinStoreKey(prefix, productPrefix(t.Product), channelDir, t.Platform, sigRel), sig, contentTypeFor(sigRel)); e != nil {
			return e
		}
	}

	if e = objects.PutBytes(ctx, currentKey, data, contentTypeFor(entry)); e != nil {
		return e
	}
	if e = ctx.Err(); e != nil {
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

const switchVerificationVersion = 1

func (t transition) hasSwitchEvidence() bool {
	return t.VerificationVersion != 0 || t.FilesDigest != "" || t.Manifest != nil || t.Signature != nil
}

type switchSidecar struct {
	file sealFile
	data []byte
}

// 严格切换复用 seal 的清单身份和 canonical inventory，逐项验证源对象。
// 只有入口清单和签名旁路需要留在内存，制品正文只流入摘要。
func (s *Service) verifySwitchObjects(ctx context.Context, t transition, entry string, store objectStore) ([]byte, switchSidecar, error) {
	var sidecar switchSidecar
	if t.VerificationVersion != switchVerificationVersion || t.ManifestID == "" || t.FilesDigest == "" || len(t.Manifest) == 0 || len(t.Signature) == 0 {
		return nil, sidecar, errors.New("incomplete or unsupported switch verification evidence")
	}
	m, err := parseCandidate(s.keyFor, t.Manifest, t.Signature)
	if err != nil {
		return nil, sidecar, fmt.Errorf("verify switch manifest: %w", err)
	}
	inventory, err := s.sealInventory(m, t.Manifest, t.Signature)
	if err != nil {
		return nil, sidecar, err
	}
	want := sealIdentity{t.ManifestID, t.FilesDigest, t.Product, t.Version, t.Platform, t.Channel}
	if inventory.sealIdentity != want {
		return nil, sidecar, errors.New("switch manifest identity or inventory digest mismatch")
	}
	target := joinStoreKey(s.storePrefix(), productPrefix(t.Product), t.Version, t.Platform)
	sealed, err := readSealMarker(ctx, store, joinStoreKey(target, sealMarkerName), want)
	if err != nil {
		return nil, sidecar, fmt.Errorf("verify switch sealed marker: %w", err)
	}
	if !sealed {
		return nil, sidecar, errors.New("switch sealed marker missing")
	}
	var entryData, sigData bytes.Buffer
	sidecarPath := ""
	if needsSidecarSignature(t.Platform) {
		sidecarPath = joinStoreKey("signatures", t.Digest+".sig")
	}
	entryFound := false
	for _, file := range inventory.Files {
		var output io.Writer
		switch file.Path {
		case entry:
			if file.SHA256 != t.Digest {
				return nil, sidecar, errors.New("switch entry digest mismatch")
			}
			entryFound = true
			output = &entryData
		case sidecarPath:
			sidecar.file = file
			output = &sigData
		}
		if output != nil && file.Size > sidecarLimit {
			return nil, sidecar, fmt.Errorf("switch control file too large: %s", file.Path)
		}
		if err = requireVerifiedSwitchFile(ctx, store, joinStoreKey(target, file.Path), file, output); err != nil {
			return nil, sidecar, err
		}
	}
	if !entryFound || (sidecarPath != "" && sidecar.file.Path == "") {
		return nil, sidecar, errors.New("signed switch inventory missing entry or required sidecar")
	}
	sidecar.data = sigData.Bytes()
	return entryData.Bytes(), sidecar, nil
}

func requireVerifiedSwitchFile(ctx context.Context, store objectStore, key string, file sealFile, output io.Writer) error {
	ok, err := verifyStoredFileTo(ctx, store, key, file, output)
	if err != nil {
		return fmt.Errorf("verify switch object %s: %w", key, err)
	}
	if !ok {
		return fmt.Errorf("switch object missing: %s", key)
	}
	return nil
}
