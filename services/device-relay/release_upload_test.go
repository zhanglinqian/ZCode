package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// release-upload 信令合同的 Go 回归：v1 普通 P2P 字节保持不变，新 envelope 复用现有
// auth/signature/配对/限流/短期 replay，并把能力绑定到两端连接代次与 capability nonce。

const (
	ruHostID           = "00112233445566778899aabbccddeeff"
	ruMainID           = "ffeeddccbbaa99887766554433221100"
	ruRequestID        = "87f0c157-7274-4610-a0cd-8202cacd7506"
	ruAltRequestID     = "97f0c157-7274-4610-a0cd-8202cacd7506"
	ruNegotiationID    = "123e4567-e89b-42d3-a456-426614174000"
	ruAltNegotiationID = "223e4567-e89b-42d3-a456-426614174000"
	ruInitPayload      = "b3BhcXVlLXAycC1pbml0"
	ruAcceptPayload    = "b3BhcXVlLXAycC1hY2NlcHQ="
	ruDataPayload      = "b3BhcXVlLXAycC1kYXRh"
)

type ruVectorMessage struct {
	SourceDeviceID       string `json:"sourceDeviceId"`
	TargetDeviceID       string `json:"targetDeviceId"`
	Role                 string `json:"role"`
	RelayProductID       string `json:"relayProductId"`
	ApplicationProductID string `json:"applicationProductId"`
	Purpose              string `json:"purpose"`
	Nonce                string `json:"nonce"`
	IssuedAt             int64  `json:"issuedAt"`
	ExpiresAt            int64  `json:"expiresAt"`
	Type                 string `json:"type"`
	Version              int    `json:"version"`
	TranscriptVersion    int    `json:"transcriptVersion"`
	RequestID            string `json:"requestId"`
	NegotiationID        string `json:"negotiationId"`
	Kind                 string `json:"kind"`
	Reason               string `json:"reason,omitempty"`
	Sequence             int    `json:"sequence"`
	Payload              string `json:"payload"`
	Signature            string `json:"signature"`
}

type ruVector struct {
	PublicKey  string `json:"publicKey"`
	Capability struct {
		Message        ruVectorMessage `json:"message"`
		SigningPayload string          `json:"signingPayload"`
	} `json:"capability"`
	Signal struct {
		Message        ruVectorMessage `json:"message"`
		SigningPayload string          `json:"signingPayload"`
	} `json:"signal"`
}

func loadReleaseUploadVector(t *testing.T) ruVector {
	t.Helper()
	raw, err := os.ReadFile("../../packages/shared/test/fixtures/paired-device-release-upload.json")
	if err != nil {
		t.Fatalf("read release-upload vector: %v", err)
	}
	var v ruVector
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("parse release-upload vector: %v", err)
	}
	return v
}

func TestReleaseUploadSigningPayloadGoldenVector(t *testing.T) {
	v := loadReleaseUploadVector(t)
	capMsg := v.Capability.Message
	capPayload := releaseUploadCapabilitySigningPayload(
		capMsg.RequestID, capMsg.SourceDeviceID, capMsg.TargetDeviceID, capMsg.Role,
		capMsg.RelayProductID, capMsg.ApplicationProductID, capMsg.Purpose, capMsg.Nonce,
		capMsg.IssuedAt, capMsg.ExpiresAt, capMsg.Kind, capMsg.Reason,
	)
	if capPayload != v.Capability.SigningPayload {
		t.Fatalf("capability signing payload mismatch\nwant %q\n got %q", v.Capability.SigningPayload, capPayload)
	}
	sigMsg := v.Signal.Message
	sigPayload := releaseUploadSignalSigningPayload(
		sigMsg.SourceDeviceID, sigMsg.TargetDeviceID, sigMsg.Role, sigMsg.RelayProductID,
		sigMsg.ApplicationProductID, sigMsg.Purpose, sigMsg.NegotiationID, sigMsg.Nonce,
		sigMsg.Kind, sigMsg.Sequence, sigMsg.IssuedAt, sigMsg.ExpiresAt, sigMsg.Payload,
	)
	if sigPayload != v.Signal.SigningPayload {
		t.Fatalf("signal signing payload mismatch\nwant %q\n got %q", v.Signal.SigningPayload, sigPayload)
	}
	pub, ok := parseEd25519(v.PublicKey)
	if !ok {
		t.Fatal("golden public key is not a valid Ed25519 SPKI")
	}
	if !verify(pub, capPayload, capMsg.Signature) {
		t.Fatal("golden capability signature did not verify")
	}
	if !verify(pub, sigPayload, sigMsg.Signature) {
		t.Fatal("golden signal signature did not verify")
	}
}

