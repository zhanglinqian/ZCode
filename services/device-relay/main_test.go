package main

import (
	"bytes"
	"path/filepath"
	"testing"
	"time"
)

func TestRevokeNotifiesEveryTargetRoleBeforeStreamClose(t *testing.T) {
	for _, withMain := range []bool{false, true} {
		name := "host-only"
		if withMain {
			name = "main-and-host"
		}
		t.Run(name, func(t *testing.T) {
			s := fixtureServer()
			s.statePath = filepath.Join(t.TempDir(), "state.json")
			sender := fixtureDevice("a", "main")
			host := fixtureDevice("b", "host")
			other := fixtureDevice("c", "host")
			targets := []*device{host}
			if withMain {
				targets = append(targets, fixtureDevice("b", "main"))
			}
			for _, d := range append([]*device{sender, other}, targets...) {
				s.online[onlineKey(d.id, d.role)] = d
			}
			s.state.Pairs[pairKey("a", "b")] = true
			s.state.Pairs[pairKey("a", "c")] = true
			s.streams["fixture"] = fixtureStream(host, sender)
			s.streams["unrelated"] = &stream{ID: "unrelated", A: other, B: sender}
			s.handleRevoke(sender, "b")
			for _, target := range targets {
				if !bytes.Contains(target.conn.rw.(*bytes.Buffer).Bytes(), []byte(`"type":"revoked"`)) {
					t.Errorf("role %s missed revocation", target.role)
				}
			}
			output := host.conn.rw.(*bytes.Buffer).Bytes()
			if bytes.Index(output, []byte(`"type":"revoked"`)) >= bytes.Index(output, []byte(`"type":"stream-close"`)) {
				t.Error("revocation must precede stream close")
			}
			if other.conn.rw.(*bytes.Buffer).Len() != 0 || s.streams["unrelated"] == nil {
				t.Error("unrelated device/stream changed")
			}
			persisted := loadState(s.statePath)
			if persisted.Pairs[pairKey("a", "b")] || !persisted.Pairs[pairKey("a", "c")] {
				t.Error("revocation persistence affected wrong pairing")
			}
		})
	}
}

func fixtureDevice(id, role string) *device {
	return &device{id: id, role: role, conn: &wsConn{rw: &bytes.Buffer{}}}
}

func fixtureServer() *server {
	return &server{state: state{Devices: map[string]storedDevice{}, Pairs: map[string]bool{}}, online: map[string]*device{}, streams: map[string]*stream{}, pairReqs: map[string]*pairRequest{}, pairClaims: map[string]bool{}, usedNonces: map[string]time.Time{}}
}

func TestDisconnectUnrelatedRolePreservesStream(t *testing.T) {
	s := fixtureServer()
	aMain := fixtureDevice("a", "main")
	aHost := fixtureDevice("a", "host")
	bMain := fixtureDevice("b", "main")
	for _, d := range []*device{aMain, aHost, bMain} {
		s.online[onlineKey(d.id, d.role)] = d
	}
	s.streams["fixture"] = fixtureStream(aHost, bMain)
	s.disconnect(aMain)
	if s.streams["fixture"] == nil {
		t.Fatal("unrelated main disconnect closed the host-owned stream")
	}
}

func fixtureStream(a, b *device) *stream { return &stream{ID: "fixture", A: a, B: b} }

func TestPairingSigningPayloadVersionAndRoleBinding(t *testing.T) {
	legacy := requester{DeviceID: "device", DisplayName: "Desktop", Platform: "darwin", AppVersion: "1", PublicKey: "key"}
	payload, ok := pairingSigningPayload(legacy)
	if !ok || payload != "zcode-paired-pair/v1\ndevice\nDesktop\ndarwin\n1\nkey" {
		t.Fatalf("legacy v1 signing bytes changed: %q, ok=%v", payload, ok)
	}
	controller := legacy
	controller.Platform = "android"
	controller.ClientRole = "controller"
	payload, ok = pairingSigningPayload(controller)
	if !ok || payload != "zcode-paired-pair/v2\ndevice\nDesktop\nandroid\n1\nkey\ncontroller" {
		t.Fatalf("controller v2 signing bytes incorrect: %q, ok=%v", payload, ok)
	}
	controller.ClientRole = "host"
	if _, ok := pairingSigningPayload(controller); ok {
		t.Fatal("unknown role accepted")
	}
	controller.ClientRole = ""
	if _, ok := pairingSigningPayload(controller); ok {
		t.Fatal("legacy Android identity accepted without signed role")
	}
}

func TestStaleDisconnectPreservesReplacementStream(t *testing.T) {
	s := fixtureServer()
	old := fixtureDevice("a", "host")
	current := fixtureDevice("a", "host")
	peer := fixtureDevice("b", "main")
	s.online[onlineKey("a", "host")] = current
	s.online[onlineKey("b", "main")] = peer
	s.streams["fixture"] = fixtureStream(current, peer)
	s.disconnect(old)
	if s.streams["fixture"] == nil {
		t.Fatal("stale connection closed the replacement generation stream")
	}
}

