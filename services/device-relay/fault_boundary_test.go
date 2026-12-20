package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"path/filepath"
	"testing"
	"time"
)

// 方案 §8.2「已复现的故障边界」的可重复验收（焚诀四端互联架构重构方案）。
//
// 表里五行原先只是临时探针看到的现象；这里把每一行变成一条断言。断言的是中继的**现行行为**，
// 包括其中的已知缺陷（无关角色断开波及配对申请）。约束写在方案 §8.2 的第三列，
// 落地时先改这里的断言再改实现。
//
// 身份由黄金样例的公开测试种子派生，与 paired-devices-contract-vectors.json 同源；仓库内不含私钥。

const fbSeedHex = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"

// 与样例 devices.mac 一致。
const fbDeviceID = "1a2b3c4d5e6f708192a3b4c5d6e7f801"

func fbKey() ed25519.PrivateKey {
	raw, err := hex.DecodeString(fbSeedHex)
	if err != nil {
		panic(err)
	}
	return ed25519.NewKeyFromSeed(raw)
}

// SPKI（Ed25519，44 字节）的 base64，与 parseEd25519 认的前缀一致。
func fbSPKI() string {
	pub := fbKey().Public().(ed25519.PublicKey)
	der := append([]byte{0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00}, pub...)
	return base64.StdEncoding.EncodeToString(der)
}

// 与真实客户端一致的随机 nonce（16 字节，base64）。
func fbFreshNonce() string {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		panic(err)
	}
	return base64.StdEncoding.EncodeToString(raw)
}

// 可关闭的连接：handleAuth 顶替旧连接时会调 conn.Close()，内嵌的 net.Conn 不能是 nil。
func fbConn() (*wsConn, *bytes.Buffer, net.Conn) {
	client, server := net.Pipe()
	buf := &bytes.Buffer{}
	return &wsConn{Conn: client, rw: buf}, buf, server
}

// 与样例 devices.win 一致的第二台设备，用于验证 nonce 记录按设备隔离。
const fbPeerID = "0fedcba9876543210011223344556677"
const fbPeerSeedHex = "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f"

func fbPeerKey() ed25519.PrivateKey {
	raw, err := hex.DecodeString(fbPeerSeedHex)
	if err != nil {
		panic(err)
	}
	return ed25519.NewKeyFromSeed(raw)
}

func fbPeerSPKI() string {
	pub := fbPeerKey().Public().(ed25519.PublicKey)
	der := append([]byte{0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00}, pub...)
	return base64.StdEncoding.EncodeToString(der)
}

// 构造一条能通过 handleAuth 验签的鉴权消息（本机身份 fbDeviceID）。
func fbAuth(role string) authMsg {
	nonce := fbFreshNonce()
	timestamp := time.Now().UnixMilli()
	payload := "zcode-paired-relay-auth/v1\n" + fbDeviceID + "\n" + nonce + "\n" + fmt.Sprint(timestamp)
	return authMsg{
		Type:      "auth",
		DeviceID:  fbDeviceID,
		Role:      role,
		Nonce:     nonce,
		Timestamp: timestamp,
		Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(fbKey(), []byte(payload))),
		Device: &struct {
			DisplayName string `json:"displayName"`
			Platform    string `json:"platform"`
			AppVersion  string `json:"appVersion"`
			PublicKey   string `json:"publicKey"`
		}{DisplayName: "MacBook Air", Platform: "darwin", AppVersion: "4.2.4", PublicKey: fbSPKI()},
	}
}

// 用任意身份、指定 nonce 构造鉴权消息（签名覆盖 nonce，改 nonce 必须重签）。
func fbAuthForDevice(deviceID string, key ed25519.PrivateKey, spki, role, nonce string) authMsg {
	if nonce == "" {
		nonce = fbFreshNonce()
	}
	timestamp := time.Now().UnixMilli()
	payload := "zcode-paired-relay-auth/v1\n" + deviceID + "\n" + nonce + "\n" + fmt.Sprint(timestamp)
	return authMsg{
		Type:      "auth",
		DeviceID:  deviceID,
		Role:      role,
		Nonce:     nonce,
		Timestamp: timestamp,
		Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(key, []byte(payload))),
		Device: &struct {
			DisplayName string `json:"displayName"`
			Platform    string `json:"platform"`
			AppVersion  string `json:"appVersion"`
			PublicKey   string `json:"publicKey"`
		}{DisplayName: "ROG-9", Platform: "win32", AppVersion: "4.0.41", PublicKey: spki},
	}
}