func TestReleaseUploadGoldenMessagesRouteThroughRelay(t *testing.T) {
	v := loadReleaseUploadVector(t)
	capMsg := v.Capability.Message
	sigMsg := v.Signal.Message

	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	s.usedP2PSignals = map[string]time.Time{}
	s.releaseUploadCaps = map[string]*releaseUploadCapability{}
	host := fixtureDevice(capMsg.SourceDeviceID, "host")
	main := fixtureDevice(capMsg.TargetDeviceID, "main")
	host.product, main.product = defaultProduct, defaultProduct
	for _, d := range []*device{host, main} {
		s.online[onlineKey(d.id, d.role)] = d
		s.state.Devices[d.id] = storedDevice{PublicKey: v.PublicKey}
	}
	s.state.Pairs[pairKey(host.id, main.id)] = true
	now := time.UnixMilli(capMsg.IssuedAt)

	rawCap, err := json.Marshal(capMsg)
	if err != nil {
		t.Fatal(err)
	}
	var capEnvelope envelope
	if err := json.Unmarshal(rawCap, &capEnvelope); err != nil {
		t.Fatal(err)
	}
	s.handleReleaseUploadCapability(host, capEnvelope, now)
	routeToTarget := fbMessages(t, buffer(main))
	if len(routeToTarget) != 1 || routeToTarget[0]["type"] != "release-upload-capability" {
		t.Fatalf("golden capability was not routed: %v", routeToTarget)
	}
	if routeToTarget[0]["requestId"] != capMsg.RequestID || routeToTarget[0]["nonce"] != capMsg.Nonce {
		t.Fatalf("routed capability changed fields: %v", routeToTarget[0])
	}
	if err := ruLastError(t, host); err != nil {
		t.Fatalf("golden capability returned an error: %v", err)
	}

	buffer(main).Reset()
	s.releaseUploadCaps[pairKey(host.id, main.id)] = &releaseUploadCapability{
		requestID: capMsg.RequestID, nonce: sigMsg.Nonce,
		relayProductID: sigMsg.RelayProductID, applicationProductID: sigMsg.ApplicationProductID,
		expiresAt: time.UnixMilli(sigMsg.ExpiresAt), source: host, target: main, accepted: true,
	}
	rawSig, err := json.Marshal(sigMsg)
	if err != nil {
		t.Fatal(err)
	}
	var sigEnvelope envelope
	if err := json.Unmarshal(rawSig, &sigEnvelope); err != nil {
		t.Fatal(err)
	}
	s.handleReleaseUploadSignal(host, sigEnvelope, now)
	routedSignal := fbMessages(t, buffer(main))
	if len(routedSignal) != 1 || routedSignal[0]["type"] != "release-upload-signal" {
		t.Fatalf("golden signal was not routed: %v", routedSignal)
	}
	if routedSignal[0]["negotiationId"] != sigMsg.NegotiationID || routedSignal[0]["nonce"] != sigMsg.Nonce || routedSignal[0]["signature"] != sigMsg.Signature {
		t.Fatalf("routed signal changed fields: %v", routedSignal[0])
	}
	if err := ruLastError(t, host); err != nil {
		t.Fatalf("golden signal returned an error: %v", err)
	}
}

type ruFixture struct {
	t       *testing.T
	s       *server
	host    *device
	main    *device
	hostKey ed25519.PrivateKey
	mainKey ed25519.PrivateKey
	now     time.Time
}

func ruKeypair(t *testing.T) (ed25519.PrivateKey, string) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	return priv, base64.StdEncoding.EncodeToString(der)
}

func ruNonce(fill byte) string {
	return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{fill}, 32))
}

func newRUFix(t *testing.T) *ruFixture {
	t.Helper()
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	s.usedP2PSignals = map[string]time.Time{}
	s.releaseUploadCaps = map[string]*releaseUploadCapability{}
	hostKey, hostPub := ruKeypair(t)
	mainKey, mainPub := ruKeypair(t)
	host := fixtureDevice(ruHostID, "host")
	main := fixtureDevice(ruMainID, "main")
	host.product, main.product = defaultProduct, defaultProduct
	s.online[onlineKey(host.id, host.role)] = host
	s.online[onlineKey(main.id, main.role)] = main
	s.state.Devices[host.id] = storedDevice{PublicKey: hostPub, DisplayName: "builder"}
	s.state.Devices[main.id] = storedDevice{PublicKey: mainPub, DisplayName: "target"}
	s.state.Pairs[pairKey(host.id, main.id)] = true
	return &ruFixture{t: t, s: s, host: host, main: main, hostKey: hostKey, mainKey: mainKey, now: time.UnixMilli(1_798_290_000_000)}
}

func ruCapabilityMsg(sourceID, targetID, role, relayProduct, appProduct, requestID, nonce, kind, reason string, issued, expires int64, key ed25519.PrivateKey) envelope {
	payload := releaseUploadCapabilitySigningPayload(requestID, sourceID, targetID, role,
		relayProduct, appProduct, releaseUploadPurpose, nonce, issued, expires, kind, reason)
	return envelope{
		Type: "release-upload-capability", Version: releaseUploadCapabilityVersion, Purpose: releaseUploadPurpose,
		RequestID: requestID, SourceID: sourceID, TargetID: targetID, Role: role,
		RelayProductID: relayProduct, ApplicationProductID: appProduct, Nonce: nonce,
		IssuedAt: issued, ExpiresAt: expires, SignalKind: kind, Reason: reason,
		Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(payload))),
	}
}

func (f *ruFixture) hostRequest(requestID, nonce string) envelope {
	return ruCapabilityMsg(ruHostID, ruMainID, "host", defaultProduct, "fenjue", requestID, nonce,
		"request", "", f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.hostKey)
}

func (f *ruFixture) mainResponse(kind, requestID, nonce, reason string) envelope {
	return ruCapabilityMsg(ruMainID, ruHostID, "main", defaultProduct, "fenjue", requestID, nonce,
		kind, reason, f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.mainKey)
}

func ruSignalMsg(sourceID, targetID, role, relayProduct, appProduct, negotiationID, nonce, kind string, sequence int, issued, expires int64, payload string, key ed25519.PrivateKey) envelope {
	signed := releaseUploadSignalSigningPayload(sourceID, targetID, role, relayProduct, appProduct,
		releaseUploadPurpose, negotiationID, nonce, kind, sequence, issued, expires, payload)
	return envelope{
		Type: "release-upload-signal", TranscriptVersion: releaseUploadSignalTranscriptVersion, Purpose: releaseUploadPurpose,
		SourceID: sourceID, TargetID: targetID, Role: role, RelayProductID: relayProduct,
		ApplicationProductID: appProduct, NegotiationID: negotiationID, Nonce: nonce,
		SignalKind: kind, Sequence: sequence, IssuedAt: issued, ExpiresAt: expires,
		SignalPayload: payload, Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(signed))),
	}
}

func (f *ruFixture) hostSignal(negotiationID, nonce, kind string, sequence int, payload string) envelope {
	return ruSignalMsg(ruHostID, ruMainID, "host", defaultProduct, "fenjue", negotiationID, nonce,
		kind, sequence, f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), payload, f.hostKey)
}

