package main

import (
	"errors"
	"os"
	"syscall"
)

func openUploadDescriptor(path string) (*os.File, error) {
	// Windows 由受管 Host 提供当前用户 ACL 文件。Go 文件模式无法验证该 ACL。
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	// SHARE_DELETE 允许 Host 在读取期间原子续租；拒绝重解析点和非磁盘文件。
	handle, err := syscall.CreateFile(name, syscall.GENERIC_READ, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_DELETE,
		nil, syscall.OPEN_EXISTING, syscall.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	var info syscall.ByHandleFileInformation
	kind, kindErr := syscall.GetFileType(handle)
	if kindErr != nil || kind != syscall.FILE_TYPE_DISK || syscall.GetFileInformationByHandle(handle, &info) != nil ||
		info.FileAttributes&(syscall.FILE_ATTRIBUTE_DIRECTORY|syscall.FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
		syscall.CloseHandle(handle)
		return nil, errInvalidUploadLease
	}
	return os.NewFile(uintptr(handle), path), nil
}

func isPlatformDisconnect(err error) bool {
	const wsaConnectionRefused = syscall.Errno(10061)
	return errors.Is(err, syscall.WSAECONNRESET) || errors.Is(err, wsaConnectionRefused)
}
