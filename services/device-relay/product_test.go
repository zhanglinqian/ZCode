package main

// 中继多产品通用化的验收：缺省产品（焚诀）逐字节不变，其它产品按命名空间隔离。
//
// 断言分三层：键的形状（scopeID/wireID）、鉴权（handleAuth 的登记与载荷绑定）、
// 寻址（pair-sync / stream-open / revoke / 邀请码都不能跨产品）。

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const otherProduct = "yiyuan"

// boundID 按非缺省产品的规则从 SPKI 派生设备 ID（首登记时中继要求两者一致）。
func boundID(spki string) string { return deviceIDFromSPKI(spki) }

// 带产品的鉴权消息：签名按 authSigningPayload（非缺省产品为 v2 载荷）。
func productAuth(product, deviceID string, key ed25519.PrivateKey, spki, role string) authMsg {
	nonce := fbFreshNonce()
	timestamp := time.Now().UnixMilli()
	payload := authSigningPayload(product, deviceID, nonce, timestamp)
	return authMsg{
		Type:      "auth",
		DeviceID:  deviceID,
		Role:      role,
		Nonce:     nonce,
		Product:   product,
		Timestamp: timestamp,
		Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(payload))),
		Device: &struct {
			DisplayName string `json:"displayName"`
			Platform    string `json:"platform"`
			AppVersion  string `json:"appVersion"`
			PublicKey   string `json:"publicKey"`
		}{DisplayName: "xingyuan", Platform: "linux", AppVersion: "1.0.0", PublicKey: spki},
	}
}

// 鉴权并返回设备与它的输出缓冲。
func authDevice(t *testing.T, s *server, msg authMsg) (*device, *bytes.Buffer) {
	t.Helper()
	conn, buf, _ := fbConn()
	dev := &device{conn: conn}
	if err := s.handleAuth(dev, msg); err != nil {
		t.Fatalf("auth %s: %v", msg.DeviceID, err)
	}
	return dev, buf
}

func freshDevice() *device { return &device{conn: &wsConn{rw: &bytes.Buffer{}}} }

func buffer(d *device) *bytes.Buffer { return d.conn.rw.(*bytes.Buffer) }

// 产品命名空间里的夹具设备（未经 handleAuth，直接给定作用域 ID 与产品）。
func productDevice(product, id, role string) *device {
	return &device{id: scopeID(product, id), role: role, product: product, conn: &wsConn{rw: &bytes.Buffer{}}}
}

func TestProductScopeIDKeepsDefaultProductBare(t *testing.T) {
	for _, product := range []string{"", defaultProduct} {
		if got := scopeID(product, fbDeviceID); got != fbDeviceID {
			t.Errorf("scopeID(%q) = %q, want bare id", product, got)
		}
	}
	scoped := otherProduct + ":" + fbDeviceID
	if got := scopeID(otherProduct, fbDeviceID); got != scoped {
		t.Errorf("scopeID(%q) = %q, want %q", otherProduct, got, scoped)
	}
	if wireID(scoped) != fbDeviceID || wireID(fbDeviceID) != fbDeviceID {
		t.Error("wireID must strip the product prefix and keep legacy ids")
	}
	if productOf(scoped) != otherProduct || productOf(fbDeviceID) != defaultProduct {
		t.Error("productOf must recover the product name")
	}
	if (&device{}).productName() != defaultProduct || productDevice(otherProduct, fbDeviceID, "host").productName() != otherProduct {
		t.Error("productName must default to the legacy product")
	}
}

func TestProductNameValidation(t *testing.T) {
	for _, ok := range []string{"a", "zcode", "yiyuan", "a-b-c9", strings.Repeat("a", maxProductName)} {
		if !validProductName(ok) {
			t.Errorf("validProductName(%q) = false, want true", ok)
		}
	}
	for _, bad := range []string{"", "Yiyuan", "1abc", "-abc", "a:b", "a b", "中文", strings.Repeat("a", maxProductName+1)} {
		if validProductName(bad) {
			t.Errorf("validProductName(%q) = true, want false", bad)
		}
	}
	if !validHexID(fbDeviceID) || validHexID("ABC") || validHexID(strings.Repeat("g", 32)) {
		t.Error("validHexID must accept exactly 32 lowercase hex characters")
	}
}