func (f *ruFixture) mainSignal(negotiationID, nonce, kind string, sequence int, payload string) envelope {
	return ruSignalMsg(ruMainID, ruHostID, "main", defaultProduct, "fenjue", negotiationID, nonce,
		kind, sequence, f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), payload, f.mainKey)
}

func (f *ruFixture) acceptCapability(requestID, nonce string) {
	f.t.Helper()
	f.s.handleReleaseUploadCapability(f.host, f.hostRequest(requestID, nonce), f.now)
	f.s.handleReleaseUploadCapability(f.main, f.mainResponse("ack", requestID, nonce, ""), f.now)
	if err := ruLastError(f.t, f.host); err != nil {
		f.t.Fatalf("host got error establishing capability: %v", err)
	}
	if err := ruLastError(f.t, f.main); err != nil {
		f.t.Fatalf("main got error establishing capability: %v", err)
	}
	buffer(f.host).Reset()
	buffer(f.main).Reset()
}

func ruLastError(t *testing.T, d *device) map[string]any {
	t.Helper()
	msgs := fbMessages(t, d.conn.rw.(*bytes.Buffer))
	for i := len(msgs) - 1; i >= 0; i-- {
		if msgs[i]["type"] != "error" {
			continue
		}
		if e, ok := msgs[i]["error"].(map[string]any); ok {
			return e
		}
	}
	return nil
}

func ruErrorCode(t *testing.T, d *device) string {
	t.Helper()
	e := ruLastError(t, d)
	if e == nil {
		return ""
	}
	code, _ := e["code"].(string)
	return code
}

func ruInt(v any) int {
	if n, ok := v.(float64); ok {
		return int(n)
	}
	return -1
}

func TestReleaseUploadCapabilityRequestAckAndSignalRoute(t *testing.T) {
	f := newRUFix(t)
	nonce := ruNonce(1)

	f.s.handleReleaseUploadCapability(f.host, f.hostRequest(ruRequestID, nonce), f.now)
	if err := ruLastError(t, f.host); err != nil {
		t.Fatalf("host capability request error: %v", err)
	}
	targetMsgs := fbMessages(t, buffer(f.main))
	if len(targetMsgs) != 1 {
		t.Fatalf("target received %d messages, want 1: %v", len(targetMsgs), targetMsgs)
	}
	request := targetMsgs[0]
	if request["type"] != "release-upload-capability" || request["kind"] != "request" ||
		request["requestId"] != ruRequestID || request["sourceDeviceId"] != ruHostID ||
		request["targetDeviceId"] != ruMainID || request["role"] != "host" ||
		request["relayProductId"] != defaultProduct || request["applicationProductId"] != "fenjue" ||
		request["purpose"] != releaseUploadPurpose || request["nonce"] != nonce {
		t.Fatalf("forwarded request fields changed: %v", request)
	}
	if _, hasReason := request["reason"]; hasReason {
		t.Fatalf("request must not carry reason: %v", request)
	}

	ack := f.mainResponse("ack", ruRequestID, nonce, "")
	f.s.handleReleaseUploadCapability(f.main, ack, f.now)
	if err := ruLastError(t, f.main); err != nil {
		t.Fatalf("target ack error: %v", err)
	}
	hostMsgs := fbMessages(t, buffer(f.host))
	if len(hostMsgs) != 1 {
		t.Fatalf("requester received %d messages, want 1: %v", len(hostMsgs), hostMsgs)
	}
	routedAck := hostMsgs[0]
	if routedAck["type"] != "release-upload-capability" || routedAck["kind"] != "ack" ||
		routedAck["sourceDeviceId"] != ruMainID || routedAck["targetDeviceId"] != ruHostID ||
		routedAck["role"] != "main" || routedAck["requestId"] != ruRequestID || routedAck["nonce"] != nonce {
		t.Fatalf("forwarded ack fields changed: %v", routedAck)
	}
	if _, hasReason := routedAck["reason"]; hasReason {
		t.Fatalf("ack must not carry reason: %v", routedAck)
	}

	buffer(f.main).Reset()
	f.s.handleReleaseUploadSignal(f.host, f.hostSignal(ruNegotiationID, nonce, "init", 0, ruInitPayload), f.now)
	mainSignals := fbMessages(t, buffer(f.main))
	if len(mainSignals) != 1 {
		t.Fatalf("main received %d signals, want 1: %v", len(mainSignals), mainSignals)
	}
	init := mainSignals[0]
	if init["type"] != "release-upload-signal" || init["transcriptVersion"] != float64(2) ||
		init["purpose"] != releaseUploadPurpose || init["sourceDeviceId"] != ruHostID ||
		init["targetDeviceId"] != ruMainID || init["role"] != "host" ||
		init["relayProductId"] != defaultProduct || init["applicationProductId"] != "fenjue" ||
		init["negotiationId"] != ruNegotiationID || init["nonce"] != nonce ||
		init["kind"] != "init" || ruInt(init["sequence"]) != 0 || init["payload"] != ruInitPayload {
		t.Fatalf("forwarded init fields changed: %v", init)
	}

	buffer(f.host).Reset()
	f.s.handleReleaseUploadSignal(f.main, f.mainSignal(ruNegotiationID, nonce, "accept", 0, ruAcceptPayload), f.now)
	hostSignals := fbMessages(t, buffer(f.host))
	if len(hostSignals) != 1 || hostSignals[0]["kind"] != "accept" || hostSignals[0]["sourceDeviceId"] != ruMainID {
		t.Fatalf("accept was not routed to host: %v", hostSignals)
	}

	buffer(f.main).Reset()
	f.s.handleReleaseUploadSignal(f.host, f.hostSignal(ruAltNegotiationID, nonce, "init", 1, ruInitPayload), f.now)
	if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 0 {
		t.Fatalf("second negotiation was routed: %v", msgs)
	}
	if code := ruErrorCode(t, f.host); code != "PROTOCOL" {
		t.Fatalf("second negotiation error = %q, want PROTOCOL", code)
	}
	if e := ruLastError(t, f.host); e["requestId"] != ruAltNegotiationID {
		t.Fatalf("signal error not correlated by negotiationId: %v", e)
	}
}