// 把 wsConn.writeFrame 写进夹具缓冲区的文本帧解回 JSON 消息。
// 只支持服务端实际写出的形态：FIN+文本（0x81），长度 <126 或 126+2 字节大端，不带掩码。
func fbMessages(t *testing.T, buf *bytes.Buffer) []map[string]any {
	t.Helper()
	raw := buf.Bytes()
	var out []map[string]any
	for len(raw) > 0 {
		if len(raw) < 2 || raw[0] != 0x81 {
			t.Fatalf("unexpected frame header %x", raw[:min(2, len(raw))])
		}
		var length int
		switch raw[1] & 0x7f {
		case 126:
			if len(raw) < 4 {
				t.Fatalf("truncated extended length: %x", raw)
			}
			length = int(raw[2])<<8 | int(raw[3])
			raw = raw[4:]
		default:
			length = int(raw[1] & 0x7f)
			raw = raw[2:]
		}
		if len(raw) < length {
			t.Fatalf("truncated payload: want %d bytes, have %d", length, len(raw))
		}
		var msg map[string]any
		if err := json.Unmarshal(raw[:length], &msg); err != nil {
			t.Fatalf("frame is not a JSON object: %v (%q)", err, raw[:length])
		}
		out = append(out, msg)
		raw = raw[length:]
	}
	return out
}

func fbTypes(msgs []map[string]any) []string {
	types := make([]string, 0, len(msgs))
	for _, m := range msgs {
		if typ, ok := m["type"].(string); ok {
			types = append(types, typ)
		}
	}
	return types
}

// 中继的 error 消息：{"type":"error","error":{"code":…,"message":…,"requestId":…}}。
func fbErrorCodes(msgs []map[string]any) []string {
	codes := []string{}
	for _, m := range msgs {
		if m["type"] != "error" {
			continue
		}
		if e, ok := m["error"].(map[string]any); ok {
			if code, ok := e["code"].(string); ok {
				codes = append(codes, code)
			}
		}
	}
	return codes
}

// §8.2 第 1 行：同一身份依次登录 main、host A、host B。
// 现行行为：同角色只保留一条连接，B 上线时 A 收到 superseded 并被关闭；另一角色（main）不受影响。
func TestFaultBoundarySameRoleReloginKicksPrevious(t *testing.T) {
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")

	mainConn, mainBuf, _ := fbConn()
	if err := s.handleAuth(&device{conn: mainConn}, fbAuth("main")); err != nil {
		t.Fatalf("main auth: %v", err)
	}
	hostAConn, hostABuf, hostAPeer := fbConn()
	if err := s.handleAuth(&device{conn: hostAConn}, fbAuth("host")); err != nil {
		t.Fatalf("host A auth: %v", err)
	}
	hostBConn, hostBBuf, _ := fbConn()
	if err := s.handleAuth(&device{conn: hostBConn}, fbAuth("host")); err != nil {
		t.Fatalf("host B auth: %v", err)
	}

	if s.online[onlineKey(fbDeviceID, "main")] == nil {
		t.Error("main connection was dropped by a host relogin")
	}
	if got := s.online[onlineKey(fbDeviceID, "host")]; got == nil || got.conn != hostBConn {
		t.Error("host slot does not hold the newest connection")
	}
	hostAMsgs := fbMessages(t, hostABuf)
	if len(hostAMsgs) != 2 || hostAMsgs[0]["type"] != "auth_ack" || hostAMsgs[1]["type"] != "error" {
		t.Fatalf("host A should see auth_ack then superseded, got %v", fbTypes(hostAMsgs))
	}
	if code := fbErrorCodes(hostAMsgs); len(code) != 1 || code[0] != "AUTH_FAILED" {
		t.Errorf("host A error code = %v, want [AUTH_FAILED]", code)
	}
	if e, _ := hostAMsgs[1]["error"].(map[string]any); e["message"] != "superseded by a newer connection" {
		t.Errorf("host A message = %v", e["message"])
	}
	// 被顶替的连接已被 Close()：pipe 对端立刻读到 EOF。
	// 不能用 writeText 判断——夹具的 rw 是独立的 bytes.Buffer，与被关闭的 net.Conn 无关。
	// 必须是 io.EOF：未关闭时会等到 deadline 并返回超时错误，那不算关闭。
	hostAPeer.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := hostAPeer.Read(make([]byte, 1)); err != io.EOF {
		t.Errorf("superseded connection was not closed: read returned %v, want io.EOF", err)
	}
	if types := fbTypes(fbMessages(t, mainBuf)); types[len(types)-1] == "error" {
		t.Errorf("main received an error: %v", types)
	}
	if types := fbTypes(fbMessages(t, hostBBuf)); types[len(types)-1] == "error" {
		t.Errorf("host B received an error: %v", types)
	}
}