// 焚诀客户端不发 product：登记键仍是裸 ID，v1 载荷不变，状态文件里不出现 product 字段。
func TestProductDefaultAuthIsByteCompatible(t *testing.T) {
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	msg := fbAuth("main")
	dev, buf := authDevice(t, s, msg)
	if dev.id != fbDeviceID || dev.productName() != defaultProduct {
		t.Fatalf("default product device keyed as %q (%q)", dev.id, dev.product)
	}
	if s.state.Devices[fbDeviceID].Product != "" {
		t.Error("default product record must not carry a product field")
	}
	if s.online[onlineKey(fbDeviceID, "main")] != dev {
		t.Error("default product device not online under bare key")
	}
	if _, used := s.usedNonces[fbDeviceID+"|"+msg.Nonce]; !used {
		t.Error("default product nonce key changed")
	}
	msgs := fbMessages(t, buf)
	if types := fbTypes(msgs); len(types) != 1 || types[0] != "auth_ack" || msgs[0]["deviceId"] != fbDeviceID {
		t.Fatalf("auth_ack changed: %v", msgs)
	}
	raw, err := json.Marshal(s.state)
	if err != nil || bytes.Contains(raw, []byte(`"product"`)) {
		t.Errorf("default product state must not serialise product: %s %v", raw, err)
	}
	if persisted := loadState(s.statePath); persisted.Devices[fbDeviceID].Product != "" {
		t.Error("default product record persisted with a product field")
	}
}

func TestProductAuthRegistersScopedWithV2Payload(t *testing.T) {
	s := fixtureServer()
	s.products = map[string]bool{defaultProduct: true, otherProduct: true}
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	msg := productAuth(otherProduct, boundID(fbSPKI()), fbKey(), fbSPKI(), "main")
	dev, buf := authDevice(t, s, msg)
	scoped := otherProduct + ":" + boundID(fbSPKI())
	if dev.id != scoped || dev.product != otherProduct {
		t.Fatalf("device keyed as %q (%q), want %q", dev.id, dev.product, scoped)
	}
	if _, legacy := s.state.Devices[fbDeviceID]; legacy {
		t.Error("product device leaked into the default namespace")
	}
	if record := s.state.Devices[scoped]; record.Product != otherProduct || record.PublicKey != fbSPKI() {
		t.Errorf("scoped record = %+v", record)
	}
	if s.online[onlineKey(scoped, "main")] != dev {
		t.Error("product device not online under scoped key")
	}
	if _, used := s.usedNonces[scoped+"|"+msg.Nonce]; !used {
		t.Error("nonce replay guard is not keyed by scoped id")
	}
	msgs := fbMessages(t, buf)
	if msgs[0]["type"] != "auth_ack" || msgs[0]["deviceId"] != boundID(fbSPKI()) {
		t.Fatalf("auth_ack must carry the bare device id: %v", msgs)
	}
	if persisted := loadState(s.statePath); persisted.Devices[scoped].Product != otherProduct {
		t.Errorf("persisted scoped record = %+v", persisted.Devices)
	}
	// 已登记设备再次鉴权：缺省命名空间里的同 ID 记录（公钥不同）不能被拿来验证别的产品。
	if err := s.handleAuth(freshDevice(), fbAuth("host")); err != nil {
		t.Fatalf("default product device with the same bare id should still register: %v", err)
	}
	again := productAuth(otherProduct, boundID(fbSPKI()), fbPeerKey(), fbPeerSPKI(), "host")
	if err := s.handleAuth(freshDevice(), again); err == nil {
		t.Fatal("a different key authenticated as the registered product device")
	}
}