func TestReleaseUploadCapabilityRejectRoutesReasonAndClearsState(t *testing.T) {
	f := newRUFix(t)
	nonce := ruNonce(2)
	f.s.handleReleaseUploadCapability(f.host, f.hostRequest(ruRequestID, nonce), f.now)

	// 非封闭 reason 必须拒绝，且不破坏仍待响应的能力。
	badReason := f.mainResponse("reject", ruRequestID, nonce, "boom")
	f.s.handleReleaseUploadCapability(f.main, badReason, f.now)
	if code := ruErrorCode(t, f.main); code != "PROTOCOL" {
		t.Fatalf("unknown reject reason error = %q, want PROTOCOL", code)
	}
	if len(f.s.releaseUploadCaps) != 1 {
		t.Fatal("invalid reject cleared the pending capability")
	}

	reject := f.mainResponse("reject", ruRequestID, nonce, "unsupported")
	f.s.handleReleaseUploadCapability(f.main, reject, f.now)
	hostMsgs := fbMessages(t, buffer(f.host))
	if len(hostMsgs) != 1 || hostMsgs[0]["kind"] != "reject" || hostMsgs[0]["reason"] != "unsupported" {
		t.Fatalf("reject was not routed with reason: %v", hostMsgs)
	}
	if len(f.s.releaseUploadCaps) != 0 {
		t.Fatal("reject left capability state behind")
	}

	buffer(f.main).Reset()
	f.s.handleReleaseUploadSignal(f.host, f.hostSignal(ruNegotiationID, nonce, "init", 0, ruInitPayload), f.now)
	if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 0 {
		t.Fatalf("signal after reject was routed: %v", msgs)
	}
	if code := ruErrorCode(t, f.host); code != "PROTOCOL" {
		t.Fatalf("signal after reject error = %q, want PROTOCOL", code)
	}

	// 被拒绝的能力不阻塞同一对端用新 requestId/nonce 重新发起。
	buffer(f.host).Reset()
	buffer(f.main).Reset()
	nonce2 := ruNonce(3)
	f.s.handleReleaseUploadCapability(f.host, f.hostRequest(ruAltRequestID, nonce2), f.now)
	if err := ruLastError(t, f.host); err != nil {
		t.Fatalf("fresh request after reject failed: %v", err)
	}
	if len(f.s.releaseUploadCaps) != 1 {
		t.Fatal("fresh request after reject was not registered")
	}
}

