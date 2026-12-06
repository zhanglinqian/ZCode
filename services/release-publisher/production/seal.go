package publisher

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
)

// 调用方冻结候选后逐文件核验，避免整包进入内存。
func verifyArtifact(path string, size int64, digest string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() != size {
		return errors.New("unexpected artifact size or type")
	}
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return err
	}
	if n != size || hex.EncodeToString(h.Sum(nil)) != digest {
		return errors.New("artifact digest mismatch")
	}
	return nil
}
