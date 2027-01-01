//go:build !windows

// fenjue-route-helper 只在 Windows 构建端使用；其它平台保持可编译但不是有效来源判定。
package main

import (
	"os"
)

func main() {
	os.Stdout.WriteString("reject\n")
	os.Exit(0)
}
