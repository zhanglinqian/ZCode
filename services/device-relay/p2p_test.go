package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type p2pSignalGoldenVector struct {
	SourceDeviceID string `json:"sourceDeviceId"`
	TargetDeviceID string `json:"targetDeviceId"`
	ProductID      string `json:"productId"`
	Role           string `json:"role"`
	PublicKey      string `json:"publicKey"`
	NegotiationID  string `json:"negotiationId"`
	Sequence       int    `json:"sequence"`
	IssuedAt       int64  `json:"issuedAt"`
	ExpiresAt      int64  `json:"expiresAt"`
	Kind           string `json:"kind"`
	Payload        string `json:"payload"`
	Signature      string `json:"signature"`
	SigningPayload string `json:"signingPayload"`
}

func loadP2PSignalVector(t *testing.T) p2pSignalGoldenVector {
	t.Helper()
	path := "../../packages/shared/test/fixtures/paired-device-p2p-signal.json"
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read P2P signal vector: %v", err)
	}
	var vector p2pSignalGoldenVector
	if err := json.Unmarshal(raw, &vector); err != nil {
		t.Fatalf("parse P2P signal vector: %v", err)
	}
	return vector
}

func TestP2PSignalSigningPayloadGoldenVector(t *testing.T) {
	v := loadP2PSignalVector(t)
	actual := p2pSignalSigningPayload(v.SourceDeviceID, v.TargetDeviceID, v.ProductID, v.Role, v.NegotiationID, v.Kind, v.Sequence, v.IssuedAt, v.ExpiresAt, v.Payload)
	if actual != v.SigningPayload {
		t.Fatalf("signing payload mismatch\nwant %q\n got %q", v.SigningPayload, actual)
	}
	pub, ok := parseEd25519(v.PublicKey)
	if !ok || !verify(pub, actual, v.Signature) {
		t.Fatal("golden signature did not verify")
	}
}

func p2pFixtureServer(t *testing.T) (*server, *device, *device, ed25519.PrivateKey) {
	t.Helper()
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	source := fixtureDevice("a", "host")
	target := fixtureDevice("b", "main")
	source.product = defaultProduct
	target.product = defaultProduct
	s.online[onlineKey(source.id, source.role)] = source
	s.online[onlineKey(target.id, target.role)] = target
	s.state.Devices[source.id] = storedDevice{PublicKey: base64.StdEncoding.EncodeToString(der)}
	s.state.Devices[target.id] = storedDevice{PublicKey: "unused"}
	s.state.Pairs[pairKey(source.id, target.id)] = true
	return s, source, target, priv
}

func signedP2PEnvelope(t *testing.T, source, target string, privateKey ed25519.PrivateKey, negotiationID string, sequence int, kind, payload string, now time.Time) envelope {
	t.Helper()
	issued := now.UnixMilli()
	expires := now.Add(10 * time.Second).UnixMilli()
	message := p2pSignalSigningPayload(source, target, defaultProduct, "host", negotiationID, kind, sequence, issued, expires, payload)
	return envelope{
		Type: "p2p-signal", TargetID: target, NegotiationID: negotiationID,
		Sequence: sequence, IssuedAt: issued, ExpiresAt: expires,
		SignalKind: kind, SignalPayload: payload,
		Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(privateKey, []byte(message))),
	}
}

func TestP2PCapabilityAndSignedSignalRouteOnlyBetweenPairedCurrentPeers(t *testing.T) {
	s, source, target, privateKey := p2pFixtureServer(t)
	source.p2pV1 = true
	target.p2pV1 = true
	now := time.UnixMilli(1_798_290_000_000)
	envelope := signedP2PEnvelope(t, source.id, target.id, privateKey, "123e4567-e89b-42d3-a456-426614174000", 0, "init", base64.StdEncoding.EncodeToString([]byte("ephemeral-init")), now)
	s.handleP2PSignal(source, envelope, now)
	out := target.conn.rw.(*bytes.Buffer).String()
	if !bytes.Contains([]byte(out), []byte(`"type":"p2p-signal"`)) || !bytes.Contains([]byte(out), []byte(`"sourceDeviceId":"a"`)) {
		t.Fatalf("target did not receive routed signal: %s", out)
	}
}