// 同一条 v1 签名（缺省产品）改个 product 重放到别的命名空间：v2 载荷不认。
func TestProductReplayedDefaultAuthCannotSwitchProduct(t *testing.T) {
	s := fixtureServer()
	s.products = map[string]bool{defaultProduct: true, otherProduct: true}
	msg := fbAuth("main")
	msg.Product = otherProduct
	if err := s.handleAuth(freshDevice(), msg); err == nil {
		t.Fatal("a default-product signature was accepted for another product")
	}
	if len(s.state.Devices) != 0 {
		t.Errorf("rejected auth registered devices: %v", s.state.Devices)
	}
}

func TestProductAllowlist(t *testing.T) {
	msg := productAuth(otherProduct, boundID(fbSPKI()), fbKey(), fbSPKI(), "main")
	cases := map[string]map[string]bool{
		"nil (unconfigured)": nil,
		"zcode only":         {defaultProduct: true},
		"other product":      {"other": true},
	}
	for name, products := range cases {
		s := fixtureServer()
		s.products = products
		if err := s.handleAuth(freshDevice(), msg); err == nil {
			t.Errorf("%s: product auth accepted without allowlist entry", name)
		}
	}
	s := fixtureServer()
	s.products = map[string]bool{defaultProduct: true, otherProduct: true}
	if err := s.handleAuth(freshDevice(), msg); err != nil {
		t.Errorf("allowlisted product auth rejected: %v", err)
	}
	for _, bad := range []string{"Yiyuan", "yiyuan:x", "-yiyuan"} {
		s := fixtureServer()
		s.products = map[string]bool{defaultProduct: true, otherProduct: true, bad: true}
		msg := productAuth(bad, boundID(fbSPKI()), fbKey(), fbSPKI(), "main")
		if err := s.handleAuth(freshDevice(), msg); err == nil {
			t.Errorf("invalid product name %q accepted", bad)
		}
	}
}

func TestProductRequiresHexDeviceID(t *testing.T) {
	s := fixtureServer()
	s.products = map[string]bool{defaultProduct: true, otherProduct: true}
	msg := productAuth(otherProduct, "not-hex", fbKey(), fbSPKI(), "main")
	if err := s.handleAuth(freshDevice(), msg); err == nil {
		t.Fatal("non-hex device id accepted for a product namespace")
	}
}

func TestWireIDRejectsInternalSeparators(t *testing.T) {
	for _, ok := range []string{fbDeviceID, strings.Repeat("a", 64), "ABC-def_123.x", strings.Repeat("a", 128)} {
		if !validWireID(ok) {
			t.Errorf("validWireID(%q) = false, want true", ok)
		}
	}
	for _, bad := range []string{"", otherProduct + ":" + fbDeviceID, "a|b", "a>b", "a<b", "a b", "a\nb", "中文", strings.Repeat("a", 129)} {
		if validWireID(bad) {
			t.Errorf("validWireID(%q) = true, want false", bad)
		}
	}
	if deviceIDFromSPKI(fbSPKI()) == "" || deviceIDFromSPKI("not base64") != "" {
		t.Error("deviceIDFromSPKI must derive from a valid SPKI only")
	}
}

// 缺省产品保留历史格式（生产里有 64 位十六进制的冒烟身份），但任何产品都不能拿
// 「产品:ID」这类内部键形状当设备 ID，否则能在缺省命名空间里占到别的产品的键。
func TestDefaultProductKeepsLegacyHexButRejectsScopedShape(t *testing.T) {
	s := fixtureServer()
	legacy := strings.Repeat("ab", 32)
	dev, _ := authDevice(t, s, productAuth("", legacy, fbKey(), fbSPKI(), "main"))
	if dev.id != legacy || dev.productName() != defaultProduct {
		t.Fatalf("legacy 64-hex id rejected or re-keyed: %q", dev.id)
	}
	for _, bad := range []string{otherProduct + ":" + fbDeviceID, "a|b", "a b"} {
		if err := s.handleAuth(freshDevice(), productAuth("", bad, fbKey(), fbSPKI(), "host")); err == nil {
			t.Errorf("default product accepted device id %q", bad)
		}
	}
	if len(s.state.Devices) != 1 {
		t.Errorf("rejected auths registered devices: %v", s.state.Devices)
	}
}