func TestReleaseUploadCapabilityRejectsInvalidMessages(t *testing.T) {
	cases := []struct {
		name      string
		build     func(f *ruFixture) envelope
		wantCode  string
		wantReqID string
	}{
		{
			name: "bad signature",
			build: func(f *ruFixture) envelope {
				msg := f.hostRequest(ruRequestID, ruNonce(11))
				msg.Signature = base64.StdEncoding.EncodeToString(make([]byte, ed25519.SignatureSize))
				return msg
			},
			wantCode: "AUTH_FAILED", wantReqID: ruRequestID,
		},
		{
			name: "source device mismatch",
			build: func(f *ruFixture) envelope {
				return ruCapabilityMsg(ruMainID, ruMainID, "host", defaultProduct, "fenjue", ruRequestID, ruNonce(12), "request", "", f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.hostKey)
			},
			wantCode: "AUTH_FAILED", wantReqID: ruRequestID,
		},
		{
			name: "wrong role",
			build: func(f *ruFixture) envelope {
				return ruCapabilityMsg(ruHostID, ruMainID, "main", defaultProduct, "fenjue", ruRequestID, ruNonce(13), "request", "", f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.hostKey)
			},
			wantCode: "PROTOCOL", wantReqID: ruRequestID,
		},
		{
			name: "relay product mismatch",
			build: func(f *ruFixture) envelope {
				return ruCapabilityMsg(ruHostID, ruMainID, "host", "yiyuan", "fenjue", ruRequestID, ruNonce(14), "request", "", f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.hostKey)
			},
			wantCode: "PROTOCOL", wantReqID: ruRequestID,
		},
		{
			name: "bad application product",
			build: func(f *ruFixture) envelope {
				return ruCapabilityMsg(ruHostID, ruMainID, "host", defaultProduct, "Fenjue", ruRequestID, ruNonce(15), "request", "", f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.hostKey)
			},
			wantCode: "PROTOCOL", wantReqID: ruRequestID,
		},
		{
			name: "bad nonce length",
			build: func(f *ruFixture) envelope {
				short := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 16))
				return ruCapabilityMsg(ruHostID, ruMainID, "host", defaultProduct, "fenjue", ruRequestID, short, "request", "", f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.hostKey)
			},
			wantCode: "PROTOCOL", wantReqID: ruRequestID,
		},
		{
			name: "bad request id",
			build: func(f *ruFixture) envelope {
				return ruCapabilityMsg(ruHostID, ruMainID, "host", defaultProduct, "fenjue", "not-a-uuid", ruNonce(16), "request", "", f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.hostKey)
			},
			wantCode: "PROTOCOL", wantReqID: "not-a-uuid",
		},
		{
			name: "wrong version",
			build: func(f *ruFixture) envelope {
				msg := f.hostRequest(ruRequestID, ruNonce(17))
				msg.Version = 2
				return msg
			},
			wantCode: "PROTOCOL", wantReqID: ruRequestID,
		},
		{
			name: "wrong purpose",
			build: func(f *ruFixture) envelope {
				msg := f.hostRequest(ruRequestID, ruNonce(18))
				msg.Purpose = "p2p"
				return msg
			},
			wantCode: "PROTOCOL", wantReqID: ruRequestID,
		},
		{
			name: "request with reason",
			build: func(f *ruFixture) envelope {
				return ruCapabilityMsg(ruHostID, ruMainID, "host", defaultProduct, "fenjue", ruRequestID, ruNonce(19), "request", "unsupported", f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.hostKey)
			},
			wantCode: "PROTOCOL", wantReqID: ruRequestID,
		},
		{
			name: "expired capability",
			build: func(f *ruFixture) envelope {
				return ruCapabilityMsg(ruHostID, ruMainID, "host", defaultProduct, "fenjue", ruRequestID, ruNonce(20), "request", "", f.now.Add(-40*time.Second).UnixMilli(), f.now.Add(-10*time.Second).UnixMilli(), f.hostKey)
			},
			wantCode: "PROTOCOL", wantReqID: ruRequestID,
		},
		{
			name: "capability ttl above 30s",
			build: func(f *ruFixture) envelope {
				return ruCapabilityMsg(ruHostID, ruMainID, "host", defaultProduct, "fenjue", ruRequestID, ruNonce(21), "request", "", f.now.UnixMilli(), f.now.Add(31*time.Second).UnixMilli(), f.hostKey)
			},
			wantCode: "PROTOCOL", wantReqID: ruRequestID,
		},
		{
			name: "target self",
			build: func(f *ruFixture) envelope {
				return ruCapabilityMsg(ruHostID, ruHostID, "host", defaultProduct, "fenjue", ruRequestID, ruNonce(22), "request", "", f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.hostKey)
			},
			wantCode: "PROTOCOL", wantReqID: ruRequestID,
		},
		{
			name: "host sending reject",
			build: func(f *ruFixture) envelope {
				return ruCapabilityMsg(ruHostID, ruMainID, "host", defaultProduct, "fenjue", ruRequestID, ruNonce(23), "reject", "unsupported", f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.hostKey)
			},
			wantCode: "PROTOCOL", wantReqID: ruRequestID,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newRUFix(t)
			msg := tc.build(f)
			f.s.handleReleaseUploadCapability(f.host, msg, f.now)
			if code := ruErrorCode(t, f.host); code != tc.wantCode {
				t.Fatalf("error code = %q, want %q", code, tc.wantCode)
			}
			if e := ruLastError(t, f.host); e["requestId"] != tc.wantReqID {
				t.Fatalf("error requestId = %v, want %q", e["requestId"], tc.wantReqID)
			}
			if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 0 {
				t.Fatalf("invalid capability reached target: %v", msgs)
			}
		})
	}

	t.Run("unpaired", func(t *testing.T) {
		f := newRUFix(t)
		delete(f.s.state.Pairs, pairKey(f.host.id, f.main.id))
		f.s.handleReleaseUploadCapability(f.host, f.hostRequest(ruRequestID, ruNonce(24)), f.now)
		if code := ruErrorCode(t, f.host); code != "NOT_PAIRED" {
			t.Fatalf("unpaired error = %q, want NOT_PAIRED", code)
		}
		if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 0 {
			t.Fatalf("unpaired capability reached target: %v", msgs)
		}
	})

	t.Run("target offline", func(t *testing.T) {
		f := newRUFix(t)
		delete(f.s.online, onlineKey(f.main.id, f.main.role))
		f.s.handleReleaseUploadCapability(f.host, f.hostRequest(ruRequestID, ruNonce(25)), f.now)
		if code := ruErrorCode(t, f.host); code != "TARGET_OFFLINE" {
			t.Fatalf("offline target error = %q, want TARGET_OFFLINE", code)
		}
	})

	t.Run("rate limited", func(t *testing.T) {
		f := newRUFix(t)
		f.host.p2pSignalWindow = f.now
		f.host.p2pSignalCount = p2pSignalsPerMinute
		f.s.handleReleaseUploadCapability(f.host, f.hostRequest(ruRequestID, ruNonce(26)), f.now)
		if code := ruErrorCode(t, f.host); code != "P2P_RATE_LIMITED" {
			t.Fatalf("rate limited error = %q, want P2P_RATE_LIMITED", code)
		}
		if e := ruLastError(t, f.host); e["requestId"] != ruRequestID {
			t.Fatalf("rate limit error not correlated by requestId: %v", e)
		}
	})
}