// 黄金样例里的 desktopV1 申请：签名已验证，requester 与 fbKey() 是同一身份。
const fbPairRequestJSON = `{"pairRequestId":"0a1b2c3d-4e5f-4061-8293-a4b5c6d7e8f9","requester":{"deviceId":"1a2b3c4d5e6f708192a3b4c5d6e7f801","displayName":"MacBook Air","platform":"darwin","appVersion":"4.2.4","publicKey":"MCowBQYDK2VwAyEAA6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg=","productId":"fenjue"},"requestedAt":1760000000000,"signature":"b7zOCNVfF6w00O7whgw9pYDb5k7HPA/UinNqiM/534zEK3Ur4Iz5H1dDm+i62xH54hhgcsaGkjINGogSAQ5FCA=="}`

const fbPairCode = "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE"
const fbTargetID = "0fedcba9876543210011223344556677"

// 构造「申请方已提交申请、目标已收到转交」的中间态。
// 申请方（fbDeviceID）以 main 与 host 两个角色上线，申请由 host 角色发出；目标（fbTargetID）以 main 上线。
func fbPendingPairRequest(t *testing.T) (s *server, requesterMain, requesterHost *device, target *device) {
	t.Helper()
	s = fixtureServer()
	// fixtureServer 不初始化 pairCodes（现有测试都不走短码配对）；本文件需要。
	s.pairCodes = map[string]*pairCode{}
	s.statePath = filepath.Join(t.TempDir(), "state.json")

	auth := func(role string) (*device, *bytes.Buffer) {
		conn, buf, _ := fbConn()
		dev := &device{conn: conn}
		if err := s.handleAuth(dev, fbAuth(role)); err != nil {
			t.Fatalf("%s auth: %v", role, err)
		}
		return dev, buf
	}
	requesterMain, _ = auth("main")
	requesterHost, requesterHostBuf := auth("host")
	s.pairCodes[fbPairCode] = &pairCode{Code: fbPairCode, DeviceID: fbTargetID, ExpiresAt: time.Now().Add(time.Minute)}

	// 目标直接放进在线表（它与申请方是不同设备 ID，不需要验签）。
	target = &device{id: fbTargetID, role: "main", conn: &wsConn{Conn: nil, rw: &bytes.Buffer{}}}
	s.online[onlineKey(fbTargetID, "main")] = target

	s.handlePairRequest(requesterHost, pairRequestMsg{
		Type:      "pair-request",
		RequestID: "req-fault-boundary-0001",
		Code:      fbPairCode,
		Request:   json.RawMessage(fbPairRequestJSON),
	}, "req-fault-boundary-0001")

	if len(s.pairReqs) != 1 {
		t.Fatalf("pairing request was not registered (pairReqs=%d); requester got %v", len(s.pairReqs), fbTypes(fbMessages(t, requesterHostBuf)))
	}
	return s, requesterMain, requesterHost, target
}

// 批准方对样例里那条已登记的申请作裁决，返回它自己收到的错误码。
func fbResolve(t *testing.T, s *server, target *device, accept bool) []string {
	t.Helper()
	record := json.RawMessage(`{"deviceId":"` + fbTargetID + `","displayName":"ROG-9","platform":"win32","appVersion":"4.0.41","publicKey":"MCowBQYDK2VwAyEAKay64UG8yvCyLhqU000LxzYeUm0L/hLIl5S8kyKWbdc=","pairedAt":1760000000000}`)
	s.handlePairResolve(target, "0a1b2c3d-4e5f-4061-8293-a4b5c6d7e8f9", accept, record)
	return fbErrorCodes(fbMessages(t, target.conn.rw.(*bytes.Buffer)))
}

// §8.2 第 2 行：main 提交申请、目标收到后，申请端 main 断开，再批准。
// 现行行为：disconnect 按设备 ID 清掉该设备的配对申请，批准返回 PAIR_CODE_EXPIRED，不建立配对。
// 这是正常清理的对照——断线后不得把未完成的申请当成成功。
func TestFaultBoundaryRequesterMainDisconnectExpiresRequest(t *testing.T) {
	s, requesterMain, _, target := fbPendingPairRequest(t)
	s.disconnect(requesterMain)
	if len(s.pairReqs) != 0 {
		t.Fatalf("pending request survived requester disconnect: %d", len(s.pairReqs))
	}
	if codes := fbResolve(t, s, target, true); len(codes) != 1 || codes[0] != "PAIR_CODE_EXPIRED" {
		t.Errorf("approve after requester disconnect: codes=%v, want [PAIR_CODE_EXPIRED]", codes)
	}
	if len(s.state.Pairs) != 0 {
		t.Errorf("a pairing was established after the requester had disconnected: %v", s.state.Pairs)
	}
}

