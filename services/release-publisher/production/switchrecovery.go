package publisher

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// storePrefix 返回 Store 配置的前缀；与 handler/switch 现有调用一致，拼进传给 objectStore 的 key。
func (s *Service) storePrefix() string {
	if s.Store == nil {
		return ""
	}
	return s.Store.normalizedPrefix()
}

// readSwitchIntent 读取并校验 pending-switch.json，返回归一后的 transition。
// Reconcile 已确认文件存在；这里的读取或解析失败一律按不确定处理。
func (s *Service) readSwitchIntent() (transition, error) {
	data, err := os.ReadFile(filepath.Join(s.Root, pendingSwitchName))
	if err != nil {
		return transition{}, err
	}
	var t transition
	if err = json.Unmarshal(data, &t); err != nil {
		return t, err
	}
	product, err := productOf(t.Product)
	if err != nil {
		return t, err
	}
	t.Product = product
	if entries[t.Platform] == "" || !versionName.MatchString(t.Version) {
		return t, errors.New("invalid switch target")
	}
	if _, ok := channelDirs[t.Channel]; !ok {
		return t, errors.New("invalid channel")
	}
	return t, nil
}

// switchTarget 描述 intent 对应的 current 入口与目标版本在 Store/本地目录中的位置。
type switchTarget struct {
	t          transition
	channelDir string
	entry      string
}

func (s *Service) switchTarget(t transition) switchTarget {
	return switchTarget{t: t, channelDir: channelDirs[t.Channel], entry: entries[t.Platform]}
}

// storeKeys 返回 current 入口与目标版本封存标记的 Store key（含前缀，与 applyThroughStore 一致）。
func (k switchTarget) storeKeys(prefix string) (current, marker string) {
	current = joinStoreKey(prefix, productPrefix(k.t.Product), k.channelDir, k.t.Platform, k.entry)
	marker = joinStoreKey(prefix, productPrefix(k.t.Product), k.t.Version, k.t.Platform, sealMarkerName)
	return current, marker
}

// localPaths 返回本地目录模式下的 current 入口文件与其所在目录。
func (k switchTarget) localPaths(web string) (current, currentDir string) {
	currentDir = filepath.Join(web, productPrefix(k.t.Product), k.channelDir, k.t.Platform)
	return filepath.Join(currentDir, k.entry), currentDir
}

func (k switchTarget) describe() string {
	return fmt.Sprintf("%s %s/%s/%s/%s", k.t.Channel, k.t.Product, k.channelDir, k.t.Platform, k.entry)
}

// readCurrentDigest 读取 current 入口对象/文件的摘要；不存在返回空串，其他读失败返回错误。
func (s *Service) readCurrentDigest(ctx context.Context, k switchTarget) (string, error) {
	if s.objects != nil {
		currentKey, _ := k.storeKeys(s.storePrefix())
		data, err := s.objects.GetBytes(ctx, currentKey)
		if errors.Is(err, errObjectNotFound) {
			return "", nil
		}
		if err != nil {
			return "", err
		}
		return hashBytes(data), nil
	}
	currentPath, _ := k.localPaths(s.Web)
	data, err := os.ReadFile(currentPath)
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return hashBytes(data), nil
}

// writeCurrent 以单对象 PUT / 原子文件替换写 current 入口。
func (s *Service) writeCurrent(ctx context.Context, k switchTarget, data []byte) error {
	if s.objects != nil {
		currentKey, _ := k.storeKeys(s.storePrefix())
		return s.objects.PutBytes(ctx, currentKey, data, contentTypeFor(k.entry))
	}
	currentPath, _ := k.localPaths(s.Web)
	return atomicFile(currentPath, data, 0644)
}

// verifySwitchMarker 在 Store 模式核对目标版本的封存标记身份；本地目录模式没有 marker，直接通过。
// marker 缺失、不匹配或读失败都视为不确定：调用方不得写 current，也不得清 intent。
func (s *Service) verifySwitchMarker(ctx context.Context, k switchTarget) error {
	if s.objects == nil {
		return nil
	}
	store, ok := s.objects.(sealStore)
	if !ok {
		return errors.New("store cannot verify seal marker")
	}
	_, markerKey := k.storeKeys(s.storePrefix())
	got, err := loadSealMarker(ctx, store, markerKey)
	if errors.Is(err, errObjectNotFound) {
		return fmt.Errorf("target version %s/%s has no sealed marker", k.t.Version, k.t.Platform)
	}
	if err != nil {
		return fmt.Errorf("read sealed marker: %w", err)
	}
	// 旧 intent 没有 ManifestID，只核对产品/版本/平台/通道。
	if got.Product != k.t.Product || got.Version != k.t.Version || got.Platform != k.t.Platform || got.Channel != k.t.Channel || (k.t.ManifestID != "" && got.ManifestID != k.t.ManifestID) {
		return fmt.Errorf("sealed marker identity mismatch: marker is %s/%s/%s/%s manifest %s", got.Product, got.Version, got.Platform, got.Channel, got.ManifestID)
	}
	return nil
}