// 非缺省产品首次登记：设备 ID 必须等于登记公钥的摘要，别人不能用自己的钥匙冒用这个 ID。
func TestProductDeviceIDBoundToPublicKey(t *testing.T) {
	s := fixtureServer()
	s.products = map[string]bool{defaultProduct: true, otherProduct: true}
	if err := s.handleAuth(freshDevice(), productAuth(otherProduct, fbDeviceID, fbKey(), fbSPKI(), "main")); err == nil {
		t.Fatal("device id not derived from the public key was registered")
	}
	bound := deviceIDFromSPKI(fbSPKI())
	if bound == fbDeviceID {
		t.Fatal("fixture collision: fbDeviceID must differ from the derived id for this test to mean anything")
	}
	dev, _ := authDevice(t, s, productAuth(otherProduct, bound, fbKey(), fbSPKI(), "main"))
	if dev.id != otherProduct+":"+bound || s.state.Devices[dev.id].PublicKey != fbSPKI() {
		t.Fatalf("bound device registered wrongly: %+v", s.state.Devices)
	}
}

// 寻址字段（开流 / 撤销 / 配对声明）同样不能带内部键分隔符。
func TestAddressingRejectsScopedShapeTargets(t *testing.T) {
	s := fixtureServer()
	host := productDevice(otherProduct, fbDeviceID, "host")
	target := productDevice(otherProduct, fbTargetID, "main")
	s.online[onlineKey(host.id, "host")] = host
	s.online[onlineKey(target.id, "main")] = target
	s.state.Pairs[pairKey(host.id, target.id)] = true
	s.handleStreamOpen(host, "stream-bad", otherProduct+":"+fbTargetID)
	if s.streams[otherProduct+":stream-bad"] != nil {
		t.Fatal("scoped-shaped target opened a stream")
	}
	if codes := fbErrorCodes(fbMessages(t, buffer(host))); len(codes) != 1 || codes[0] != "PROTOCOL" {
		t.Fatalf("scoped-shaped target error = %v, want [PROTOCOL]", codes)
	}
	s.handleRevoke(host, otherProduct+":"+fbTargetID)
	if !s.state.Pairs[pairKey(host.id, target.id)] {
		t.Error("scoped-shaped revoke touched the pairing")
	}
	s.handlePairSync(host, "a:b")
	if len(s.pairClaims) != 0 {
		t.Error("scoped-shaped pair-sync left a claim")
	}
	if buffer(target).Len() != 0 {
		t.Error("scoped-shaped addressing reached the target")
	}
}

// 两台不同密钥的设备用同一个裸 ID 分别登记在两个产品里，互不干扰、互不顶替；
// 缺省产品的离线通报只发给缺省产品的对端，且线上只出现裸 ID。
func TestProductSameBareIDInTwoProductsCoexist(t *testing.T) {
	s := fixtureServer()
	s.products = map[string]bool{defaultProduct: true, otherProduct: true}
	legacy, _ := authDevice(t, s, fbAuth("main"))
	scoped, scopedBuf := authDevice(t, s, productAuth(otherProduct, boundID(fbPeerSPKI()), fbPeerKey(), fbPeerSPKI(), "main"))
	if legacy.id == scoped.id || len(s.state.Devices) != 2 || len(s.online) != 2 {
		t.Fatalf("devices collided: legacy=%q scoped=%q devices=%d online=%d", legacy.id, scoped.id, len(s.state.Devices), len(s.online))
	}
	if fbTypes(fbMessages(t, scopedBuf))[0] != "auth_ack" {
		t.Fatal("scoped device did not get a clean auth_ack")
	}
	legacyTarget := fixtureDevice(fbTargetID, "main")
	scopedTarget := productDevice(otherProduct, fbTargetID, "main")
	for _, d := range []*device{legacyTarget, scopedTarget} {
		s.online[onlineKey(d.id, d.role)] = d
	}
	s.state.Pairs[pairKey(legacy.id, legacyTarget.id)] = true
	s.state.Pairs[pairKey(scoped.id, scopedTarget.id)] = true
	s.disconnect(legacy)
	out := buffer(legacyTarget).String()
	if !strings.Contains(out, `"type":"presence"`) || !strings.Contains(out, `"deviceId":"`+fbDeviceID+`"`) || strings.Contains(out, otherProduct+":") {
		t.Errorf("default product presence changed: %s", out)
	}
	if buffer(scopedTarget).Len() != 0 {
		t.Errorf("presence leaked across products: %s", buffer(scopedTarget).String())
	}
}

