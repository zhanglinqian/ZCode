//go:build windows

package publisher

import "math"

// admit 的 Windows 构建只用于开发机编译与跑单元测试；发布服务生产部署在 Linux。
// Windows 没有 syscall.Statfs，按「空间充足」准入，reserve 的预算逻辑保持不变。
func admit(root, id string, files []artifact) error {
	return reserve(root, id, files, math.MaxUint64)
}