// ResumeSwitch 对 pending-switch.json 做离线对账（全程 ≤2 分钟）：
// 已提交且匹配 → 核对 marker 后幂等补审计、清 intent；未提交 → 核对 marker 后以 replay 语义安全重试；
// 状态不明或内容冲突 → 不改任何对象、保留 intent，并返回人工对账所需信息。
func (s *Service) ResumeSwitch(ctx context.Context) error {
	s.writer.Lock()
	defer s.writer.Unlock()
	ctx, cancel := context.WithTimeout(ctx, controlTimeout)
	defer cancel()
	t, err := s.readSwitchIntent()
	if err != nil {
		return err
	}
	if t.hasSwitchEvidence() {
		// 与 Recover 共用严格重放入口，避免已提交路径跳过签名和对象核验。
		if err = s.apply(ctx, t, true); err != nil {
			return fmt.Errorf("switch reconcile %s: %w", s.switchTarget(t).describe(), err)
		}
		return nil
	}
	k := s.switchTarget(t)
	actual, err := s.readCurrentDigest(ctx, k)
	if err != nil {
		return fmt.Errorf("switch reconcile %s: read current: %w", k.describe(), err)
	}
	switch actual {
	case t.Digest:
		if err = s.verifySwitchMarker(ctx, k); err != nil {
			return fmt.Errorf("switch reconcile %s: switch committed but %w", k.describe(), err)
		}
		return completeSwitch(s.Root, t)
	case t.Expected:
		if err = s.verifySwitchMarker(ctx, k); err != nil {
			return fmt.Errorf("switch reconcile %s: switch not committed but %w", k.describe(), err)
		}
		return s.apply(ctx, t, true)
	}
	return fmt.Errorf("switch reconcile %s: current digest %q matches neither target %q nor previous %q; manual reconciliation required", k.describe(), actual, t.Digest, t.Expected)
}

// switchAbortRecord 是 switch abort 的审计记录：嵌入原 transition 并标记是否已恢复 previous current。
type switchAbortRecord struct {
	Action     string     `json:"action"`
	Transition transition `json:"transition"`
	Restored   bool       `json:"restored"`
}

// abortSwitch 放弃未完成的切换（全程 ≤2 分钟）：
// 未提交（current 仍为 previous）→ 只写审计、清 intent；
// 已提交 → 读取 Root/switch-previous/<Expected> 校验摘要后写回 current 并回读核对，再写审计、清 intent。
// 任何不确定（Expected 为空、previous 记录缺失/不符、sidecar 缺失、读写失败、状态冲突）都不改对象、保留 intent。
func (s *Service) abortSwitch(ctx context.Context) error {
	s.writer.Lock()
	defer s.writer.Unlock()
	ctx, cancel := context.WithTimeout(ctx, controlTimeout)
	defer cancel()
	t, err := s.readSwitchIntent()
	if err != nil {
		return err
	}
	if t.hasSwitchEvidence() && (s.objects == nil || s.Store == nil) {
		return errors.New("store required for verified switch")
	}
	k := s.switchTarget(t)
	actual, err := s.readCurrentDigest(ctx, k)
	if err != nil {
		return fmt.Errorf("switch abort %s: read current: %w", k.describe(), err)
	}
	restored := false
	switch actual {
	case t.Expected:
	case t.Digest:
		if t.Expected == "" {
			// 无法区分"原本没有 current"与"intent 缺字段"；删除 current 入口必须由人工判断。
			return fmt.Errorf("switch abort %s: switch committed but intent records no previous current; manual reconciliation required", k.describe())
		}
		if err = s.restorePreviousCurrent(ctx, k, t.Expected); err != nil {
			return fmt.Errorf("switch abort %s: %w", k.describe(), err)
		}
		restored = true
	default:
		return fmt.Errorf("switch abort %s: current digest %q matches neither target %q nor previous %q; manual reconciliation required", k.describe(), actual, t.Digest, t.Expected)
	}
	if err = writeAudit(s.Root, switchAbortRecord{Action: "abort", Transition: t, Restored: restored}); err != nil {
		return err
	}
	return clearIntent(s.Root, pendingSwitchName)
}

// restorePreviousCurrent 按摘要读取并校验 previous current，写回入口后回读核对；任一步失败都不清 intent。
func (s *Service) restorePreviousCurrent(ctx context.Context, k switchTarget, expected string) error {
	data, err := os.ReadFile(filepath.Join(s.Root, switchPreviousDir, expected))
	if err != nil {
		return fmt.Errorf("read previous current record: %w", err)
	}
	if hashBytes(data) != expected {
		return errors.New("previous current record digest mismatch")
	}
	if needsSidecarSignature(k.t.Platform) {
		if err = s.checkSidecarPresent(ctx, k, expected); err != nil {
			return err
		}
	}
	if err = s.writeCurrent(ctx, k, data); err != nil {
		return fmt.Errorf("restore current: %w", err)
	}
	got, err := s.readCurrentDigest(ctx, k)
	if err != nil {
		return fmt.Errorf("read back current: %w", err)
	}
	if got != expected {
		return fmt.Errorf("restored current digest %q != previous %q", got, expected)
	}
	return nil
}

// checkSidecarPresent 确认 previous 入口清单对应的签名对象仍在位。
// Android 客户端按 latest.json 内容摘要取签名；apply 只新增签名不删旧的，缺失说明状态不明。
func (s *Service) checkSidecarPresent(ctx context.Context, k switchTarget, expected string) error {
	rel := joinStoreKey("signatures", expected+".sig")
	if s.objects != nil {
		key := joinStoreKey(s.storePrefix(), productPrefix(k.t.Product), k.channelDir, k.t.Platform, rel)
		ok, err := s.objects.Exists(ctx, key)
		if err != nil {
			return fmt.Errorf("check previous sidecar: %w", err)
		}
		if !ok {
			return errors.New("previous sidecar signature missing")
		}
		return nil
	}
	_, currentDir := k.localPaths(s.Web)
	if _, err := os.Stat(filepath.Join(currentDir, filepath.FromSlash(rel))); err != nil {
		return fmt.Errorf("previous sidecar signature missing: %w", err)
	}
	return nil
}