// 流只能开到发起方自己产品里的已配对目标；线上只出现裸 ID。
func TestProductStreamOpenIsScopedToSenderProduct(t *testing.T) {
	s := fixtureServer()
	host := productDevice(otherProduct, fbDeviceID, "host")
	target := productDevice(otherProduct, fbTargetID, "main")
	legacyTarget := fixtureDevice(fbTargetID, "main")
	legacyPeer := fixtureDevice(fbDeviceID, "host")
	for _, d := range []*device{host, target, legacyTarget, legacyPeer} {
		s.online[onlineKey(d.id, d.role)] = d
	}
	// 缺省产品里 fbDeviceID 与 fbTargetID 已配对；产品里尚未配对。
	s.state.Pairs[pairKey(fbDeviceID, fbTargetID)] = true
	s.handleStreamOpen(host, "stream-unpaired", fbTargetID)
	if s.streams[otherProduct+":stream-unpaired"] != nil {
		t.Fatal("stream opened without a pair in the sender's product namespace")
	}
	if codes := fbErrorCodes(fbMessages(t, buffer(host))); len(codes) != 1 || codes[0] != "NOT_PAIRED" {
		t.Fatalf("unpaired product stream error = %v, want [NOT_PAIRED]", codes)
	}
	if buffer(legacyTarget).Len() != 0 {
		t.Error("rejected stream touched the default-product device with the same bare id")
	}
	s.state.Pairs[pairKey(host.id, target.id)] = true
	s.handleStreamOpen(host, "stream-paired", fbTargetID)
	st := s.streams[otherProduct+":stream-paired"]
	if st == nil || st.A != host || st.B != target {
		t.Fatalf("paired product stream not bound to the product target: %+v", st)
	}
	opened := fbMessages(t, buffer(target))[0]
	if opened["type"] != "stream-open" || opened["sourceDeviceId"] != fbDeviceID {
		t.Fatalf("stream-open must carry the bare source id: %v", opened)
	}
	if buffer(legacyTarget).Len() != 0 || buffer(legacyPeer).Len() != 0 {
		t.Error("product stream leaked into the default product")
	}
	// 缺省产品的发起方按裸 ID 寻址，只能到达缺省产品的目标。
	s.handleStreamOpen(legacyPeer, "stream-legacy", fbTargetID)
	if st := s.streams["stream-legacy"]; st == nil || st.B != legacyTarget {
		t.Fatal("default product stream-open no longer reaches the default product target")
	}
	// 帧与关闭只在流的两端之间转发（缺省产品的流此时已向 legacyTarget 发过 stream-open）。
	s.handleStreamFrame(host, "stream-paired", "aGVsbG8=")
	if !strings.Contains(buffer(target).String(), "aGVsbG8=") || strings.Contains(buffer(legacyTarget).String(), "aGVsbG8=") {
		t.Error("product frame did not reach the product target exclusively")
	}
	s.handleStreamClose(host, "stream-paired")
	if s.streams[otherProduct+":stream-paired"] != nil || !strings.Contains(buffer(target).String(), `"type":"stream-close"`) {
		t.Error("product stream close did not propagate")
	}
	if strings.Contains(buffer(legacyTarget).String(), `"type":"stream-close"`) {
		t.Error("product stream close leaked into the default product")
	}
}