// 对照：申请方保持在线时批准成功。保证上一条不是因为夹具本身无法批准而恒真。
func TestFaultBoundaryRequesterOnlineApproves(t *testing.T) {
	s, _, requesterHost, target := fbPendingPairRequest(t)
	if codes := fbResolve(t, s, target, true); len(codes) != 0 {
		t.Errorf("approve with requester online: unexpected errors %v", codes)
	}
	if !s.state.Pairs[pairKey(fbDeviceID, fbTargetID)] {
		t.Error("pairing was not established")
	}
	if got := fbTypes(fbMessages(t, requesterHost.conn.rw.(*bytes.Buffer))); len(got) == 0 || got[len(got)-1] != "pair-result" {
		t.Errorf("requester did not receive pair-result: %v", got)
	}
}

// §8.2 第 3 行：申请端 main 保持在线，同一设备的另一个 host 上线后退出，再批准。
// 现行行为（已知缺陷）：disconnect 按设备 ID 清理配对申请，不分角色——与申请无关的那条 host 连接
// 一断开，申请也被清掉，批准同样返回 PAIR_CODE_EXPIRED。约束：普通断线只应回收本连接持有的临时资源。
func TestFaultBoundaryUnrelatedRoleDisconnectAlsoExpiresRequest(t *testing.T) {
	s, requesterMain, _, target := fbPendingPairRequest(t)
	// 申请是由 host 角色发出的、main 在线；再上一个同设备的 host，会顶替掉发申请的那条连接。
	extraConn, _, _ := fbConn()
	extra := &device{conn: extraConn}
	if err := s.handleAuth(extra, fbAuth("host")); err != nil {
		t.Fatalf("extra host auth: %v", err)
	}
	// 顶替本身不清申请（清理只在 disconnect 里）。
	if len(s.pairReqs) != 1 {
		t.Fatalf("relogin alone must not drop the pending request: %d", len(s.pairReqs))
	}
	// 现在这条与申请无关的 host 断开。
	s.disconnect(extra)
	if s.online[onlineKey(fbDeviceID, "main")] != requesterMain {
		t.Fatal("requester main should still be online")
	}
	if len(s.pairReqs) != 0 {
		t.Fatalf("current behaviour changed: an unrelated role's disconnect no longer drops the request (%d pending). "+
			"If this is an intentional fix, update §8.2 row 3 and this assertion together", len(s.pairReqs))
	}
	if codes := fbResolve(t, s, target, true); len(codes) != 1 || codes[0] != "PAIR_CODE_EXPIRED" {
		t.Errorf("approve after unrelated role disconnect: codes=%v, want [PAIR_CODE_EXPIRED]", codes)
	}
	if len(s.state.Pairs) != 0 {
		t.Errorf("a pairing was established: %v", s.state.Pairs)
	}
}

// 对照：另一台设备（与申请无关）的连接断开，不影响这条申请。
func TestFaultBoundaryOtherDeviceDisconnectKeepsRequest(t *testing.T) {
	s, _, _, target := fbPendingPairRequest(t)
	other := &device{id: "99998888777766665555444433332222", role: "host", conn: &wsConn{Conn: nil, rw: &bytes.Buffer{}}}
	s.online[onlineKey(other.id, other.role)] = other
	s.disconnect(other)
	if len(s.pairReqs) != 1 {
		t.Fatalf("an unrelated device's disconnect dropped the request: %d pending", len(s.pairReqs))
	}
	if codes := fbResolve(t, s, target, true); len(codes) != 0 {
		t.Errorf("approve after unrelated device disconnect: unexpected errors %v", codes)
	}
	if !s.state.Pairs[pairKey(fbDeviceID, fbTargetID)] {
		t.Error("pairing was not established")
	}
}

// 让申请方（fbDeviceID）以 host 角色用一条新连接重新上线，返回新连接。
func fbReloginHost(t *testing.T, s *server) *device {
	t.Helper()
	conn, _, _ := fbConn()
	dev := &device{conn: conn}
	if err := s.handleAuth(dev, fbAuth("host")); err != nil {
		t.Fatalf("host relogin: %v", err)
	}
	return dev
}

