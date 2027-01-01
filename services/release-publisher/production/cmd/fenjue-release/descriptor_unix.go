//go:build unix

package main

import (
	"os"
	"syscall"
)

func openUploadDescriptor(path string) (*os.File, error) {
	// Host 通过原子替换续租。在打开的文件上检查权限，避免误判正常替换。
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0077 == 0 {
		if stat, ok := info.Sys().(*syscall.Stat_t); ok && int(stat.Uid) == os.Geteuid() {
			return f, nil
		}
	}
	f.Close()
	return nil, errInvalidUploadLease
}

func isPlatformDisconnect(error) bool { return false }