// pair-sync 两侧声明都要落在同一个产品里才登记配对；撤销也只在产品内生效。
func TestProductPairSyncAndRevokeStayInProduct(t *testing.T) {
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	host := productDevice(otherProduct, fbDeviceID, "host")
	target := productDevice(otherProduct, fbTargetID, "main")
	legacyTarget := fixtureDevice(fbTargetID, "main")
	for _, d := range []*device{host, target, legacyTarget} {
		s.online[onlineKey(d.id, d.role)] = d
	}
	s.handlePairSync(host, fbTargetID)
	s.handlePairSync(legacyTarget, fbDeviceID)
	if len(s.state.Pairs) != 0 {
		t.Fatalf("pair established across products: %v", s.state.Pairs)
	}
	if _, claimed := s.pairClaims[claimKey(fbTargetID, otherProduct+":"+fbDeviceID)]; claimed {
		t.Error("legacy claim was scoped with the other product's prefix")
	}
	s.handlePairSync(target, fbDeviceID)
	want := pairKey(host.id, target.id)
	if !s.state.Pairs[want] || !strings.HasPrefix(want, otherProduct+":") || strings.Count(want, otherProduct+":") != 2 {
		t.Fatalf("product pair not established with scoped key: %v", s.state.Pairs)
	}
	if persisted := loadState(s.statePath); !persisted.Pairs[want] || len(persisted.Pairs) != 1 {
		t.Errorf("persisted pairs = %v", persisted.Pairs)
	}
	s.handleRevoke(host, fbTargetID)
	if s.state.Pairs[want] {
		t.Error("revoke did not remove the product pair")
	}
	out := buffer(target).String()
	if !strings.Contains(out, `"byDeviceId":"`+fbDeviceID+`"`) || strings.Contains(out, otherProduct+":") {
		t.Errorf("revoked notice must carry the bare id: %s", out)
	}
	if buffer(legacyTarget).Len() != 0 {
		t.Errorf("revocation leaked into the default product: %s", buffer(legacyTarget).String())
	}
}

// 同一条配对申请：签名按裸设备 ID，目标按发起方产品落作用域。
func productPairRequest(t *testing.T, deviceID string, key ed25519.PrivateKey, spki, pairRequestID string) pairRequestMsg {
	t.Helper()
	req := requester{DeviceID: deviceID, DisplayName: "xingyuan", Platform: "linux", AppVersion: "1.0.0", PublicKey: spki}
	payload, ok := pairingSigningPayload(req)
	if !ok {
		t.Fatal("pairing payload rejected")
	}
	inner := map[string]any{"pairRequestId": pairRequestID, "requester": req, "requestedAt": time.Now().UnixMilli(),
		"signature": base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(payload)))}
	raw, err := json.Marshal(inner)
	if err != nil {
		t.Fatal(err)
	}
	return pairRequestMsg{Type: "pair-request", RequestID: "req-" + pairRequestID, Code: fbPairCode, Request: raw}
}

// 邀请码属于创建它的产品：别的产品拿到码不能配对，码不会被消耗，也不会转交给对端。
func TestProductPairRequestRejectsCrossProductCode(t *testing.T) {
	s := fixtureServer()
	s.pairCodes = map[string]*pairCode{}
	s.products = map[string]bool{defaultProduct: true, otherProduct: true}
	authDevice(t, s, fbAuth("main"))
	legacyTarget := fixtureDevice(fbTargetID, "main")
	legacyHost := fixtureDevice(fbDeviceID, "host")
	s.online[onlineKey(legacyTarget.id, "main")] = legacyTarget
	s.online[onlineKey(legacyHost.id, "host")] = legacyHost
	s.pairCodes[fbPairCode] = &pairCode{Code: fbPairCode, DeviceID: legacyTarget.id, ExpiresAt: time.Now().Add(time.Minute)}

	requester, _ := authDevice(t, s, productAuth(otherProduct, boundID(fbSPKI()), fbKey(), fbSPKI(), "host"))
	s.handlePairRequest(requester, productPairRequest(t, boundID(fbSPKI()), fbKey(), fbSPKI(), "pair-x"), "req-pair-x")
	if codes := fbErrorCodes(fbMessages(t, buffer(requester))); len(codes) != 1 || codes[0] != "PAIR_CODE_INVALID" {
		t.Fatalf("cross-product pair-request error = %v, want [PAIR_CODE_INVALID]", codes)
	}
	if _, exists := s.pairCodes[fbPairCode]; !exists {
		t.Error("cross-product request consumed the other product's code")
	}
	if buffer(legacyTarget).Len() != 0 || len(s.pairReqs) != 0 {
		t.Error("cross-product request was forwarded to the default-product target")
	}
	// 缺省产品的设备用同一个码仍可正常发起（黄金样例申请由 fbKey 签发）。
	s.handlePairRequest(legacyHost, pairRequestMsg{Type: "pair-request", RequestID: "req-ok", Code: fbPairCode, Request: json.RawMessage(fbPairRequestJSON)}, "req-ok")
	if len(s.pairReqs) != 1 || buffer(legacyTarget).Len() == 0 {
		t.Fatalf("default-product pair-request no longer works: %v", fbErrorCodes(fbMessages(t, buffer(legacyHost))))
	}
}

