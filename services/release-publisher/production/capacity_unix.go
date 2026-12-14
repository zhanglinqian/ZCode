//go:build !windows

package publisher

import "syscall"

// admit 按暂存盘可用空间做准入（生产部署为 Linux）。
func admit(root, id string, files []artifact) error {
	var fs syscall.Statfs_t
	if err := syscall.Statfs(root, &fs); err != nil {
		return err
	}
	return reserve(root, id, files, uint64(fs.Bavail)*uint64(fs.Bsize))
}