func TestReleaseUploadCapabilityResponseMustMatchRequest(t *testing.T) {
	cases := []struct {
		name  string
		build func(f *ruFixture, nonce string) envelope
	}{
		{
			name: "request id mismatch",
			build: func(f *ruFixture, nonce string) envelope {
				return f.mainResponse("ack", ruAltRequestID, nonce, "")
			},
		},
		{
			name: "nonce mismatch",
			build: func(f *ruFixture, nonce string) envelope {
				return f.mainResponse("ack", ruRequestID, ruNonce(31), "")
			},
		},
		{
			name: "expires mismatch",
			build: func(f *ruFixture, nonce string) envelope {
				return ruCapabilityMsg(ruMainID, ruHostID, "main", defaultProduct, "fenjue", ruRequestID, nonce,
					"ack", "", f.now.UnixMilli(), f.now.Add(11*time.Second).UnixMilli(), f.mainKey)
			},
		},
		{
			name: "application product mismatch",
			build: func(f *ruFixture, nonce string) envelope {
				return ruCapabilityMsg(ruMainID, ruHostID, "main", defaultProduct, "other", ruRequestID, nonce,
					"ack", "", f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.mainKey)
			},
		},
		{
			name: "relay product mismatch",
			build: func(f *ruFixture, nonce string) envelope {
				return ruCapabilityMsg(ruMainID, ruHostID, "main", "yiyuan", "fenjue", ruRequestID, nonce,
					"ack", "", f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), f.mainKey)
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newRUFix(t)
			nonce := ruNonce(30)
			f.s.handleReleaseUploadCapability(f.host, f.hostRequest(ruRequestID, nonce), f.now)
			f.s.handleReleaseUploadCapability(f.main, tc.build(f, nonce), f.now)
			if code := ruErrorCode(t, f.main); code != "PROTOCOL" {
				t.Fatalf("mismatched response error = %q, want PROTOCOL", code)
			}
			if msgs := fbMessages(t, buffer(f.host)); len(msgs) != 0 {
				t.Fatalf("mismatched response was routed: %v", msgs)
			}
			if len(f.s.releaseUploadCaps) != 1 {
				t.Fatal("mismatched response destroyed the pending capability")
			}
		})
	}

	t.Run("reconnect invalidates capability generation", func(t *testing.T) {
		f := newRUFix(t)
		nonce := ruNonce(32)
		f.s.handleReleaseUploadCapability(f.host, f.hostRequest(ruRequestID, nonce), f.now)
		oldMain := f.main
		newMain := fixtureDevice(oldMain.id, "main")
		newMain.product = defaultProduct
		f.s.online[onlineKey(newMain.id, newMain.role)] = newMain
		buffer(oldMain).Reset()

		// 旧代连接的迟到 ack 被拒绝。
		f.s.handleReleaseUploadCapability(oldMain, f.mainResponse("ack", ruRequestID, nonce, ""), f.now)
		if code := ruErrorCode(t, oldMain); code != "AUTH_FAILED" {
			t.Fatalf("stale target ack error = %q, want AUTH_FAILED", code)
		}
		// 新代连接也不能继承旧 capability 的 ack。
		newAck := f.mainResponse("ack", ruRequestID, nonce, "")
		f.s.handleReleaseUploadCapability(newMain, newAck, f.now)
		if code := ruErrorCode(t, newMain); code != "PROTOCOL" {
			t.Fatalf("new target connection accepted old capability: %q", code)
		}
		if msgs := fbMessages(t, buffer(f.host)); len(msgs) != 0 {
			t.Fatalf("stale capability ack reached requester: %v", msgs)
		}
		if len(f.s.releaseUploadCaps) != 0 {
			t.Fatal("stale capability was not cleared after reconnect")
		}
		// 同一对端可以重新发起新的能力协商。
		buffer(newMain).Reset()
		nonce2 := ruNonce(33)
		f.s.handleReleaseUploadCapability(f.host, f.hostRequest(ruAltRequestID, nonce2), f.now)
		if msgs := fbMessages(t, buffer(newMain)); len(msgs) != 1 || msgs[0]["kind"] != "request" {
			t.Fatalf("fresh capability after reconnect not routed: %v", msgs)
		}
	})

	t.Run("duplicate ack and reject after ack are rejected", func(t *testing.T) {
		f := newRUFix(t)
		nonce := ruNonce(34)
		f.acceptCapability(ruRequestID, nonce)
		f.s.handleReleaseUploadCapability(f.main, f.mainResponse("ack", ruRequestID, nonce, ""), f.now)
		if code := ruErrorCode(t, f.main); code != "PROTOCOL" {
			t.Fatalf("duplicate ack error = %q, want PROTOCOL", code)
		}
		f.s.handleReleaseUploadCapability(f.main, f.mainResponse("reject", ruRequestID, nonce, "policy-denied"), f.now)
		if code := ruErrorCode(t, f.main); code != "PROTOCOL" {
			t.Fatalf("reject after ack error = %q, want PROTOCOL", code)
		}
		if msgs := fbMessages(t, buffer(f.host)); len(msgs) != 0 {
			t.Fatalf("late response was routed: %v", msgs)
		}
	})
}