// 同产品内的邀请码配对走全流程：转交、批准、落盘键都是作用域 ID。
func TestProductPairRequestWithinProduct(t *testing.T) {
	s := fixtureServer()
	s.pairCodes = map[string]*pairCode{}
	s.products = map[string]bool{defaultProduct: true, otherProduct: true}
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	target, _ := authDevice(t, s, productAuth(otherProduct, boundID(fbPeerSPKI()), fbPeerKey(), fbPeerSPKI(), "main"))
	s.pairCodes[fbPairCode] = &pairCode{Code: fbPairCode, DeviceID: target.id, ExpiresAt: time.Now().Add(time.Minute)}
	host, _ := authDevice(t, s, productAuth(otherProduct, boundID(fbSPKI()), fbKey(), fbSPKI(), "host"))

	s.handlePairRequest(host, productPairRequest(t, boundID(fbSPKI()), fbKey(), fbSPKI(), "pair-y"), "req-pair-y")
	incoming := fbMessages(t, buffer(target))
	if types := fbTypes(incoming); len(types) != 2 || types[1] != "pair-incoming" {
		t.Fatalf("target messages = %v", types)
	}
	record := json.RawMessage(fmt.Sprintf(`{"deviceId":%q,"displayName":"xingyuan","platform":"linux","appVersion":"1.0.0","publicKey":%q}`, fbDeviceID, fbSPKI()))
	s.handlePairResolve(target, "pair-y", true, record)
	want := pairKey(host.id, target.id)
	if !s.state.Pairs[want] || !strings.HasPrefix(want, otherProduct+":") {
		t.Fatalf("pair key = %v, want scoped %q", s.state.Pairs, want)
	}
	results := fbMessages(t, buffer(host))
	if last := results[len(results)-1]; last["type"] != "pair-result" || last["outcome"] != "accepted" {
		t.Fatalf("requester result = %v", last)
	}
	if persisted := loadState(s.statePath); !persisted.Pairs[want] {
		t.Error("product pair not persisted under the scoped key")
	}
	// 配对后目标上线时，发起方收到的 presence 带裸 ID。
	s.handleStreamOpen(host, "stream-after-pair", boundID(fbPeerSPKI()))
	if s.streams[otherProduct+":stream-after-pair"] == nil {
		t.Fatal("stream not opened after in-product pairing")
	}
}