func TestOtherRoleCannotWriteOrCloseStream(t *testing.T) {
	s := fixtureServer()
	owner := fixtureDevice("a", "host")
	other := fixtureDevice("a", "main")
	peer := fixtureDevice("b", "main")
	s.online[onlineKey("a", "host")] = owner
	s.online[onlineKey("a", "main")] = other
	s.online[onlineKey("b", "main")] = peer
	s.streams["fixture"] = fixtureStream(owner, peer)
	s.handleStreamFrame(other, "fixture", "Zml4dHVyZQ==")
	if peer.conn.rw.(*bytes.Buffer).Len() != 0 {
		t.Error("unrelated role forwarded a frame on another connection's stream")
	}
	s.handleStreamClose(other, "fixture")
	if s.streams["fixture"] == nil {
		t.Error("unrelated role closed another connection's stream")
	}
}

func TestEndpointDisconnectClosesOwnedStream(t *testing.T) {
	s := fixtureServer()
	owner := fixtureDevice("a", "host")
	peer := fixtureDevice("b", "main")
	s.online[onlineKey("a", "host")] = owner
	s.online[onlineKey("b", "main")] = peer
	s.streams["fixture"] = fixtureStream(owner, peer)
	s.disconnect(owner)
	if s.streams["fixture"] != nil {
		t.Error("endpoint disconnect left an orphan stream")
	}
	if peer.conn.rw.(*bytes.Buffer).Len() == 0 {
		t.Error("peer was not notified about endpoint disconnect")
	}
}

func TestStaleConnectionCannotOpenStream(t *testing.T) {
	s := fixtureServer()
	old := fixtureDevice("a", "host")
	current := fixtureDevice("a", "host")
	peer := fixtureDevice("b", "main")
	s.online[onlineKey("a", "host")] = current
	s.online[onlineKey("b", "main")] = peer
	s.state.Pairs[pairKey("a", "b")] = true
	s.handleStreamOpen(old, "stale", "b")
	if s.streams["stale"] != nil {
		t.Error("superseded connection opened a stream")
	}
}

func TestReplyReturnsToActualOpeningConnection(t *testing.T) {
	s := fixtureServer()
	aMain := fixtureDevice("a", "main")
	aHost := fixtureDevice("a", "host")
	peer := fixtureDevice("b", "main")
	for _, d := range []*device{aMain, aHost, peer} {
		s.online[onlineKey(d.id, d.role)] = d
	}
	s.state.Pairs[pairKey("a", "b")] = true
	s.handleStreamOpen(aMain, "fixture", "b")
	s.handleStreamFrame(peer, "fixture", "Zml4dHVyZQ==")
	if aMain.conn.rw.(*bytes.Buffer).Len() == 0 {
		t.Error("reply did not reach the connection that opened the stream")
	}
	if aHost.conn.rw.(*bytes.Buffer).Len() != 0 {
		t.Error("reply leaked into another role")
	}
}

func TestUnlimitedConcurrentStreamsPerDevice(t *testing.T) {
	s := fixtureServer()
	hub := fixtureDevice("hub", "host")
	s.online[onlineKey(hub.id, hub.role)] = hub

	const totalPeers = 16
	peers := make([]*device, totalPeers)
	for i := 0; i < totalPeers; i++ {
		id := string(rune('a' + i))
		peer := fixtureDevice(id, "main")
		peers[i] = peer
		s.online[onlineKey(peer.id, peer.role)] = peer
		s.state.Pairs[pairKey(hub.id, peer.id)] = true
		streamID := "stream-" + id
		s.handleStreamOpen(hub, streamID, peer.id)
		if s.streams[streamID] == nil {
			t.Fatalf("expected stream %s (#%d) to open without per-device limit", streamID, i+1)
		}
	}
	if bytes.Contains(hub.conn.rw.(*bytes.Buffer).Bytes(), []byte("RATE_LIMITED")) {
		t.Fatal("device hit unexpected RATE_LIMITED while opening concurrent streams")
	}
	if len(s.streams) != totalPeers {
		t.Fatalf("expected %d active streams, got %d", totalPeers, len(s.streams))
	}
	// 验证转发与单流关闭相互隔离
	s.handleStreamFrame(hub, "stream-a", "aGVsbG8=")
	if !bytes.Contains(peers[0].conn.rw.(*bytes.Buffer).Bytes(), []byte("aGVsbG8=")) {
		t.Error("frame did not reach target peer a")
	}
	if bytes.Contains(peers[1].conn.rw.(*bytes.Buffer).Bytes(), []byte("aGVsbG8=")) {
		t.Error("frame leaked to unrelated peer b")
	}
	s.handleStreamClose(hub, "stream-a")
	if s.streams["stream-a"] != nil || len(s.streams) != totalPeers-1 {
		t.Fatalf("closing one stream affected unrelated streams: remaining=%d", len(s.streams))
	}
}