// §8.2 第 4 行：申请端收到 accepted 后不保存，断线，再以原身份重连并请求开流。
// 现行行为：批准时中继先写 Pairs 再发回执；此后发起方即使从未落库，重连后的 stream-open 仍被放行，
// 目标收到 stream-open。约束：新协议必须区分待确认与已生效，双端持久化确认之前只允许配对控制消息。
func TestFaultBoundaryStreamOpenSucceedsWithoutRequesterPersisting(t *testing.T) {
	s, requesterMain, requesterHost, target := fbPendingPairRequest(t)
	if codes := fbResolve(t, s, target, true); len(codes) != 0 {
		t.Fatalf("approve failed: %v", codes)
	}
	// 「accepted 后不保存，断线」：申请方两条连接都下线，没有任何落库动作。
	s.disconnect(requesterHost)
	s.disconnect(requesterMain)
	if !s.state.Pairs[pairKey(fbDeviceID, fbTargetID)] {
		t.Fatal("relay should have persisted the pair on approval (current behaviour)")
	}
	// 以原身份重连（一条全新的连接），不重新配对，直接开流。
	relogged := fbReloginHost(t, s)
	target.conn.rw.(*bytes.Buffer).Reset()
	s.handleStreamOpen(relogged, "stream-after-relogin", fbTargetID)
	if st := s.streams["stream-after-relogin"]; st == nil || st.A != relogged || st.B != target {
		t.Errorf("stream-open was refused; current behaviour is to let it through")
	}
	if types := fbTypes(fbMessages(t, target.conn.rw.(*bytes.Buffer))); len(types) != 1 || types[0] != "stream-open" {
		t.Errorf("target did not receive stream-open: %v", types)
	}
	if codes := fbErrorCodes(fbMessages(t, relogged.conn.rw.(*bytes.Buffer))); len(codes) != 0 {
		t.Errorf("requester received errors on stream-open: %v", codes)
	}
}

// §8.2 第 5 行：分别向未配对目标和已配对离线目标开流。
// 现行行为：中继回 NOT_PAIRED 与 TARGET_OFFLINE 两个不同的错误码（Dart 端把它们折叠成同一句 StateError，
// 那一侧的折叠不在中继测试范围内）。
func TestFaultBoundaryStreamOpenErrorsAreDistinct(t *testing.T) {
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	s.pairCodes = map[string]*pairCode{}
	requester := fbReloginHost(t, s)

	// 未配对、且目标在线：先判配对关系。
	unpairedTarget := &device{id: fbTargetID, role: "main", conn: &wsConn{Conn: nil, rw: &bytes.Buffer{}}}
	s.online[onlineKey(fbTargetID, "main")] = unpairedTarget
	s.handleStreamOpen(requester, "s-unpaired", fbTargetID)
	codes := fbErrorCodes(fbMessages(t, requester.conn.rw.(*bytes.Buffer)))
	if len(codes) != 1 || codes[0] != "NOT_PAIRED" {
		t.Errorf("unpaired target: codes=%v, want [NOT_PAIRED]", codes)
	}
	if s.streams["s-unpaired"] != nil {
		t.Error("a stream was opened to an unpaired target")
	}

	// 已配对、目标离线。
	requester.conn.rw.(*bytes.Buffer).Reset()
	delete(s.online, onlineKey(fbTargetID, "main"))
	s.state.Pairs[pairKey(fbDeviceID, fbTargetID)] = true
	s.handleStreamOpen(requester, "s-offline", fbTargetID)
	codes = fbErrorCodes(fbMessages(t, requester.conn.rw.(*bytes.Buffer)))
	if len(codes) != 1 || codes[0] != "TARGET_OFFLINE" {
		t.Errorf("offline target: codes=%v, want [TARGET_OFFLINE]", codes)
	}
	if s.streams["s-offline"] != nil {
		t.Error("a stream was opened to an offline target")
	}
	// 两种错误都不改写配对关系：中继单方错误不得删除本地授权。
	if !s.state.Pairs[pairKey(fbDeviceID, fbTargetID)] {
		t.Error("a TARGET_OFFLINE error removed the pairing")
	}
}

