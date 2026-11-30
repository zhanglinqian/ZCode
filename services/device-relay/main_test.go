package main

import (
	"bytes"
	"testing"
)

func fixtureDevice(id, role string) *device {
	return &device{id: id, role: role, conn: &wsConn{rw: &bytes.Buffer{}}}
}

func fixtureServer() *server {
	return &server{state: state{Devices: map[string]storedDevice{}, Pairs: map[string]bool{}}, online: map[string]*device{}, streams: map[string]*stream{}, pairReqs: map[string]*pairRequest{}, pairClaims: map[string]bool{}}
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