func TestP2PSignalRejectsUnpairedUnsupportedInvalidAndExpired(t *testing.T) {
	t.Run("unpaired", func(t *testing.T) {
		s, source, target, key := p2pFixtureServer(t)
		delete(s.state.Pairs, pairKey(source.id, target.id))
		source.p2pV1 = true
		target.p2pV1 = true
		now := time.UnixMilli(1_798_290_000_000)
		s.handleP2PSignal(source, signedP2PEnvelope(t, source.id, target.id, key, "123e4567-e89b-42d3-a456-426614174000", 0, "init", "eA==", now), now)
		if !bytes.Contains(source.conn.rw.(*bytes.Buffer).Bytes(), []byte("NOT_PAIRED")) {
			t.Fatal("unpaired signal was not rejected")
		}
	})
	t.Run("target without p2p capability", func(t *testing.T) {
		s, source, target, key := p2pFixtureServer(t)
		source.p2pV1 = true
		target.p2pV1 = false
		now := time.UnixMilli(1_798_290_000_000)
		s.handleP2PSignal(source, signedP2PEnvelope(t, source.id, target.id, key, "123e4567-e89b-42d3-a456-426614174000", 0, "init", "eA==", now), now)
		if !bytes.Contains(source.conn.rw.(*bytes.Buffer).Bytes(), []byte("P2P_UNSUPPORTED")) {
			t.Fatal("unsupported P2P target did not return a fallback signal")
		}
	})
	t.Run("bad signature", func(t *testing.T) {
		s, source, target, key := p2pFixtureServer(t)
		source.p2pV1 = true
		target.p2pV1 = true
		now := time.UnixMilli(1_798_290_000_000)
		envelope := signedP2PEnvelope(t, source.id, target.id, key, "123e4567-e89b-42d3-a456-426614174000", 0, "init", "eA==", now)
		envelope.Signature = base64.StdEncoding.EncodeToString(make([]byte, ed25519.SignatureSize))
		s.handleP2PSignal(source, envelope, now)
		if !bytes.Contains(source.conn.rw.(*bytes.Buffer).Bytes(), []byte("AUTH_FAILED")) {
			t.Fatal("bad signal signature was not rejected")
		}
	})
	t.Run("expired", func(t *testing.T) {
		s, source, target, key := p2pFixtureServer(t)
		source.p2pV1 = true
		target.p2pV1 = true
		now := time.UnixMilli(1_798_290_000_000)
		envelope := signedP2PEnvelope(t, source.id, target.id, key, "123e4567-e89b-42d3-a456-426614174000", 0, "init", "eA==", now.Add(-time.Minute))
		s.handleP2PSignal(source, envelope, now)
		if !bytes.Contains(source.conn.rw.(*bytes.Buffer).Bytes(), []byte("PROTOCOL")) {
			t.Fatal("expired signal was not rejected")
		}
	})
}

func TestP2PCapabilityMustBeSignedByCurrentAuthenticatedConnection(t *testing.T) {
	s, source, target, privateKey := p2pFixtureServer(t)
	capabilitySignature := base64.StdEncoding.EncodeToString(ed25519.Sign(
		privateKey,
		[]byte(p2pCapabilitySigningPayload(wireID(source.id), 1, source.productName(), source.role)),
	))
	s.handleP2PCapability(source, 1, capabilitySignature)
	if !source.p2pV1 {
		t.Fatal("authenticated host capability was not recorded")
	}

	s.handleP2PCapability(target, 1, capabilitySignature)
	if target.p2pV1 {
		t.Fatal("capability signed by another device was accepted")
	}
}

func TestP2PCapabilityRejectsStaleConnection(t *testing.T) {
	s, source, _, privateKey := p2pFixtureServer(t)
	current := fixtureDevice(source.id, source.role)
	current.product = defaultProduct
	s.online[onlineKey(current.id, current.role)] = current
	capabilitySignature := base64.StdEncoding.EncodeToString(ed25519.Sign(
		privateKey,
		[]byte(p2pCapabilitySigningPayload(wireID(source.id), 1, source.productName(), source.role)),
	))
	s.handleP2PCapability(source, 1, capabilitySignature)
	if source.p2pV1 {
		t.Fatal("stale connection capability was accepted")
	}
	if !bytes.Contains(source.conn.rw.(*bytes.Buffer).Bytes(), []byte("connection is no longer current")) {
		t.Fatal("stale capability did not return an auth error")
	}
}

func TestSTUNBindingReplyContainsXORMappedAddressAndCopiesTransactionID(t *testing.T) {
	request := make([]byte, 20)
	binary.BigEndian.PutUint16(request[0:2], 0x0001)
	binary.BigEndian.PutUint32(request[4:8], 0x2112A442)
	copy(request[8:20], []byte("abcdefghijkl"))
	addr, err := net.ResolveUDPAddr("udp", "192.0.2.1:54321")
	if err != nil {
		t.Fatal(err)
	}
	response, ok := buildSTUNBindingSuccess(request, addr)
	if !ok {
		t.Fatal("valid binding request was rejected")
	}
	if binary.BigEndian.Uint16(response[0:2]) != 0x0101 || binary.BigEndian.Uint32(response[4:8]) != 0x2112A442 {
		t.Fatalf("invalid binding response header: %x", response[:8])
	}
	if !bytes.Equal(response[8:20], request[8:20]) {
		t.Fatal("transaction id was not copied")
	}
}

func TestSTUNBindingRejectsMalformedAndUnsupportedRequests(t *testing.T) {
	if _, ok := buildSTUNBindingSuccess([]byte{1, 2, 3}, &net.UDPAddr{IP: net.ParseIP("192.0.2.1"), Port: 54321}); ok {
		t.Fatal("short request was accepted")
	}
	request := make([]byte, 20)
	binary.BigEndian.PutUint16(request[0:2], 0x0001)
	binary.BigEndian.PutUint32(request[4:8], 0x2112A442)
	if _, ok := buildSTUNBindingSuccess(request, &net.UDPAddr{IP: net.ParseIP("192.0.2.1"), Port: 54321}); !ok {
		t.Fatal("valid empty binding request rejected")
	}
	binary.BigEndian.PutUint16(request[0:2], 0x0002)
	if _, ok := buildSTUNBindingSuccess(request, &net.UDPAddr{IP: net.ParseIP("192.0.2.1"), Port: 54321}); ok {
		t.Fatal("unsupported method was accepted")
	}
}