// 方案 §8.4 D12 / 规格 §10.2 E7：中继曾不记录 nonce，同一时间窗内重放同一条 auth 会被接受并顶掉原连接。
// 修复后：重放被拒，重放者收到 AUTH_FAILED，**原连接保持在线且不收到 superseded**。
// relay.ts 的注释「中继在短窗口内拒绝重放」自此与实现一致。
func TestAuthReplayWithSameNonceIsRejected(t *testing.T) {
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	msg := fbAuth("host") // 同一条消息：同 nonce、同时间戳、同签名

	firstConn, firstBuf, _ := fbConn()
	first := &device{conn: firstConn}
	if err := s.handleAuth(first, msg); err != nil {
		t.Fatalf("first auth: %v", err)
	}
	replayConn, replayBuf, _ := fbConn()
	replay := &device{conn: replayConn}
	if err := s.handleAuth(replay, msg); err == nil {
		t.Fatal("replayed auth was accepted")
	}
	// 修复的核心价值：原连接不受重放影响。
	if got := s.online[onlineKey(fbDeviceID, "host")]; got != first {
		t.Error("a replayed auth took over the host slot")
	}
	if types := fbTypes(fbMessages(t, firstBuf)); types[len(types)-1] == "error" {
		t.Errorf("the original connection was affected by a replay: %v", types)
	}
	if len(fbMessages(t, replayBuf)) != 0 {
		t.Errorf("the replaying connection should not have received anything, got %v", fbTypes(fbMessages(t, replayBuf)))
	}
}

// 合法重登（新 nonce、新签名）仍然顶替旧连接——重放保护不能误伤自动保活与断线重连。
func TestAuthReloginWithFreshNonceStillSupersedes(t *testing.T) {
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	firstConn, firstBuf, _ := fbConn()
	first := &device{conn: firstConn}
	if err := s.handleAuth(first, fbAuth("host")); err != nil {
		t.Fatalf("first auth: %v", err)
	}
	secondConn, _, _ := fbConn()
	second := &device{conn: secondConn}
	if err := s.handleAuth(second, fbAuth("host")); err != nil {
		t.Fatalf("relogin with a fresh nonce was rejected: %v", err)
	}
	if got := s.online[onlineKey(fbDeviceID, "host")]; got != second {
		t.Error("a legitimate relogin did not take over the host slot")
	}
	if types := fbTypes(fbMessages(t, firstBuf)); types[len(types)-1] != "error" {
		t.Errorf("the previous connection should have been superseded: %v", types)
	}
}

// nonce 记录按设备隔离：同一 nonce 字符串出现在另一台设备上不算重放。
func TestAuthReplayRecordIsPerDevice(t *testing.T) {
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	msg := fbAuth("host")
	firstConn, _, _ := fbConn()
	if err := s.handleAuth(&device{conn: firstConn}, msg); err != nil {
		t.Fatalf("first auth: %v", err)
	}
	// 另一台设备用同一个 nonce 字符串，用它自己的密钥重签。
	other := fbAuthForDevice(fbPeerID, fbPeerKey(), fbPeerSPKI(), "host", msg.Nonce)
	otherConn, _, _ := fbConn()
	if err := s.handleAuth(&device{conn: otherConn}, other); err != nil {
		t.Errorf("a nonce reused by a different device was treated as a replay: %v", err)
	}
	// 同一台设备、另一个角色，重复 nonce 仍然算重放（记录按设备，不按角色）。重签以排除签名原因。
	timestamp := time.Now().UnixMilli()
	payload := "zcode-paired-relay-auth/v1\n" + fbDeviceID + "\n" + msg.Nonce + "\n" + fmt.Sprint(timestamp)
	otherRole := fbAuth("main")
	otherRole.Nonce, otherRole.Timestamp = msg.Nonce, timestamp
	otherRole.Signature = base64.StdEncoding.EncodeToString(ed25519.Sign(fbKey(), []byte(payload)))
	roleConn, _, _ := fbConn()
	if err := s.handleAuth(&device{conn: roleConn}, otherRole); err == nil {
		t.Error("the same nonce was accepted for another role of the same device")
	}
}

// 只有验签通过的 auth 才消耗 nonce：伪造签名的请求不能让合法的 auth 变成「重放」。
func TestAuthReplayRecordOnlyAfterSignatureCheck(t *testing.T) {
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	msg := fbAuth("host")
	forged := msg
	forged.Signature = base64.StdEncoding.EncodeToString(make([]byte, ed25519.SignatureSize))
	forgedConn, _, _ := fbConn()
	if err := s.handleAuth(&device{conn: forgedConn}, forged); err == nil {
		t.Fatal("a forged signature was accepted")
	}
	goodConn, _, _ := fbConn()
	if err := s.handleAuth(&device{conn: goodConn}, msg); err != nil {
		t.Errorf("the legitimate auth was rejected after a forged attempt with the same nonce: %v", err)
	}
}

// ---- 连接代次与授权的现行语义（规格 §11）----
//
// 现行协议没有显式的代次字段。中继用 *device 的指针身份表达连接代次：
// 同设备同角色重登会换一个新的 device，旧指针在所有判定里自然失效。以下测试钉住这套隐含语义。