func TestReleaseUploadSignalRequiresAcceptedCapabilityAndBindings(t *testing.T) {
	t.Run("no capability", func(t *testing.T) {
		f := newRUFix(t)
		f.s.handleReleaseUploadSignal(f.host, f.hostSignal(ruNegotiationID, ruNonce(40), "init", 0, ruInitPayload), f.now)
		if code := ruErrorCode(t, f.host); code != "PROTOCOL" {
			t.Fatalf("signal without capability error = %q, want PROTOCOL", code)
		}
		if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 0 {
			t.Fatalf("signal without capability was routed: %v", msgs)
		}
	})

	t.Run("capability pending but not accepted", func(t *testing.T) {
		f := newRUFix(t)
		nonce := ruNonce(41)
		f.s.handleReleaseUploadCapability(f.host, f.hostRequest(ruRequestID, nonce), f.now)
		buffer(f.main).Reset()
		f.s.handleReleaseUploadSignal(f.host, f.hostSignal(ruNegotiationID, nonce, "init", 0, ruInitPayload), f.now)
		if code := ruErrorCode(t, f.host); code != "PROTOCOL" {
			t.Fatalf("signal before ack error = %q, want PROTOCOL", code)
		}
		if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 0 {
			t.Fatalf("signal before ack was routed: %v", msgs)
		}
	})

	fields := []struct {
		name     string
		mutate   func(f *ruFixture, msg *envelope)
		wantCode string
	}{
		{
			name: "bad signature",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.Signature = base64.StdEncoding.EncodeToString(make([]byte, ed25519.SignatureSize))
			},
			wantCode: "AUTH_FAILED",
		},
		{
			name: "source device mismatch",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.SourceID = ruMainID
			},
			wantCode: "AUTH_FAILED",
		},
		{
			name: "wrong role",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.Role = "main"
			},
			wantCode: "PROTOCOL",
		},
		{
			name: "wrong transcript version",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.TranscriptVersion = 1
			},
			wantCode: "PROTOCOL",
		},
		{
			name: "wrong purpose",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.Purpose = "p2p"
			},
			wantCode: "PROTOCOL",
		},
		{
			name: "relay product mismatch",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.RelayProductID = "yiyuan"
			},
			wantCode: "PROTOCOL",
		},
		{
			name: "bad application product",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.ApplicationProductID = "bad_product"
			},
			wantCode: "PROTOCOL",
		},
		{
			name: "bad negotiation id",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.NegotiationID = "not-a-uuid"
			},
			wantCode: "PROTOCOL",
		},
		{
			name: "bad kind",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.SignalKind = "offer"
			},
			wantCode: "PROTOCOL",
		},
		{
			name: "invalid direction host accept",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.SignalKind = "accept"
			},
			wantCode: "PROTOCOL",
		},
		{
			name: "empty payload",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.SignalPayload = ""
			},
			wantCode: "PROTOCOL",
		},
		{
			name: "expired signal",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.IssuedAt = f.now.Add(-40 * time.Second).UnixMilli()
				msg.ExpiresAt = f.now.Add(-10 * time.Second).UnixMilli()
			},
			wantCode: "PROTOCOL",
		},
		{
			name: "signal ttl above 30s",
			mutate: func(f *ruFixture, msg *envelope) {
				msg.ExpiresAt = f.now.Add(31 * time.Second).UnixMilli()
			},
			wantCode: "PROTOCOL",
		},
	}
	for _, tc := range fields {
		t.Run(tc.name, func(t *testing.T) {
			f := newRUFix(t)
			nonce := ruNonce(42)
			f.acceptCapability(ruRequestID, nonce)
			msg := f.hostSignal(ruNegotiationID, nonce, "init", 0, ruInitPayload)
			tc.mutate(f, &msg)
			f.s.handleReleaseUploadSignal(f.host, msg, f.now)
			if code := ruErrorCode(t, f.host); code != tc.wantCode {
				t.Fatalf("error code = %q, want %q", code, tc.wantCode)
			}
			if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 0 {
				t.Fatalf("invalid signal reached peer: %v", msgs)
			}
		})
	}

	t.Run("oversized payload", func(t *testing.T) {
		f := newRUFix(t)
		nonce := ruNonce(43)
		f.acceptCapability(ruRequestID, nonce)
		huge := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1}, maxP2PSignalPayload+1))
		f.s.handleReleaseUploadSignal(f.host, f.hostSignal(ruNegotiationID, nonce, "init", 0, huge), f.now)
		if code := ruErrorCode(t, f.host); code != "PROTOCOL" {
			t.Fatalf("oversized payload error = %q, want PROTOCOL", code)
		}
	})

	t.Run("nonce product and target bind to capability", func(t *testing.T) {
		f := newRUFix(t)
		nonce := ruNonce(44)
		f.acceptCapability(ruRequestID, nonce)
		cases := []envelope{
			f.hostSignal(ruNegotiationID, ruNonce(45), "init", 0, ruInitPayload),
			ruSignalMsg(ruHostID, ruMainID, "host", defaultProduct, "other", ruNegotiationID, nonce, "init", 0,
				f.now.UnixMilli(), f.now.Add(10*time.Second).UnixMilli(), ruInitPayload, f.hostKey),
		}
		for i, msg := range cases {
			f.s.handleReleaseUploadSignal(f.host, msg, f.now)
			if code := ruErrorCode(t, f.host); code != "PROTOCOL" {
				t.Fatalf("case %d error = %q, want PROTOCOL", i, code)
			}
		}
		if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 0 {
			t.Fatalf("mismatched signal was routed: %v", msgs)
		}
	})

	t.Run("main cannot start negotiation before host init", func(t *testing.T) {
		f := newRUFix(t)
		nonce := ruNonce(46)
		f.acceptCapability(ruRequestID, nonce)
		f.s.handleReleaseUploadSignal(f.main, f.mainSignal(ruNegotiationID, nonce, "accept", 0, ruAcceptPayload), f.now)
		if code := ruErrorCode(t, f.main); code != "PROTOCOL" {
			t.Fatalf("accept before init error = %q, want PROTOCOL", code)
		}
		if msgs := fbMessages(t, buffer(f.host)); len(msgs) != 0 {
			t.Fatalf("accept before init was routed: %v", msgs)
		}
	})

	t.Run("capability expiry blocks further signals", func(t *testing.T) {
		f := newRUFix(t)
		nonce := ruNonce(47)
		f.acceptCapability(ruRequestID, nonce)
		f.s.handleReleaseUploadSignal(f.host, f.hostSignal(ruNegotiationID, nonce, "init", 0, ruInitPayload), f.now)
		buffer(f.main).Reset()
		later := f.now.Add(11 * time.Second)
		laterSignal := ruSignalMsg(ruHostID, ruMainID, "host", defaultProduct, "fenjue", ruNegotiationID, nonce,
			"data", 1, later.UnixMilli(), later.Add(10*time.Second).UnixMilli(), ruDataPayload, f.hostKey)
		f.s.handleReleaseUploadSignal(f.host, laterSignal, later)
		if code := ruErrorCode(t, f.host); code != "PROTOCOL" {
			t.Fatalf("signal after capability expiry error = %q, want PROTOCOL", code)
		}
		if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 0 {
			t.Fatalf("signal after capability expiry was routed: %v", msgs)
		}
		if len(f.s.releaseUploadCaps) != 0 {
			t.Fatal("expired capability was not pruned on access")
		}
	})

	t.Run("pair revoke and disconnect invalidate capability", func(t *testing.T) {
		f := newRUFix(t)
		nonce := ruNonce(48)
		f.acceptCapability(ruRequestID, nonce)
		f.s.handleRevoke(f.host, ruMainID)
		buffer(f.main).Reset()
		f.s.handleReleaseUploadSignal(f.host, f.hostSignal(ruNegotiationID, nonce, "init", 0, ruInitPayload), f.now)
		if code := ruErrorCode(t, f.host); code != "NOT_PAIRED" {
			t.Fatalf("signal after revoke error = %q, want NOT_PAIRED", code)
		}
		if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 0 {
			t.Fatalf("signal after revoke was routed: %v", msgs)
		}

		f2 := newRUFix(t)
		f2.acceptCapability(ruRequestID, nonce)
		f2.s.disconnect(f2.main)
		if len(f2.s.releaseUploadCaps) != 0 {
			t.Fatal("disconnect left capability state behind")
		}
		f2.s.handleReleaseUploadSignal(f2.host, f2.hostSignal(ruNegotiationID, nonce, "init", 0, ruInitPayload), f2.now)
		if code := ruErrorCode(t, f2.host); code != "TARGET_OFFLINE" {
			t.Fatalf("signal after disconnect error = %q, want TARGET_OFFLINE", code)
		}
	})

	t.Run("prune removes expired capability", func(t *testing.T) {
		f := newRUFix(t)
		f.acceptCapability(ruRequestID, ruNonce(49))
		if len(f.s.releaseUploadCaps) != 1 {
			t.Fatal("capability missing before prune")
		}
		f.s.pruneExpired(f.now.Add(11 * time.Second))
		if len(f.s.releaseUploadCaps) != 0 {
			t.Fatal("pruneExpired left expired capability")
		}
	})
}

