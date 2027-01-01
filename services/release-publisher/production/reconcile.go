package publisher

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
)

// Reconcile 是离线对账入口，只在原 owner 已停止 listener 时由本机管理命令调用，进程不创建 socket。
// kind 为 switch 或 seal，action 为 resume（缺省）或 abort；目标 intent 不存在时幂等成功。
// 具体判定与拒绝条件见 README「离线对账」。
func (s *Service) Reconcile(ctx context.Context, kind, action string) error {
	var name string
	switch kind {
	case "switch":
		name = pendingSwitchName
	case "seal":
		name = pendingSealName
	default:
		return fmt.Errorf("unsupported reconcile kind %q", kind)
	}
	if _, err := os.Lstat(filepath.Join(s.Root, name)); os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return err
	}
	switch kind + "/" + action {
	case "switch/resume":
		return s.ResumeSwitch(ctx)
	case "switch/abort":
		return s.abortSwitch(ctx)
	case "seal/resume":
		return s.ResumeSeal(ctx)
	case "seal/abort":
		return s.abortSeal(ctx)
	}
	return fmt.Errorf("unsupported reconcile action %q", action)
}

// completeSwitch 为已提交的切换幂等补齐审计并清除 intent；记录与在线 apply 写的 transition 相同。
func completeSwitch(root string, t transition) error {
	if err := writeAudit(root, t); err != nil {
		return err
	}
	return clearIntent(root, pendingSwitchName)
}

// writeAudit 把记录按内容摘要写入 Root/audit；内容寻址使同一操作重跑时幂等。
func writeAudit(root string, record any) error {
	b, err := json.Marshal(record)
	if err != nil {
		return err
	}
	return atomicFile(filepath.Join(root, "audit", hashBytes(b)+".json"), b, 0600)
}

// clearIntent 删除 intent 并同步 Root，返回前确保目录项已持久化。
func clearIntent(root, name string) error {
	if err := os.Remove(filepath.Join(root, name)); err != nil {
		return err
	}
	return syncDir(root)
}