// 连接代次：旧连接的迟到 frame / close 不能碰到新代际的流。
// 与已有的 TestStaleConnectionCannotOpenStream / TestStaleDisconnectPreservesReplacementStream 互补，
// 覆盖 frame 与 close 两条路径。
func TestGenerationStaleConnectionCannotFrameOrCloseReplacementStream(t *testing.T) {
	s := fixtureServer()
	old := fixtureDevice("a", "host")
	current := fixtureDevice("a", "host")
	peer := fixtureDevice("b", "main")
	s.online[onlineKey("a", "host")] = current
	s.online[onlineKey("b", "main")] = peer
	s.state.Pairs[pairKey("a", "b")] = true
	s.handleStreamOpen(current, "gen", "b")
	peer.conn.rw.(*bytes.Buffer).Reset()

	s.handleStreamFrame(old, "gen", "b2xk") // 旧连接送来的帧
	s.handleStreamClose(old, "gen")         // 旧连接送来的关闭
	if s.streams["gen"] == nil {
		t.Error("a stale connection closed the replacement generation's stream")
	}
	if peer.conn.rw.(*bytes.Buffer).Len() != 0 {
		t.Errorf("a stale connection's frame reached the peer: %q", peer.conn.rw.(*bytes.Buffer).String())
	}
	// 新代际的连接照常可用。
	s.handleStreamFrame(current, "gen", "bmV3")
	if !bytes.Contains(peer.conn.rw.(*bytes.Buffer).Bytes(), []byte(`"type":"stream-frame"`)) {
		t.Error("the current connection could not send a frame on its own stream")
	}
}

// 连接代次：流绑定创建它的连接。host 换代后，旧连接断开不得关掉新连接的流，
// 且被顶替的旧连接上留下的流要随之关闭（否则对端会挂着一个无人持有的流）。
func TestGenerationStreamIsOwnedByCreatingConnection(t *testing.T) {
	s := fixtureServer()
	owner := fixtureDevice("a", "host")
	peer := fixtureDevice("b", "main")
	s.online[onlineKey("a", "host")] = owner
	s.online[onlineKey("b", "main")] = peer
	s.state.Pairs[pairKey("a", "b")] = true
	s.handleStreamOpen(owner, "owned", "b")
	peer.conn.rw.(*bytes.Buffer).Reset()

	// 顶替：新连接上线，旧连接随后断开。
	replacement := fixtureDevice("a", "host")
	s.online[onlineKey("a", "host")] = replacement
	s.disconnect(owner)
	if s.streams["owned"] != nil {
		t.Error("stream owned by the replaced connection survived its disconnect")
	}
	if !bytes.Contains(peer.conn.rw.(*bytes.Buffer).Bytes(), []byte(`"type":"stream-close"`)) {
		t.Error("peer was not told that the replaced connection's stream closed")
	}
}

// 授权的现行语义：配对关系只是中继状态里的一个布尔值，没有代次。
// handleRevoke 删除 Pairs 与两侧声明；handlePairSync 只看「此刻」两侧是否都声明，不记得这对设备曾被撤销。

// 撤销后，双方各自重新声明 → 配对关系被重新登记。
// 现行实现没有任何「已撤销」的记录来阻止这件事；能否发生取决于两端本地是否还会发 pair-sync。
func TestGenerationRevokedPairIsReestablishedByTwoLatePairSyncs(t *testing.T) {
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	a := fixtureDevice("a", "host")
	b := fixtureDevice("b", "host")
	s.online[onlineKey("a", "host")] = a
	s.online[onlineKey("b", "host")] = b
	s.state.Pairs[pairKey("a", "b")] = true

	s.handleRevoke(a, "b")
	if s.state.Pairs[pairKey("a", "b")] {
		t.Fatal("revoke did not remove the pair")
	}
	// 迟到的声明：两端各自认为对方还在自己的配对目录里。
	s.handlePairSync(a, "b")
	if s.state.Pairs[pairKey("a", "b")] {
		t.Error("a single late pair-sync must not re-establish a revoked pair")
	}
	s.handlePairSync(b, "a")
	if !s.state.Pairs[pairKey("a", "b")] {
		t.Fatal("current behaviour changed: two late pair-syncs no longer re-establish a revoked pair. " +
			"If this is an intentional fix, update spec §11 and this assertion together")
	}
}

