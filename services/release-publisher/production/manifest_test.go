package publisher

import (
	"crypto/ed25519"
	"crypto/rand"
	"testing"
)

func TestManifestSignature(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	data := []byte(`{"version":"4.0.22"}`)
	sig := ed25519.Sign(priv, data)
	if err := verifyManifest(pub, data, sig); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range [][]byte{nil, append(data, ' ')} {
		if verifyManifest(pub, invalid, sig) == nil {
			t.Fatal("accepted modified manifest")
		}
	}
	if verifyManifest(nil, data, sig) == nil {
		t.Fatal("accepted missing public key")
	}
}
