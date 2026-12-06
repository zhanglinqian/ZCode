package publisher

import (
	"crypto/ed25519"
	"errors"
)

// 验签覆盖收到的清单原始字节。业务字段应在验签成功后解析。
func verifyManifest(key ed25519.PublicKey, manifest, signature []byte) error {
	if len(key) != ed25519.PublicKeySize || !ed25519.Verify(key, manifest, signature) {
		return errors.New("invalid release manifest signature")
	}
	return nil
}