// 对照：只有一方迟到声明时不会恢复（双声明门槛挡住了单边情况）。
func TestGenerationRevokedPairSurvivesSingleLatePairSync(t *testing.T) {
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	a := fixtureDevice("a", "host")
	b := fixtureDevice("b", "host")
	s.online[onlineKey("a", "host")] = a
	s.online[onlineKey("b", "host")] = b
	s.state.Pairs[pairKey("a", "b")] = true
	s.handleRevoke(a, "b")
	s.handlePairSync(a, "b")
	s.handlePairSync(a, "b") // 重复声明同一侧不算数
	if s.state.Pairs[pairKey("a", "b")] {
		t.Error("a one-sided late pair-sync re-established a revoked pair")
	}
	// 但这一侧的声明还留着：等对端将来声明时就会配成。这是「迟到声明」的驻留窗口。
	if !s.pairClaims[claimKey("a", "b")] {
		t.Error("expected the one-sided claim to be retained (current behaviour)")
	}
}

// 离线撤销：a 撤销 b 时 b 不在线；b 带着过期的本地记录重连并声明。
// 现行行为：只有 b 一侧声明，不会恢复；a 若也已删掉本地记录就永远不会声明。
func TestGenerationOfflineRevokedDeviceReconnectsWithSingleClaim(t *testing.T) {
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	a := fixtureDevice("a", "host")
	s.online[onlineKey("a", "host")] = a
	s.state.Pairs[pairKey("a", "b")] = true
	// 撤销前双方都还留着一侧声明（例如上一次 pair-sync 只到了一边）。
	s.pairClaims[claimKey("a", "b")] = true
	s.pairClaims[claimKey("b", "a")] = true
	s.handleRevoke(a, "b") // b 离线，收不到 revoked 消息

	// 撤销必须清掉两个方向的声明：否则驻留的声明会在对端下次声明时立刻配成，绕过重新批准。
	if s.pairClaims[claimKey("a", "b")] || s.pairClaims[claimKey("b", "a")] {
		t.Errorf("revoke left pair claims in place: %v", s.pairClaims)
	}

	b := fixtureDevice("b", "host")
	s.online[onlineKey("b", "host")] = b
	s.handlePairSync(b, "a")
	if s.state.Pairs[pairKey("a", "b")] {
		t.Error("an offline-revoked device re-established the pair by itself")
	}
}

// 对照：撤销后重新走配对申请并批准，配对关系恢复（这是唯一的合法恢复路径）。
func TestGenerationRepairAfterRevokeRequiresNewApproval(t *testing.T) {
	s, _, _, target := fbPendingPairRequest(t)
	s.state.Pairs[pairKey(fbDeviceID, fbTargetID)] = true
	targetDev := &device{id: fbTargetID, role: "host", conn: &wsConn{Conn: nil, rw: &bytes.Buffer{}}}
	s.online[onlineKey(fbTargetID, "host")] = targetDev
	s.handleRevoke(targetDev, fbDeviceID)
	if s.state.Pairs[pairKey(fbDeviceID, fbTargetID)] {
		t.Fatal("revoke did not remove the pair")
	}
	if codes := fbResolve(t, s, target, true); len(codes) != 0 {
		t.Fatalf("re-approval failed: %v", codes)
	}
	if !s.state.Pairs[pairKey(fbDeviceID, fbTargetID)] {
		t.Error("a fresh approval did not re-establish the pair")
	}
}

// 过期的 nonce 记录会被周期任务清掉，之后同一 nonce 可以再次使用
// （此时对应的 auth 已超出时间戳窗口，本就会被拒——这条只验证记录不会无限增长）。
func TestAuthReplayRecordIsPruned(t *testing.T) {
	s := fixtureServer()
	s.statePath = filepath.Join(t.TempDir(), "state.json")
	msg := fbAuth("host")
	conn, _, _ := fbConn()
	if err := s.handleAuth(&device{conn: conn}, msg); err != nil {
		t.Fatalf("auth: %v", err)
	}
	key := fbDeviceID + "|" + msg.Nonce
	if _, present := s.usedNonces[key]; !present {
		t.Fatal("nonce was not recorded")
	}
	// 未到期：不清理。
	s.pruneExpired(time.Now())
	if _, present := s.usedNonces[key]; !present {
		t.Error("an unexpired nonce record was pruned")
	}
	// 到期后：清理。
	s.pruneExpired(time.Now().Add(authWindow + 2*time.Minute))
	if _, present := s.usedNonces[key]; present {
		t.Error("an expired nonce record survived pruning")
	}
	if len(s.usedNonces) != 0 {
		t.Errorf("nonce records left after pruning: %d", len(s.usedNonces))
	}
}