// 客户端自选的 streamId / pairRequestId 在两个产品里撞同名：各走各的，不互相顶掉。
func TestClientChosenIdsCoexistAcrossProducts(t *testing.T) {
	s := fixtureServer()
	s.pairCodes = map[string]*pairCode{}
	s.products = map[string]bool{defaultProduct: true, otherProduct: true}
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	legacyHost := fixtureDevice(boundID(fbSPKI()), "host")
	legacyTarget := fixtureDevice(boundID(fbPeerSPKI()), "main")
	host := productDevice(otherProduct, boundID(fbSPKI()), "host")
	target := productDevice(otherProduct, boundID(fbPeerSPKI()), "main")
	for _, d := range []*device{legacyHost, legacyTarget, host, target} {
		s.online[onlineKey(d.id, d.role)] = d
	}
	s.state.Pairs[pairKey(legacyHost.id, legacyTarget.id)] = true
	s.state.Pairs[pairKey(host.id, target.id)] = true

	// 同一个 streamId：两边都能开，帧只在自己产品里转发。
	s.handleStreamOpen(legacyHost, "shared-stream", boundID(fbPeerSPKI()))
	s.handleStreamOpen(host, "shared-stream", boundID(fbPeerSPKI()))
	if s.streams["shared-stream"] == nil || s.streams[otherProduct+":shared-stream"] == nil || len(s.streams) != 2 {
		t.Fatalf("same stream id did not coexist across products: %v", s.streams)
	}
	s.handleStreamFrame(host, "shared-stream", "eWl5dWFu")
	if !strings.Contains(buffer(target).String(), "eWl5dWFu") || strings.Contains(buffer(legacyTarget).String(), "eWl5dWFu") {
		t.Error("product frame leaked into the default product")
	}
	s.handleStreamFrame(legacyHost, "shared-stream", "emNvZGU=")
	if !strings.Contains(buffer(legacyTarget).String(), "emNvZGU=") || strings.Contains(buffer(target).String(), "emNvZGU=") {
		t.Error("default-product frame leaked into the other product")
	}
	// 坏形状的 streamId（带分隔符）直接拒绝。
	s.handleStreamOpen(host, "a:b", boundID(fbPeerSPKI()))
	if len(s.streams) != 2 {
		t.Error("separator-shaped stream id was accepted")
	}

	// 同一个 pairRequestId：两条申请都在，各自的目标只能裁决自己产品的那条。
	s.pairCodes["CODE-ZCODE-00001"] = &pairCode{Code: "CODE-ZCODE-00001", DeviceID: legacyTarget.id, ExpiresAt: time.Now().Add(time.Minute)}
	s.pairCodes["CODE-YIYUAN-0001"] = &pairCode{Code: "CODE-YIYUAN-0001", DeviceID: target.id, ExpiresAt: time.Now().Add(time.Minute)}
	s.handlePairRequest(legacyHost, pairRequestMsg{Type: "pair-request", RequestID: "req-z", Code: "CODE-ZCODE-00001",
		Request: productPairRequest(t, boundID(fbSPKI()), fbKey(), fbSPKI(), "shared-req").Request}, "req-z")
	s.handlePairRequest(host, pairRequestMsg{Type: "pair-request", RequestID: "req-y", Code: "CODE-YIYUAN-0001",
		Request: productPairRequest(t, boundID(fbSPKI()), fbKey(), fbSPKI(), "shared-req").Request}, "req-y")
	if len(s.pairReqs) != 2 {
		t.Fatalf("same pairRequestId did not coexist across products: %v", s.pairReqs)
	}
	record := json.RawMessage(`{"deviceId":"x","displayName":"x","platform":"linux","appVersion":"1","publicKey":"k"}`)
	s.handlePairResolve(target, "shared-req", true, record)
	if s.pairReqs["shared-req"] == nil {
		t.Error("resolving in one product consumed the other product's pending request")
	}
	if codes := fbErrorCodes(fbMessages(t, buffer(legacyTarget))); len(codes) != 0 {
		t.Errorf("default-product target saw an error: %v", codes)
	}
}

// 旧状态文件（没有 product 字段）加载后，缺省产品的键与记录原样保留。
func TestProductLegacyStateFileLoadsUnchanged(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	legacy := `{"devices":{"` + fbDeviceID + `":{"publicKey":"` + fbSPKI() + `","displayName":"MacBook Air","platform":"darwin","appVersion":"4.2.4"}},"pairs":{"` + fbDeviceID + `|` + fbTargetID + `":true},"relayCodes":{"abc":"` + fbTargetID + `"}}`
	if err := os.WriteFile(path, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	st := loadState(path)
	raw, err := json.Marshal(st)
	if err != nil || string(raw) != legacy {
		t.Errorf("legacy state round-trip changed:\n got %s\nwant %s", raw, legacy)
	}
}