func TestReleaseUploadSignalReplayRateLimitAndStaleConnection(t *testing.T) {
	f := newRUFix(t)
	nonce := ruNonce(50)
	f.acceptCapability(ruRequestID, nonce)
	init := f.hostSignal(ruNegotiationID, nonce, "init", 0, ruInitPayload)
	f.s.handleReleaseUploadSignal(f.host, init, f.now)
	if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 1 {
		t.Fatalf("initial signal not routed: %v", msgs)
	}
	buffer(f.main).Reset()

	// 同一 sequence 重放被拒；下一 sequence 正常转发。
	f.s.handleReleaseUploadSignal(f.host, init, f.now)
	if code := ruErrorCode(t, f.host); code != "PROTOCOL" {
		t.Fatalf("replayed signal error = %q, want PROTOCOL", code)
	}
	f.s.handleReleaseUploadSignal(f.host, f.hostSignal(ruNegotiationID, nonce, "data", 1, ruDataPayload), f.now)
	if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 1 || msgs[0]["kind"] != "data" {
		t.Fatalf("next signal sequence not routed: %v", msgs)
	}

	// 旧连接代：被替换的 host 连接不能再发信号。
	oldHost := f.host
	newHost := fixtureDevice(oldHost.id, "host")
	newHost.product = defaultProduct
	f.s.online[onlineKey(newHost.id, newHost.role)] = newHost
	buffer(f.main).Reset()
	f.s.handleReleaseUploadSignal(oldHost, f.hostSignal(ruNegotiationID, nonce, "data", 2, ruDataPayload), f.now)
	if code := ruErrorCode(t, oldHost); code != "AUTH_FAILED" {
		t.Fatalf("stale connection signal error = %q, want AUTH_FAILED", code)
	}
	if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 0 {
		t.Fatalf("stale connection signal was routed: %v", msgs)
	}
	// 新连接也不能继承旧 capability 的协商。
	buffer(f.host).Reset()
	f.s.handleReleaseUploadSignal(newHost, f.hostSignal(ruNegotiationID, nonce, "data", 2, ruDataPayload), f.now)
	if code := ruErrorCode(t, newHost); code != "PROTOCOL" {
		t.Fatalf("new host generation inherited capability: %q", code)
	}

	// 限流复用现有每连接窗口。
	f2 := newRUFix(t)
	nonce2 := ruNonce(51)
	f2.acceptCapability(ruRequestID, nonce2)
	f2.host.p2pSignalWindow = f2.now
	f2.host.p2pSignalCount = p2pSignalsPerMinute
	f2.s.handleReleaseUploadSignal(f2.host, f2.hostSignal(ruNegotiationID, nonce2, "init", 0, ruInitPayload), f2.now)
	if code := ruErrorCode(t, f2.host); code != "P2P_RATE_LIMITED" {
		t.Fatalf("rate limited signal error = %q, want P2P_RATE_LIMITED", code)
	}
	if e := ruLastError(t, f2.host); e["requestId"] != ruNegotiationID {
		t.Fatalf("signal rate limit error not correlated by negotiationId: %v", e)
	}
}

func TestReleaseUploadCoexistsWithV1Signals(t *testing.T) {
	f := newRUFix(t)
	f.host.p2pV1 = true
	f.main.p2pV1 = true
	nonce := ruNonce(60)
	f.acceptCapability(ruRequestID, nonce)
	f.s.handleReleaseUploadSignal(f.host, f.hostSignal(ruNegotiationID, nonce, "init", 0, ruInitPayload), f.now)
	buffer(f.main).Reset()
	buffer(f.host).Reset()

	// 普通 v1 p2p-signal 仍按原有字节与路由工作，与 release-upload 互不覆盖。
	v1 := signedP2PEnvelope(t, ruHostID, ruMainID, f.hostKey, ruAltNegotiationID, 0, "init", "b3BhcXVlLXYxLWluaXQ=", f.now)
	f.s.handleP2PSignal(f.host, v1, f.now)
	v1Msgs := fbMessages(t, buffer(f.main))
	if len(v1Msgs) != 1 || v1Msgs[0]["type"] != "p2p-signal" {
		t.Fatalf("v1 p2p-signal stopped routing: %v", v1Msgs)
	}
	if _, leaked := v1Msgs[0]["transcriptVersion"]; leaked {
		t.Fatalf("v1 signal gained release-upload fields: %v", v1Msgs[0])
	}

	// release capability 仍可继续发同协商的后续信令。
	buffer(f.main).Reset()
	f.s.handleReleaseUploadSignal(f.host, f.hostSignal(ruNegotiationID, nonce, "data", 1, ruDataPayload), f.now)
	if msgs := fbMessages(t, buffer(f.main)); len(msgs) != 1 || msgs[0]["type"] != "release-upload-signal" {
		t.Fatalf("release signal stopped routing after v1 signal: %v", msgs)
	}
}
