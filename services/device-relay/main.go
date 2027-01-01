// paired-device relay：中枢殿上的配对设备中继。
//
// 职责严格限定为：设备鉴权与登记、邀请码哈希路由、配对申请转交、在线状态、设备间字节流转发。
// 它不解析也不保存任何 RPC / 项目 / 会话内容：转发的字节已经过设备间端到端会话加密。
// 多产品共用一个实例：auth 可带 product 声明所属产品，设备、配对、邀请码、在线、流都按产品隔离
// （见 scopeID）；不带 product 的连接归入缺省产品 zcode，键与通用化之前逐字节一致。
// 只使用标准库（WebSocket 按 RFC 6455 最小实现），便于交叉编译成单个静态二进制部署。
package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	wsGUID                = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	pairCodeAlphabet      = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
	pairCodeTTL           = 5 * time.Minute
	pairRequestTTL        = 90 * time.Second
	authWindow            = 5 * time.Minute
	maxMessageBytes       = 1 << 20
	maxStreamChunkBytes   = 512 * 1024
	pairRequestsPerMinute = 20
	p2pSignalTTL          = 30 * time.Second
	maxP2PSignalPayload   = 96 * 1024
	p2pSignalsPerMinute   = 120
	// release-upload 是独立的 P2P 用途；能力与信令仍是短生命周期路由帧，不保存业务状态。
	releaseUploadPurpose                 = "release-upload"
	releaseUploadCapabilityVersion       = 1
	releaseUploadSignalTranscriptVersion = 2
	// defaultProduct：不带 product 的 auth 所属产品（焚诀）。它的状态键保持裸 deviceId。
	defaultProduct = "zcode"
	maxProductName = 32
)

// ---------------------------------------------------------------------------
// 持久化状态
// ---------------------------------------------------------------------------

type storedDevice struct {
	PublicKey   string `json:"publicKey"`
	DisplayName string `json:"displayName"`
	Platform    string `json:"platform"`
	AppVersion  string `json:"appVersion"`
	// Product 只对非缺省产品序列化，缺省产品的状态文件与通用化之前逐字节一致。
	Product string `json:"product,omitempty"`
}

type state struct {
	Devices map[string]storedDevice `json:"devices"`
	// 配对关系用 "a|b"（a < b）表示，无向。
	Pairs map[string]bool `json:"pairs"`
	// RelayCodes 只保存邀请码 SHA-256 到设备 ID 的映射，不保存可用明文码。
	RelayCodes map[string]string `json:"relayCodes,omitempty"`
}

type pairRequest struct {
	ID   string
	From string
	// 发起方连接的角色：配对结果要回到发起它的那条连接（通常是 host）。
	FromRole  string
	To        string
	Request   json.RawMessage
	ExpiresAt time.Time
}

type pairCode struct {
	Code      string
	DeviceID  string
	ExpiresAt time.Time
}

type stream struct {
	ID string
	// 流归属绑定创建时的实际连接，不能让同设备其它角色或新代际继承旧流。
	A *device
	B *device
}

// releaseUploadCapability 是 release-upload 一次能力协商的短期路由态，只存在内存。
// source 固定为发起 request 的 host 连接，target 固定为目标 main 连接；两者都按连接代次绑定，
// 同设备重连后旧 capability 失效。一次 capability 最多绑定一个 negotiationId。
type releaseUploadCapability struct {
	requestID            string
	nonce                string
	relayProductID       string
	applicationProductID string
	expiresAt            time.Time
	source               *device
	target               *device
	accepted             bool
	negotiationID        string
}

type device struct {
	// id 是作用域 ID（见 scopeID），也是所有内部表的键；线上只出现 wireID(id)。
	id string
	// role：main（接收入站）或 host（发起出站）。同一设备每种角色只保留一条连接。
	role string
	// product：handleAuth 解析出的产品名；未经鉴权的夹具设备为空，视为缺省产品。
	product string
	stored  storedDevice
	conn    *wsConn
	pairReq int
	pairWin time.Time
	// p2pV1 只属于这条已鉴权 WebSocket 代际；disconnect 时随 device 对象丢弃。
	p2pV1           bool
	p2pSignalWindow time.Time
	p2pSignalCount  int
}

// productName：设备所属产品名。
func (d *device) productName() string {
	if d.product == "" {
		return defaultProduct
	}
	return d.product
}

type server struct {
	mu        sync.Mutex
	state     state
	statePath string
	// products：允许鉴权的产品白名单（RELAY_PRODUCTS）。nil 表示未配置，只放行缺省产品。
	products  map[string]bool
	online    map[string]*device
	pairReqs  map[string]*pairRequest
	pairCodes map[string]*pairCode // key: code
	streams   map[string]*stream
	// usedNonces：每台设备已用过的 auth nonce 及其到期时间（键为「设备 ID|nonce」）。
	// 修复依据（2026-12-20，方案 §8.4 D12）：此前只校验时间戳窗口、不记录 nonce，同一条 auth
	// 在窗口内重放会被接受并顶掉原连接；桌面默认经明文 ws:// 连中继，链路上的 auth 可被截获重放。
	// 只保留 authWindow 加余量：更早的 auth 本就会被时间戳检查拒绝。不落盘——时间戳窗口已把
	// 可重放范围限制在签发后 5 分钟内，重启窗口内的风险可接受。
	usedNonces map[string]time.Time
	// usedP2PSignals：短 TTL 内已转发的 source+negotiationId+sequence，防止同一信令帧重放。
	usedP2PSignals map[string]time.Time
	// releaseUploadCaps：release-upload capability 与协商绑定，按已配对设备对保留；
	// 仅内存、短 TTL，随拒绝/过期/断线/撤销清理，不落盘也不承载发布业务状态。
	releaseUploadCaps map[string]*releaseUploadCapability
	// pairClaims：设备单方的配对声明（键为「声明方→目标」，有向）。两侧都声明后才写 Pairs，
	// 防止任何已鉴权设备单方宣称与别人配对。不落盘，设备每次鉴权后全量重新声明。
	pairClaims map[string]bool
}

// onlineKey：在线表按「设备|角色」建键。
func onlineKey(deviceID, role string) string { return deviceID + "|" + role }

// scopeID：设备在全部内部表（设备、配对、邀请码、在线、声明、配对申请、流、nonce）里的键。
// 缺省产品保持裸 deviceId，与通用化之前的状态文件逐字节一致，旧二进制可直接回滚；
// 其它产品用「产品:设备ID」隔离命名空间——产品名不含冒号，第一个冒号之后一定是设备 ID。
// 线上寻址一律按发送方自己的产品加前缀，所以一个产品的设备寻址不到另一个产品的设备。
func scopeID(product, deviceID string) string {
	if product == "" || product == defaultProduct {
		return deviceID
	}
	return product + ":" + deviceID
}

// wireID：发到线上的 deviceId 永远是裸 ID，产品前缀只在服务端内部使用。
func wireID(scoped string) string {
	if i := strings.IndexByte(scoped, ':'); i >= 0 {
		return scoped[i+1:]
	}
	return scoped
}

// productOf：作用域 ID 对应的产品名。
func productOf(scoped string) string {
	if i := strings.IndexByte(scoped, ':'); i >= 0 {
		return scoped[:i]
	}
	return defaultProduct
}

// validProductName：小写字母开头，只含小写字母、数字、连字符。
func validProductName(name string) bool {
	if len(name) == 0 || len(name) > maxProductName {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		switch {
		case c >= 'a' && c <= 'z':
		case c >= '0' && c <= '9' || c == '-':
			if i == 0 {
				return false
			}
		default:
			return false
		}
	}
	return true
}

// validHexID：32 位小写十六进制设备 ID（各端由公钥派生）。缺省产品沿用自己的历史格式不强制。
func validHexID(id string) bool {
	if len(id) != 32 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// validWireID 是任何产品的设备 ID 都不能触碰的形状边界：内部用「产品:」「a|b」「a>b」拼键，
// 设备 ID 里出现这些分隔符就能伪装出别的产品的键。缺省产品历史上没限制长度和字符
// （生产状态里有 64 位十六进制的冒烟身份），所以只禁分隔符、空白和控制字符，不改其它。
func validWireID(id string) bool {
	if id == "" || len(id) > 128 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if c <= 0x20 || c >= 0x7f || c == ':' || c == '|' || c == '>' || c == '<' {
			return false
		}
	}
	return true
}

// deviceIDFromSPKI：非缺省产品各端统一的派生规则——SPKI DER 的 SHA-256 取前 16 字节的十六进制。
// 首次登记时要求设备 ID 与之相等，ID 就绑在公钥上，不能冒用别人的 ID 注册。
func deviceIDFromSPKI(spkiBase64 string) string {
	der, err := base64.StdEncoding.DecodeString(spkiBase64)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(der)
	return hex.EncodeToString(sum[:16])
}

// productAllowed：产品白名单。未配置（nil）时只放行缺省产品，与通用化之前的部署行为一致。
func (s *server) productAllowed(product string) bool {
	if s.products == nil {
		return product == defaultProduct
	}
	return s.products[product]
}

// authSigningPayload：不带产品的 auth 沿用 v1 载荷（现有客户端逐字节不变）；
// 带产品的 auth 用 v2 载荷把产品名签进去，截获的缺省产品 auth 不能改个 product 重放到别的命名空间。
func authSigningPayload(product, deviceID, nonce string, timestamp int64) string {
	if product == "" || product == defaultProduct {
		return "zcode-paired-relay-auth/v1\n" + deviceID + "\n" + nonce + "\n" + fmt.Sprint(timestamp)
	}
	return "zcode-paired-relay-auth/v2\n" + product + "\n" + deviceID + "\n" + nonce + "\n" + fmt.Sprint(timestamp)
}

// mainOf：设备上负责接收入站（配对申请、字节流）的那条连接。
func (s *server) mainOf(deviceID string) *device { return s.online[onlineKey(deviceID, "main")] }

// hostOf：设备上负责发起出站连接的那条连接。
func (s *server) hostOf(deviceID string) *device { return s.online[onlineKey(deviceID, "host")] }

// anyOnline：设备任一角色在线。
func (s *server) anyOnline(deviceID string) bool {
	return s.mainOf(deviceID) != nil || s.hostOf(deviceID) != nil
}

// onlineCount：按设备去重的在线数。
func (s *server) onlineCount() int {
	seen := map[string]bool{}
	for key := range s.online {
		seen[strings.SplitN(key, "|", 2)[0]] = true
	}
	return len(seen)
}

// streamPeer：字节流里「me 的对端连接」。发起方（host 角色）与目标方（main 角色）角色不同，
// 投递时要按对端在流里的位置选对应角色的连接。
func (s *server) streamPeer(st *stream, me *device) *device {
	if st.A == me {
		return st.B
	}
	if st.B == me {
		return st.A
	}
	return nil
}

func pairKey(a, b string) string {
	if a > b {
		a, b = b, a
	}
	return a + "|" + b
}

func (s *server) isPaired(a, b string) bool {
	if a == b {
		return false
	}
	return s.state.Pairs[pairKey(a, b)]
}

// claimKey：配对声明的键，有向（谁声明与谁配对）。
func claimKey(from, to string) string { return from + ">" + to }

// handlePairSync：设备声明自己已与 targetID 配对（局域网配对不经中继，中继无从得知）。
// 只有对端也声明过时才登记配对关系；否则只记下这一侧的声明，等对端上线后补齐。
// targetID 是线上裸 ID，按声明方自己的产品落作用域。
func (s *server) handlePairSync(dev *device, targetID string) {
	if !validWireID(targetID) {
		return
	}
	target := scopeID(dev.productName(), targetID)
	if target == dev.id {
		return
	}
	s.mu.Lock()
	s.pairClaims[claimKey(dev.id, target)] = true
	if !s.pairClaims[claimKey(target, dev.id)] {
		s.mu.Unlock()
		return
	}
	delete(s.pairClaims, claimKey(dev.id, target))
	delete(s.pairClaims, claimKey(target, dev.id))
	key := pairKey(dev.id, target)
	if s.state.Pairs[key] {
		s.mu.Unlock()
		return
	}
	s.state.Pairs[key] = true
	s.saveLocked()
	s.mu.Unlock()
	log.Printf("pair established (sync) %s <-> %s", dev.id, target)
}

// handleP2PCapability records a signed P2P support flag on this authenticated WebSocket generation only.
// The flag is ephemeral and reset automatically on disconnect.
func (s *server) handleP2PCapability(dev *device, version int, signature string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.online[onlineKey(dev.id, dev.role)] != dev {
		s.sendError(dev, "AUTH_FAILED", "connection is no longer current", "")
		return
	}
	if version != 1 || (dev.role != "main" && dev.role != "host") {
		s.sendError(dev, "PROTOCOL", "invalid P2P capability", "")
		return
	}
	stored, ok := s.state.Devices[dev.id]
	pub, keyOK := parseEd25519(stored.PublicKey)
	if !ok || !keyOK || !verify(pub, p2pCapabilitySigningPayload(wireID(dev.id), version, dev.productName(), dev.role), signature) {
		s.sendError(dev, "AUTH_FAILED", "invalid P2P capability signature", "")
		return
	}
	dev.p2pV1 = true
	send(dev.conn, map[string]any{"type": "p2p-capability-ack", "version": 1})
}

// handleP2PSignal routes one short-lived, signed opaque negotiation frame. The relay
// verifies sender identity and pairing, but never parses SDP/ICE or stores negotiation state.
func (s *server) handleP2PSignal(dev *device, msg envelope, now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.online[onlineKey(dev.id, dev.role)] != dev {
		s.sendError(dev, "AUTH_FAILED", "connection is no longer current", msg.NegotiationID)
		return
	}
	if !dev.p2pV1 {
		s.sendError(dev, "P2P_UNSUPPORTED", "P2P capability not declared", msg.NegotiationID)
		return
	}
	if !validWireID(msg.TargetID) || msg.TargetID == wireID(dev.id) || !validP2PNegotiationID(msg.NegotiationID) {
		s.sendError(dev, "PROTOCOL", "invalid P2P target or negotiation id", msg.NegotiationID)
		return
	}
	if (dev.role == "host" && msg.SignalKind == "accept") || (dev.role == "main" && msg.SignalKind == "init") {
		s.sendError(dev, "PROTOCOL", "invalid P2P signal direction", msg.NegotiationID)
		return
	}
	if msg.SignalKind != "init" && msg.SignalKind != "accept" && msg.SignalKind != "data" && msg.SignalKind != "cancel" {
		s.sendError(dev, "PROTOCOL", "invalid P2P signal kind", msg.NegotiationID)
		return
	}
	issuedAt := time.UnixMilli(msg.IssuedAt)
	expiresAt := time.UnixMilli(msg.ExpiresAt)
	if msg.IssuedAt <= 0 || msg.ExpiresAt <= 0 || issuedAt.After(now.Add(5*time.Second)) ||
		now.Sub(issuedAt) > p2pSignalTTL || expiresAt.Before(now) ||
		expiresAt.Before(issuedAt) || expiresAt.Sub(issuedAt) > p2pSignalTTL {
		s.sendError(dev, "PROTOCOL", "expired P2P signal", msg.NegotiationID)
		return
	}
	payload, err := base64.StdEncoding.DecodeString(msg.SignalPayload)
	if err != nil || len(payload) == 0 || len(payload) > maxP2PSignalPayload {
		s.sendError(dev, "PROTOCOL", "invalid P2P signal payload", msg.NegotiationID)
		return
	}
	stored, ok := s.state.Devices[dev.id]
	pub, keyOK := parseEd25519(stored.PublicKey)
	if !ok || !keyOK || !verify(pub, p2pSignalSigningPayload(wireID(dev.id), msg.TargetID, dev.productName(), dev.role, msg.NegotiationID, msg.SignalKind, msg.Sequence, msg.IssuedAt, msg.ExpiresAt, msg.SignalPayload), msg.Signature) {
		s.sendError(dev, "AUTH_FAILED", "invalid P2P signal signature", msg.NegotiationID)
		return
	}
	target := scopeID(dev.productName(), msg.TargetID)
	if !s.isPaired(dev.id, target) {
		s.sendError(dev, "NOT_PAIRED", "devices are not paired", msg.NegotiationID)
		return
	}
	targetRole := "main"
	if dev.role == "main" {
		targetRole = "host"
	}
	peer := s.online[onlineKey(target, targetRole)]
	if peer == nil {
		s.sendError(dev, "TARGET_OFFLINE", "P2P peer role is offline", msg.NegotiationID)
		return
	}
	if !peer.p2pV1 {
		s.sendError(dev, "P2P_UNSUPPORTED", "peer does not support P2P v1", msg.NegotiationID)
		return
	}
	if !s.allowP2PSignalRateLocked(dev, now, msg.NegotiationID) {
		return
	}
	if s.usedP2PSignals == nil {
		s.usedP2PSignals = map[string]time.Time{}
	}
	replayKey := dev.id + "|" + msg.NegotiationID + "|" + fmt.Sprint(msg.Sequence)
	if _, duplicate := s.usedP2PSignals[replayKey]; duplicate {
		s.sendError(dev, "PROTOCOL", "replayed P2P signal", msg.NegotiationID)
		return
	}
	s.usedP2PSignals[replayKey] = expiresAt
	dev.p2pSignalCount++
	send(peer.conn, map[string]any{
		"type": "p2p-signal", "sourceDeviceId": wireID(dev.id), "targetDeviceId": msg.TargetID,
		"negotiationId": msg.NegotiationID, "sequence": msg.Sequence, "issuedAt": msg.IssuedAt,
		"expiresAt": msg.ExpiresAt, "kind": msg.SignalKind, "payload": msg.SignalPayload,
		"signature": msg.Signature,
	})
}

func validP2PNegotiationID(id string) bool {
	if len(id) != 36 {
		return false
	}
	for i := range id {
		c := id[i]
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if c != '-' {
				return false
			}
			continue
		}
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func p2pCapabilitySigningPayload(deviceID string, version int, product, role string) string {
	return strings.Join([]string{
		"zcode-paired-p2p-capability/v1", deviceID, fmt.Sprint(version), product, role,
	}, "\n")
}

func p2pSignalSigningPayload(sourceDeviceID, targetDeviceID, product, role, negotiationID, kind string, sequence int, issuedAt, expiresAt int64, payload string) string {
	return strings.Join([]string{
		"zcode-paired-p2p-signal/v1", sourceDeviceID, targetDeviceID, product, role,
		negotiationID, kind, fmt.Sprint(sequence), fmt.Sprint(issuedAt), fmt.Sprint(expiresAt), payload,
	}, "\n")
}

// allowP2PSignalRateLocked 复用每连接的短窗口信令额度，普通 v1 与 release-upload 共用。
// 调用方持锁；实际转发成功后再递增计数。
func (s *server) allowP2PSignalRateLocked(dev *device, now time.Time, correlationID string) bool {
	if dev.p2pSignalWindow.IsZero() || now.Sub(dev.p2pSignalWindow) >= time.Minute {
		dev.p2pSignalWindow = now
		dev.p2pSignalCount = 0
	}
	if dev.p2pSignalCount >= p2pSignalsPerMinute {
		s.sendError(dev, "P2P_RATE_LIMITED", "P2P signaling rate limit exceeded", correlationID)
		return false
	}
	return true
}

// releaseUploadCapabilitySigningPayload 对应契约 §4.1；request/ack 最后一字段为空，
// 与 TypeScript 使用同一 UTF-8 LF 序列化（含末尾空字段产生的换行）。
func releaseUploadCapabilitySigningPayload(requestID, sourceDeviceID, targetDeviceID, role, relayProductID, applicationProductID, purpose, nonce string, issuedAt, expiresAt int64, kind, reason string) string {
	return strings.Join([]string{
		"zcode-paired-release-upload-capability/v1", requestID, sourceDeviceID, targetDeviceID, role,
		relayProductID, applicationProductID, purpose, nonce, fmt.Sprint(issuedAt), fmt.Sprint(expiresAt), kind, reason,
	}, "\n")
}

func releaseUploadSignalSigningPayload(sourceDeviceID, targetDeviceID, role, relayProductID, applicationProductID, purpose, negotiationID, nonce, kind string, sequence int, issuedAt, expiresAt int64, payload string) string {
	return strings.Join([]string{
		"zcode-paired-p2p-signal/v2", sourceDeviceID, targetDeviceID, role, relayProductID,
		applicationProductID, purpose, negotiationID, nonce, kind, fmt.Sprint(sequence),
		fmt.Sprint(issuedAt), fmt.Sprint(expiresAt), payload,
	}, "\n")
}

func validReleaseUploadProductID(id string) bool {
	if len(id) < 1 || len(id) > 40 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		switch {
		case c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '-':
		default:
			return false
		}
	}
	return true
}

// validReleaseUploadNonce：32 字节标准 Base64（256-bit nonce），拒绝换行/URL 变体与非规范编码。
func validReleaseUploadNonce(nonce string) bool {
	raw, err := base64.StdEncoding.DecodeString(nonce)
	if err != nil || len(raw) != 32 {
		return false
	}
	return base64.StdEncoding.EncodeToString(raw) == nonce
}

func validReleaseUploadRejectReason(reason string) bool {
	switch reason {
	case "unsupported", "not-paired", "controller", "key-mismatch", "product-mismatch",
		"role-mismatch", "expired", "replay", "policy-denied", "signature-invalid":
		return true
	default:
		return false
	}
}

// validP2PSignalWindow 与普通 P2P 的时间限制保持一致；release-upload 能力上限同为 30 秒。
func validP2PSignalWindow(issuedAt, expiresAt int64, now time.Time) bool {
	issued := time.UnixMilli(issuedAt)
	expires := time.UnixMilli(expiresAt)
	if issuedAt <= 0 || expiresAt <= 0 {
		return false
	}
	return !issued.After(now.Add(5*time.Second)) &&
		now.Sub(issued) <= p2pSignalTTL &&
		!expires.Before(now) &&
		!expires.Before(issued) &&
		expires.Sub(issued) <= p2pSignalTTL
}

func releaseUploadCapabilityMessage(msg envelope) map[string]any {
	forwarded := map[string]any{
		"type": "release-upload-capability", "version": msg.Version, "purpose": msg.Purpose,
		"requestId": msg.RequestID, "sourceDeviceId": msg.SourceID, "targetDeviceId": msg.TargetID,
		"role": msg.Role, "relayProductId": msg.RelayProductID, "applicationProductId": msg.ApplicationProductID,
		"nonce": msg.Nonce, "issuedAt": msg.IssuedAt, "expiresAt": msg.ExpiresAt,
		"kind": msg.SignalKind, "signature": msg.Signature,
	}
	if msg.SignalKind == "reject" {
		forwarded["reason"] = msg.Reason
	}
	return forwarded
}

func releaseUploadSignalMessage(msg envelope) map[string]any {
	return map[string]any{
		"type": "release-upload-signal", "transcriptVersion": msg.TranscriptVersion, "purpose": msg.Purpose,
		"sourceDeviceId": msg.SourceID, "targetDeviceId": msg.TargetID, "role": msg.Role,
		"relayProductId": msg.RelayProductID, "applicationProductId": msg.ApplicationProductID,
		"negotiationId": msg.NegotiationID, "nonce": msg.Nonce, "kind": msg.SignalKind,
		"sequence": msg.Sequence, "issuedAt": msg.IssuedAt, "expiresAt": msg.ExpiresAt,
		"payload": msg.SignalPayload, "signature": msg.Signature,
	}
}

// releaseUploadCapabilityCurrentLocked：capability 必须仍由创建它的两条连接代次持有。
func (s *server) releaseUploadCapabilityCurrentLocked(cap *releaseUploadCapability) bool {
	if cap == nil || cap.source == nil || cap.target == nil {
		return false
	}
	return s.online[onlineKey(cap.source.id, cap.source.role)] == cap.source &&
		s.online[onlineKey(cap.target.id, cap.target.role)] == cap.target
}

func (s *server) releaseUploadCapabilityMatchesResponseLocked(cap *releaseUploadCapability, dev *device, msg envelope, now time.Time) bool {
	if cap.requestID != msg.RequestID || cap.nonce != msg.Nonce ||
		cap.relayProductID != msg.RelayProductID || cap.applicationProductID != msg.ApplicationProductID {
		return false
	}
	if !cap.expiresAt.Equal(time.UnixMilli(msg.ExpiresAt)) || cap.expiresAt.Before(now) {
		return false
	}
	if cap.target != dev || msg.Role != "main" || msg.SourceID != wireID(cap.target.id) || msg.TargetID != wireID(cap.source.id) {
		return false
	}
	return true
}

// handleReleaseUploadCapability 处理 release-upload 的 request/ack/reject：
// relay 只核验认证连接身份、签名、配对、时效、方向与回放，转发原签名 envelope，
// 不解析应用层产品授权；请求/响应关联状态只存在于内存并按 30 秒 TTL 清理。
func (s *server) handleReleaseUploadCapability(dev *device, msg envelope, now time.Time) {
	requestID := msg.RequestID
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.online[onlineKey(dev.id, dev.role)] != dev {
		s.sendError(dev, "AUTH_FAILED", "connection is no longer current", requestID)
		return
	}
	if msg.Version != releaseUploadCapabilityVersion || msg.Purpose != releaseUploadPurpose {
		s.sendError(dev, "PROTOCOL", "invalid release-upload capability", requestID)
		return
	}
	if msg.SourceID != wireID(dev.id) {
		s.sendError(dev, "AUTH_FAILED", "release-upload capability source device mismatch", requestID)
		return
	}
	if !validP2PNegotiationID(msg.RequestID) || !validWireID(msg.TargetID) || msg.TargetID == wireID(dev.id) ||
		(dev.role != "main" && dev.role != "host") || msg.Role != dev.role {
		s.sendError(dev, "PROTOCOL", "invalid release-upload capability fields", requestID)
		return
	}
	if !validReleaseUploadProductID(msg.RelayProductID) || !validReleaseUploadProductID(msg.ApplicationProductID) ||
		msg.RelayProductID != dev.productName() {
		s.sendError(dev, "PROTOCOL", "invalid release-upload capability product", requestID)
		return
	}
	if !validReleaseUploadNonce(msg.Nonce) {
		s.sendError(dev, "PROTOCOL", "invalid release-upload capability nonce", requestID)
		return
	}
	kind := msg.SignalKind
	if kind != "request" && kind != "ack" && kind != "reject" {
		s.sendError(dev, "PROTOCOL", "invalid release-upload capability kind", requestID)
		return
	}
	if (kind == "request" && dev.role != "host") || (kind != "request" && dev.role != "main") {
		s.sendError(dev, "PROTOCOL", "invalid release-upload capability direction", requestID)
		return
	}
	if (kind == "reject" && !validReleaseUploadRejectReason(msg.Reason)) || (kind != "reject" && msg.Reason != "") {
		s.sendError(dev, "PROTOCOL", "invalid release-upload capability reason", requestID)
		return
	}
	if !validP2PSignalWindow(msg.IssuedAt, msg.ExpiresAt, now) {
		s.sendError(dev, "PROTOCOL", "expired release-upload capability", requestID)
		return
	}
	signedPayload := releaseUploadCapabilitySigningPayload(msg.RequestID, msg.SourceID, msg.TargetID, msg.Role,
		msg.RelayProductID, msg.ApplicationProductID, msg.Purpose, msg.Nonce, msg.IssuedAt, msg.ExpiresAt, kind, msg.Reason)
	stored, ok := s.state.Devices[dev.id]
	pub, keyOK := parseEd25519(stored.PublicKey)
	if !ok || !keyOK || !verify(pub, signedPayload, msg.Signature) {
		s.sendError(dev, "AUTH_FAILED", "invalid release-upload capability signature", requestID)
		return
	}
	target := scopeID(dev.productName(), msg.TargetID)
	if !s.isPaired(dev.id, target) {
		s.sendError(dev, "NOT_PAIRED", "devices are not paired", requestID)
		return
	}
	if !s.allowP2PSignalRateLocked(dev, now, requestID) {
		return
	}
	if s.usedP2PSignals == nil {
		s.usedP2PSignals = map[string]time.Time{}
	}
	if s.releaseUploadCaps == nil {
		s.releaseUploadCaps = map[string]*releaseUploadCapability{}
	}
	pair := pairKey(dev.id, target)
	cap := s.releaseUploadCaps[pair]
	if cap != nil && (cap.expiresAt.Before(now) || !s.releaseUploadCapabilityCurrentLocked(cap)) {
		delete(s.releaseUploadCaps, pair)
		cap = nil
	}

	switch kind {
	case "request":
		targetDev := s.mainOf(target)
		if targetDev == nil {
			s.sendError(dev, "TARGET_OFFLINE", "target device is offline", requestID)
			return
		}
		replayKey := "release-upload-capability|" + dev.id + "|" + msg.RequestID + "|request|" + msg.Nonce
		if _, duplicate := s.usedP2PSignals[replayKey]; duplicate {
			s.sendError(dev, "PROTOCOL", "replayed release-upload capability", requestID)
			return
		}
		if cap != nil {
			s.sendError(dev, "PROTOCOL", "release-upload capability already active", requestID)
			return
		}
		s.usedP2PSignals[replayKey] = time.UnixMilli(msg.ExpiresAt)
		dev.p2pSignalCount++
		s.releaseUploadCaps[pair] = &releaseUploadCapability{
			requestID: msg.RequestID, nonce: msg.Nonce,
			relayProductID: msg.RelayProductID, applicationProductID: msg.ApplicationProductID,
			expiresAt: time.UnixMilli(msg.ExpiresAt), source: dev, target: targetDev,
		}
		send(targetDev.conn, releaseUploadCapabilityMessage(msg))
	case "ack", "reject":
		if cap == nil {
			s.sendError(dev, "PROTOCOL", "unknown or expired release-upload capability", requestID)
			return
		}
		if !s.releaseUploadCapabilityMatchesResponseLocked(cap, dev, msg, now) {
			s.sendError(dev, "PROTOCOL", "release-upload capability response mismatch", requestID)
			return
		}
		if cap.accepted {
			s.sendError(dev, "PROTOCOL", "release-upload capability already accepted", requestID)
			return
		}
		replayKey := "release-upload-capability|" + dev.id + "|" + msg.RequestID + "|" + kind + "|" + msg.Nonce
		if _, duplicate := s.usedP2PSignals[replayKey]; duplicate {
			s.sendError(dev, "PROTOCOL", "replayed release-upload capability", requestID)
			return
		}
		s.usedP2PSignals[replayKey] = time.UnixMilli(msg.ExpiresAt)
		dev.p2pSignalCount++
		if kind == "ack" {
			cap.accepted = true
		} else {
			delete(s.releaseUploadCaps, pair)
		}
		send(cap.source.conn, releaseUploadCapabilityMessage(msg))
	}
}

// handleReleaseUploadSignal 只转发与已接受 capability 同对端、同连接代次、同 nonce 的信令；
// 首次 init 绑定唯一 negotiationId，之后同一 capability 不接受另一个协商。
func (s *server) handleReleaseUploadSignal(dev *device, msg envelope, now time.Time) {
	negotiationID := msg.NegotiationID
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.online[onlineKey(dev.id, dev.role)] != dev {
		s.sendError(dev, "AUTH_FAILED", "connection is no longer current", negotiationID)
		return
	}
	if msg.TranscriptVersion != releaseUploadSignalTranscriptVersion || msg.Purpose != releaseUploadPurpose {
		s.sendError(dev, "PROTOCOL", "invalid release-upload signal", negotiationID)
		return
	}
	if msg.SourceID != wireID(dev.id) {
		s.sendError(dev, "AUTH_FAILED", "release-upload signal source device mismatch", negotiationID)
		return
	}
	if !validWireID(msg.TargetID) || msg.TargetID == wireID(dev.id) || !validP2PNegotiationID(msg.NegotiationID) ||
		(dev.role != "main" && dev.role != "host") || msg.Role != dev.role {
		s.sendError(dev, "PROTOCOL", "invalid release-upload signal fields", negotiationID)
		return
	}
	if !validReleaseUploadProductID(msg.RelayProductID) || !validReleaseUploadProductID(msg.ApplicationProductID) ||
		msg.RelayProductID != dev.productName() {
		s.sendError(dev, "PROTOCOL", "invalid release-upload signal product", negotiationID)
		return
	}
	if !validReleaseUploadNonce(msg.Nonce) {
		s.sendError(dev, "PROTOCOL", "invalid release-upload signal nonce", negotiationID)
		return
	}
	if (dev.role == "host" && msg.SignalKind == "accept") || (dev.role == "main" && msg.SignalKind == "init") {
		s.sendError(dev, "PROTOCOL", "invalid release-upload signal direction", negotiationID)
		return
	}
	if msg.SignalKind != "init" && msg.SignalKind != "accept" && msg.SignalKind != "data" && msg.SignalKind != "cancel" {
		s.sendError(dev, "PROTOCOL", "invalid release-upload signal kind", negotiationID)
		return
	}
	if !validP2PSignalWindow(msg.IssuedAt, msg.ExpiresAt, now) {
		s.sendError(dev, "PROTOCOL", "expired release-upload signal", negotiationID)
		return
	}
	payload, err := base64.StdEncoding.DecodeString(msg.SignalPayload)
	if err != nil || len(payload) == 0 || len(payload) > maxP2PSignalPayload {
		s.sendError(dev, "PROTOCOL", "invalid release-upload signal payload", negotiationID)
		return
	}
	signedPayload := releaseUploadSignalSigningPayload(msg.SourceID, msg.TargetID, msg.Role, msg.RelayProductID,
		msg.ApplicationProductID, msg.Purpose, msg.NegotiationID, msg.Nonce, msg.SignalKind, msg.Sequence,
		msg.IssuedAt, msg.ExpiresAt, msg.SignalPayload)
	stored, ok := s.state.Devices[dev.id]
	pub, keyOK := parseEd25519(stored.PublicKey)
	if !ok || !keyOK || !verify(pub, signedPayload, msg.Signature) {
		s.sendError(dev, "AUTH_FAILED", "invalid release-upload signal signature", negotiationID)
		return
	}
	target := scopeID(dev.productName(), msg.TargetID)
	if !s.isPaired(dev.id, target) {
		s.sendError(dev, "NOT_PAIRED", "devices are not paired", negotiationID)
		return
	}
	targetRole := "main"
	if dev.role == "main" {
		targetRole = "host"
	}
	if s.online[onlineKey(target, targetRole)] == nil {
		s.sendError(dev, "TARGET_OFFLINE", "P2P peer role is offline", negotiationID)
		return
	}
	if !s.allowP2PSignalRateLocked(dev, now, negotiationID) {
		return
	}
	pair := pairKey(dev.id, target)
	cap := s.releaseUploadCaps[pair]
	if cap != nil && (cap.expiresAt.Before(now) || !s.releaseUploadCapabilityCurrentLocked(cap)) {
		delete(s.releaseUploadCaps, pair)
		cap = nil
	}
	if cap == nil || !cap.accepted {
		s.sendError(dev, "PROTOCOL", "release-upload capability not accepted", negotiationID)
		return
	}
	if cap.nonce != msg.Nonce || cap.relayProductID != msg.RelayProductID || cap.applicationProductID != msg.ApplicationProductID ||
		(dev == cap.source && (dev.role != "host" || msg.TargetID != wireID(cap.target.id))) ||
		(dev == cap.target && (dev.role != "main" || msg.TargetID != wireID(cap.source.id))) ||
		(dev != cap.source && dev != cap.target) {
		s.sendError(dev, "PROTOCOL", "release-upload signal does not match capability", negotiationID)
		return
	}
	if cap.negotiationID == "" {
		if msg.SignalKind != "init" || dev != cap.source {
			s.sendError(dev, "PROTOCOL", "release-upload negotiation must start with init from host", negotiationID)
			return
		}
		cap.negotiationID = msg.NegotiationID
	} else if cap.negotiationID != msg.NegotiationID {
		s.sendError(dev, "PROTOCOL", "release-upload capability already bound to another negotiation", negotiationID)
		return
	}
	if s.usedP2PSignals == nil {
		s.usedP2PSignals = map[string]time.Time{}
	}
	replayKey := "release-upload-signal|" + dev.id + "|" + msg.Nonce + "|" + msg.NegotiationID + "|" + fmt.Sprint(msg.Sequence)
	if _, duplicate := s.usedP2PSignals[replayKey]; duplicate {
		s.sendError(dev, "PROTOCOL", "replayed release-upload signal", negotiationID)
		return
	}
	s.usedP2PSignals[replayKey] = time.UnixMilli(msg.ExpiresAt)
	dev.p2pSignalCount++
	peer := cap.target
	if dev == cap.target {
		peer = cap.source
	}
	send(peer.conn, releaseUploadSignalMessage(msg))
}

func (s *server) saveLocked() {
	tmp := s.statePath + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		log.Printf("state write open failed: %v", err)
		return
	}
	if err := json.NewEncoder(f).Encode(s.state); err != nil {
		log.Printf("state write failed: %v", err)
	}
	f.Close()
	if err := os.Rename(tmp, s.statePath); err != nil {
		log.Printf("state rename failed: %v", err)
	}
}

// pruneExpired：清理带过期时间的临时状态。由 main 的周期任务调用；抽成方法以便测试。
func (s *server) pruneExpired(now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, req := range s.pairReqs {
		if req.ExpiresAt.Before(now) {
			delete(s.pairReqs, id)
		}
	}
	for code, entry := range s.pairCodes {
		if entry.ExpiresAt.Before(now) {
			delete(s.pairCodes, code)
		}
	}
	for key, expiresAt := range s.usedNonces {
		if expiresAt.Before(now) {
			delete(s.usedNonces, key)
		}
	}
	for key, expiresAt := range s.usedP2PSignals {
		if expiresAt.Before(now) {
			delete(s.usedP2PSignals, key)
		}
	}
	for key, cap := range s.releaseUploadCaps {
		if cap.expiresAt.Before(now) {
			delete(s.releaseUploadCaps, key)
		}
	}
}

func loadState(path string) state {
	st := state{Devices: map[string]storedDevice{}, Pairs: map[string]bool{}, RelayCodes: map[string]string{}}
	raw, err := os.ReadFile(path)
	if err != nil {
		return st
	}
	var loaded state
	if json.Unmarshal(raw, &loaded) != nil {
		log.Printf("state file unreadable, starting empty: %s", path)
		return st
	}
	if loaded.Devices != nil {
		st.Devices = loaded.Devices
	}
	if loaded.Pairs != nil {
		st.Pairs = loaded.Pairs
	}
	if loaded.RelayCodes != nil {
		st.RelayCodes = loaded.RelayCodes
	}
	if st.RelayCodes == nil {
		st.RelayCodes = map[string]string{}
	}
	return st
}

// ---------------------------------------------------------------------------
// WebSocket（RFC 6455 服务端最小实现：文本帧 + ping/pong + close）
// ---------------------------------------------------------------------------

type wsConn struct {
	net.Conn
	rw  io.ReadWriter
	mu  sync.Mutex
	seq int
}

func (c *wsConn) writeFrame(opcode byte, payload []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.seq++
	header := []byte{0x80 | opcode}
	n := len(payload)
	switch {
	case n < 126:
		header = append(header, byte(n))
	case n <= 0xFFFF:
		header = append(header, 126, byte(n>>8), byte(n))
	default:
		header = append(header, 127)
		var len8 [8]byte
		binary.BigEndian.PutUint64(len8[:], uint64(n))
		header = append(header, len8[:]...)
	}
	if _, err := c.rw.Write(header); err != nil {
		return err
	}
	if _, err := c.rw.Write(payload); err != nil {
		return err
	}
	// rw 是握手时劫持来的带缓冲读写器：不刷新的话小帧会一直留在缓冲区里发不出去。
	if flusher, ok := c.rw.(interface{ Flush() error }); ok {
		return flusher.Flush()
	}
	return nil
}

func (c *wsConn) writeText(payload []byte) error { return c.writeFrame(0x1, payload) }

func (c *wsConn) readMessage() (opcode byte, data []byte, err error) {
	var message []byte
	for {
		var header [2]byte
		if _, err = io.ReadFull(c.rw, header[:]); err != nil {
			return
		}
		fin := header[0]&0x80 != 0
		opcode = header[0] & 0x0F
		masked := header[1]&0x80 != 0
		length := uint64(header[1] & 0x7F)
		switch length {
		case 126:
			var ext [2]byte
			if _, err = io.ReadFull(c.rw, ext[:]); err != nil {
				return
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err = io.ReadFull(c.rw, ext[:]); err != nil {
				return
			}
			length = binary.BigEndian.Uint64(ext[:])
		}
		if length > maxMessageBytes {
			err = errors.New("frame too large")
			return
		}
		var maskKey [4]byte
		if masked {
			if _, err = io.ReadFull(c.rw, maskKey[:]); err != nil {
				return
			}
		}
		payload := make([]byte, length)
		if _, err = io.ReadFull(c.rw, payload); err != nil {
			return
		}
		if masked {
			for i := range payload {
				payload[i] ^= maskKey[i%4]
			}
		}
		switch opcode {
		case 0x8: // close
			_ = c.writeFrame(0x8, nil)
			err = io.EOF
			return
		case 0x9: // ping
			_ = c.writeFrame(0xA, payload)
			continue
		case 0xA: // pong
			continue
		}
		message = append(message, payload...)
		if len(message) > maxMessageBytes {
			err = errors.New("message too large")
			return
		}
		if fin {
			return opcode, message, nil
		}
	}
}

func wsUpgrade(w http.ResponseWriter, r *http.Request) (*wsConn, bool) {
	if r.Method != http.MethodGet || !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		http.Error(w, "websocket required", http.StatusUpgradeRequired)
		return nil, false
	}
	key := r.Header.Get("Sec-WebSocket-Key")
	if key == "" {
		http.Error(w, "missing key", http.StatusBadRequest)
		return nil, false
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijack unsupported", http.StatusInternalServerError)
		return nil, false
	}
	h := sha1.New()
	io.WriteString(h, key+wsGUID)
	accept := base64.StdEncoding.EncodeToString(h.Sum(nil))
	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, false
	}
	fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
	rw.Flush()
	return &wsConn{Conn: conn, rw: rw}, true
}

func send(conn *wsConn, value any) {
	raw, err := json.Marshal(value)
	if err != nil {
		return
	}
	if err := conn.writeText(raw); err != nil {
		conn.Close()
	}
}

// ---------------------------------------------------------------------------
// 协议
// ---------------------------------------------------------------------------

type authMsg struct {
	Type     string `json:"type"`
	DeviceID string `json:"deviceId"`
	Role     string `json:"role"`
	Nonce    string `json:"nonce"`
	// Product：所属产品，缺省 zcode。带产品的 auth 用 v2 签名载荷（见 authSigningPayload）。
	Product   string `json:"product,omitempty"`
	Timestamp int64  `json:"timestamp"`
	Signature string `json:"signature"`
	Device    *struct {
		DisplayName string `json:"displayName"`
		Platform    string `json:"platform"`
		AppVersion  string `json:"appVersion"`
		PublicKey   string `json:"publicKey"`
	} `json:"device"`
}

type requester struct {
	DeviceID    string `json:"deviceId"`
	DisplayName string `json:"displayName"`
	Platform    string `json:"platform"`
	AppVersion  string `json:"appVersion"`
	PublicKey   string `json:"publicKey"`
	ClientRole  string `json:"clientRole,omitempty"`
}

// pairingSigningPayload keeps legacy desktop bytes stable and binds controller role to v2.
func pairingSigningPayload(req requester) (string, bool) {
	version := "zcode-paired-pair/v1"
	if req.ClientRole != "" {
		if req.ClientRole != "controller" {
			return "", false
		}
		version = "zcode-paired-pair/v2"
	} else if req.Platform == "android" {
		return "", false
	}
	payload := version + "\n" + req.DeviceID + "\n" + req.DisplayName + "\n" + req.Platform + "\n" + req.AppVersion + "\n" + req.PublicKey
	if req.ClientRole == "controller" {
		payload += "\ncontroller"
	}
	return payload, true
}

type pairRequestMsg struct {
	Type      string `json:"type"`
	RequestID string `json:"requestId"`
	Code      string `json:"code"`
	// 原样转发给目标设备；服务端只读取下面的字段做验签，不重排、不改写。
	Request json.RawMessage `json:"request"`
}

type pairRequestInner struct {
	PairRequestID string    `json:"pairRequestId"`
	Requester     requester `json:"requester"`
	RequestedAt   int64     `json:"requestedAt"`
	Signature     string    `json:"signature"`
}

type envelope struct {
	Type          string          `json:"type"`
	RequestID     string          `json:"requestId"`
	Persistent    bool            `json:"persistent"`
	PairRequestID string          `json:"pairRequestId"`
	Accept        bool            `json:"accept"`
	Device        json.RawMessage `json:"device"`
	StreamID      string          `json:"streamId"`
	SourceID      string          `json:"sourceDeviceId"`
	TargetID      string          `json:"targetDeviceId"`
	Data          string          `json:"data"`
	Version       int             `json:"version"`
	NegotiationID string          `json:"negotiationId"`
	Sequence      int             `json:"sequence"`
	IssuedAt      int64           `json:"issuedAt"`
	ExpiresAt     int64           `json:"expiresAt"`
	SignalKind    string          `json:"kind"`
	SignalPayload string          `json:"payload"`
	Signature     string          `json:"signature"`
	// release-upload 能力/信令 envelope 字段；普通消息不读取这些字段。
	TranscriptVersion    int    `json:"transcriptVersion"`
	Purpose              string `json:"purpose"`
	Role                 string `json:"role"`
	RelayProductID       string `json:"relayProductId"`
	ApplicationProductID string `json:"applicationProductId"`
	Nonce                string `json:"nonce"`
	Reason               string `json:"reason"`
}

// pairResult 只带 pairRequestId：配对结果靠它关联，requestId 只用于发起当次的错误回报。
func pairResult(pairRequestID, outcome string, peer json.RawMessage) map[string]any {
	result := map[string]any{"type": "pair-result", "pairRequestId": pairRequestID, "outcome": outcome}
	if len(peer) > 0 {
		result["peer"] = peer
	}
	return result
}

func relayError(code, message, requestID string) map[string]any {
	return map[string]any{"type": "error", "error": map[string]any{"code": code, "message": message, "requestId": requestID}}
}

func parseEd25519(spkiBase64 string) (ed25519.PublicKey, bool) {
	der, err := base64.StdEncoding.DecodeString(spkiBase64)
	if err != nil || len(der) != 44 {
		return nil, false
	}
	// SPKI（Ed25519，共 44 字节）：SEQUENCE(30 2a) { SEQUENCE(30 05 06 03 2b 65 70) , BIT STRING(03 21 00 | 32 字节公钥) }
	validPrefix := []byte{0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00}
	if !bytes.Equal(der[:12], validPrefix) {
		return nil, false
	}
	return ed25519.PublicKey(der[12:]), true
}

func verify(pub ed25519.PublicKey, message, sigBase64 string) bool {
	sig, err := base64.StdEncoding.DecodeString(sigBase64)
	if err != nil {
		return false
	}
	return len(pub) == ed25519.PublicKeySize && ed25519.Verify(pub, []byte(message), sig)
}

func newPairCode() string {
	// 每个字符取一个随机字节的低 5 位：256 能被 32 整除，分布均匀；25 字符共 125 bit 熵。
	raw := make([]byte, 25)
	if _, err := rand.Read(raw); err != nil {
		log.Fatalf("pair code entropy unavailable: %v", err)
	}
	groups := make([]string, 5)
	for i := range groups {
		g := make([]byte, 5)
		for j := range g {
			g[j] = pairCodeAlphabet[int(raw[i*5+j]&0x1F)]
		}
		groups[i] = string(g)
	}
	return strings.Join(groups, "-")
}

func (s *server) sendError(dev *device, code, message, requestID string) {
	send(dev.conn, relayError(code, message, requestID))
}

// notifyPresenceLocked 向 a 的已配对对端通报 a 的在线状态；a 为作用域 ID，调用方持锁。
func (s *server) notifyPresenceLocked(a string, online bool) {
	for key := range s.state.Pairs {
		parts := strings.SplitN(key, "|", 2)
		if len(parts) != 2 {
			continue
		}
		var peerID string
		if parts[0] == a {
			peerID = parts[1]
		} else if parts[1] == a {
			peerID = parts[0]
		} else {
			continue
		}
		if peer := s.mainOf(peerID); peer != nil && peerID != a {
			send(peer.conn, map[string]any{"type": "presence", "deviceId": wireID(a), "online": online})
		}
	}
}

func (s *server) handleAuth(dev *device, msg authMsg) error {
	if dev.id != "" {
		return errors.New("already authenticated")
	}
	now := time.Now().UnixMilli()
	if msg.Timestamp <= 0 || now-msg.Timestamp > authWindow.Milliseconds() || msg.Timestamp-now > authWindow.Milliseconds() {
		return errors.New("auth timestamp outside window")
	}
	if msg.Role != "main" && msg.Role != "host" {
		return errors.New("auth role invalid")
	}
	product := msg.Product
	if product == "" {
		product = defaultProduct
	}
	if !validProductName(product) || !s.productAllowed(product) {
		return errors.New("auth product not allowed")
	}
	if !validWireID(msg.DeviceID) {
		return errors.New("auth device id invalid")
	}
	if product != defaultProduct && !validHexID(msg.DeviceID) {
		return errors.New("auth device id invalid")
	}
	id := scopeID(product, msg.DeviceID)
	payload := authSigningPayload(product, msg.DeviceID, msg.Nonce, msg.Timestamp)
	s.mu.Lock()
	defer s.mu.Unlock()
	stored, known := s.state.Devices[id]
	// 非缺省产品首次登记：设备 ID 必须是登记公钥的摘要，防止用别人的 ID 配自己的钥匙注册。
	if !known && product != defaultProduct && msg.Device != nil && deviceIDFromSPKI(msg.Device.PublicKey) != msg.DeviceID {
		return errors.New("auth device id does not match public key")
	}
	publicKey := ""
	if known {
		publicKey = stored.PublicKey
	} else if msg.Device != nil {
		publicKey = msg.Device.PublicKey
	}
	pub, ok := parseEd25519(publicKey)
	if !ok || !verify(pub, payload, msg.Signature) {
		return errors.New("auth failed")
	}
	// 重放检查放在验签之后：未通过验签的请求不消耗 nonce，伪造签名不能让合法 auth 变成「重放」。
	// 按设备而不是按角色记录：同一设备换角色重放同一条 auth 同样无效。过期清理在 main 的周期任务里。
	nonceKey := id + "|" + msg.Nonce
	if _, used := s.usedNonces[nonceKey]; used {
		return errors.New("auth replayed")
	}
	s.usedNonces[nonceKey] = time.Now().Add(authWindow + time.Minute)
	if !known {
		if msg.Device == nil || msg.Device.DisplayName == "" {
			return errors.New("device metadata required for first registration")
		}
		record := storedDevice{
			PublicKey:   msg.Device.PublicKey,
			DisplayName: msg.Device.DisplayName,
			Platform:    msg.Device.Platform,
			AppVersion:  msg.Device.AppVersion,
			Product:     product,
		}
		if product == defaultProduct {
			record.Product = ""
		}
		s.state.Devices[id] = record
		s.saveLocked()
		log.Printf("device registered id=%s name=%q", id, msg.Device.DisplayName)
	} else if msg.Device != nil && msg.Device.DisplayName != "" {
		// 已登记设备只允许更新显示信息；公钥不可经中继替换。
		stored.DisplayName = msg.Device.DisplayName
		stored.Platform = msg.Device.Platform
		stored.AppVersion = msg.Device.AppVersion
		s.state.Devices[id] = stored
		s.saveLocked()
	}
	key := onlineKey(id, msg.Role)
	if previous := s.online[key]; previous != nil && previous.conn != dev.conn {
		// 同一设备同一角色重复上线：旧连接被替换。另一角色的连接不受影响。
		send(previous.conn, relayError("AUTH_FAILED", "superseded by a newer connection", ""))
		previous.conn.Close()
	}
	dev.id = id
	dev.role = msg.Role
	dev.product = product
	dev.stored = s.state.Devices[id]
	s.online[key] = dev
	send(dev.conn, map[string]any{"type": "auth_ack", "deviceId": msg.DeviceID, "serverTs": now})
	for key := range s.state.Pairs {
		parts := strings.SplitN(key, "|", 2)
		if len(parts) == 2 && (parts[0] == id || parts[1] == id) {
			peerID := parts[0]
			if peerID == id {
				peerID = parts[1]
			}
			send(dev.conn, map[string]any{"type": "presence", "deviceId": wireID(peerID), "online": s.anyOnline(peerID) && peerID != id})
		}
	}
	s.notifyPresenceLocked(id, true)
	return nil
}

func (s *server) handlePairCodeCreate(dev *device, requestID string, persistent bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if persistent {
		for hash, deviceID := range s.state.RelayCodes {
			if deviceID == dev.id {
				delete(s.state.RelayCodes, hash)
			}
		}
		code := newPairCode()
		hash := fmt.Sprintf("%x", sha256.Sum256([]byte(code)))
		s.state.RelayCodes[hash] = dev.id
		s.saveLocked()
		send(dev.conn, map[string]any{"type": "pair-code", "requestId": requestID, "code": code, "expiresAt": int64(1<<53 - 1)})
		return
	}
	// 同一设备同时只保留一个有效码。
	for code, entry := range s.pairCodes {
		if entry.DeviceID == dev.id || entry.ExpiresAt.Before(time.Now()) {
			delete(s.pairCodes, code)
		}
	}
	code := &pairCode{Code: newPairCode(), DeviceID: dev.id, ExpiresAt: time.Now().Add(pairCodeTTL)}
	s.pairCodes[code.Code] = code
	send(dev.conn, map[string]any{"type": "pair-code", "requestId": requestID, "code": code.Code, "expiresAt": code.ExpiresAt.UnixMilli()})
}

func (s *server) handlePairRequest(dev *device, msg pairRequestMsg, requestID string) {
	if time.Now().Before(dev.pairWin) {
		dev.pairReq++
	} else {
		dev.pairWin, dev.pairReq = time.Now().Add(time.Minute), 1
	}
	if dev.pairReq > pairRequestsPerMinute {
		s.sendError(dev, "RATE_LIMITED", "too many pairing requests", requestID)
		return
	}
	var inner pairRequestInner
	if json.Unmarshal(msg.Request, &inner) != nil || !validWireID(inner.PairRequestID) {
		s.sendError(dev, "PROTOCOL", "malformed pair-request", msg.RequestID)
		return
	}
	req := inner.Requester
	pub, ok := parseEd25519(req.PublicKey)
	payload, roleValid := pairingSigningPayload(req)
	if !roleValid {
		// 未声明角色的旧手机无法建立可限制的身份；要求升级后重新配对。
		s.sendError(dev, "AUTH_FAILED", "mobile pairing requires a signed controller role", msg.RequestID)
		return
	}
	// 配对申请的签名载荷用的是线上裸设备 ID。
	if !ok || !verify(pub, payload, inner.Signature) || req.DeviceID != wireID(dev.id) {
		s.sendError(dev, "AUTH_FAILED", "pairing request signature invalid", msg.RequestID)
		return
	}
	s.mu.Lock()
	entry, valid := s.pairCodes[msg.Code]
	targetID := ""
	persistent := false
	if valid && !entry.ExpiresAt.Before(time.Now()) {
		targetID = entry.DeviceID
	}
	if targetID == "" {
		hash := fmt.Sprintf("%x", sha256.Sum256([]byte(msg.Code)))
		targetID = s.state.RelayCodes[hash]
		persistent = targetID != ""
	}
	// 邀请码属于某个产品的命名空间：别的产品的设备拿到码也不能跨产品配对，码本身不受影响。
	if targetID != "" && productOf(targetID) != dev.productName() {
		s.mu.Unlock()
		s.sendError(dev, "PAIR_CODE_INVALID", "pairing code is invalid or expired", requestID)
		return
	}
	if targetID == "" {
		delete(s.pairCodes, msg.Code)
		s.mu.Unlock()
		s.sendError(dev, "PAIR_CODE_INVALID", "pairing code is invalid or expired", requestID)
		return
	}
	target, online := s.mainOf(targetID), s.mainOf(targetID) != nil
	if !online || targetID == dev.id {
		s.mu.Unlock()
		s.sendError(dev, "TARGET_OFFLINE", "target device is offline", requestID)
		return
	}
	if !persistent {
		delete(s.pairCodes, msg.Code) // legacy short codes remain one-use
	}
	// pairRequestId 由客户端自选：内存表按产品隔离键，别的产品用同一个值不会顶掉这条申请。
	s.pairReqs[scopeID(dev.productName(), inner.PairRequestID)] = &pairRequest{
		ID: inner.PairRequestID, From: dev.id, FromRole: dev.role, To: targetID,
		Request:   append(json.RawMessage(nil), msg.Request...),
		ExpiresAt: time.Now().Add(pairRequestTTL),
	}
	s.mu.Unlock()
	send(target.conn, map[string]any{"type": "pair-incoming", "pairRequestId": inner.PairRequestID, "request": msg.Request})
	send(dev.conn, map[string]any{"type": "pair-result", "requestId": requestID, "pairRequestId": inner.PairRequestID, "outcome": "delivered"})
}

func (s *server) handlePairResolve(dev *device, pairRequestID string, accept bool, deviceRecord json.RawMessage) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := scopeID(dev.productName(), pairRequestID)
	req := s.pairReqs[key]
	if req == nil || req.To != dev.id || req.ExpiresAt.Before(time.Now()) {
		s.sendError(dev, "PAIR_CODE_EXPIRED", "pairing request is unknown or expired", pairRequestID)
		return
	}
	delete(s.pairReqs, key)
	requesterDev := s.online[onlineKey(req.From, req.FromRole)]
	if !accept {
		if requesterDev != nil {
			send(requesterDev.conn, pairResult(pairRequestID, "rejected", nil))
		}
		return
	}
	if len(deviceRecord) == 0 {
		s.sendError(dev, "PROTOCOL", "device record required to accept", pairRequestID)
		return
	}
	s.state.Pairs[pairKey(req.From, req.To)] = true
	s.saveLocked()
	log.Printf("pair established %s <-> %s", req.From, req.To)
	if requesterDev != nil {
		send(requesterDev.conn, pairResult(pairRequestID, "accepted", deviceRecord))
	}
}

func (s *server) handleStreamOpen(dev *device, streamID, targetID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// 旧连接可能在被替换后仍有在途消息；不能给它建立属于新在线代际的流。
	if s.online[onlineKey(dev.id, dev.role)] != dev {
		s.sendError(dev, "AUTH_FAILED", "connection is no longer current", streamID)
		return
	}
	// 目标按发起方自己的产品落作用域：寻址不到别的产品的设备。
	if !validWireID(targetID) {
		s.sendError(dev, "PROTOCOL", "invalid target device id", streamID)
		return
	}
	target := scopeID(dev.productName(), targetID)
	if !s.isPaired(dev.id, target) {
		s.sendError(dev, "NOT_PAIRED", "devices are not paired", streamID)
		return
	}
	targetDev, online := s.mainOf(target), s.mainOf(target) != nil
	if !online {
		s.sendError(dev, "TARGET_OFFLINE", "target device is offline", streamID)
		return
	}
	if !validWireID(streamID) {
		s.sendError(dev, "PROTOCOL", "invalid stream id", streamID)
		return
	}
	// streamId 由客户端自选：内存表按产品隔离键，别的产品用同一个值互不干扰。
	key := scopeID(dev.productName(), streamID)
	if _, exists := s.streams[key]; exists {
		s.sendError(dev, "PROTOCOL", "stream id already in use", streamID)
		return
	}
	s.streams[key] = &stream{ID: streamID, A: dev, B: targetDev}
	send(targetDev.conn, map[string]any{"type": "stream-open", "streamId": streamID, "sourceDeviceId": wireID(dev.id)})
}

func (s *server) handleStreamFrame(dev *device, streamID, data string) {
	if len(data) > base64.StdEncoding.EncodedLen(maxStreamChunkBytes) {
		s.sendError(dev, "PROTOCOL", "stream chunk too large", streamID)
		return
	}
	s.mu.Lock()
	st := s.streams[scopeID(dev.productName(), streamID)]
	if st == nil {
		s.mu.Unlock()
		return
	}
	peer := s.streamPeer(st, dev)
	s.mu.Unlock()
	if peer != nil {
		send(peer.conn, map[string]any{"type": "stream-frame", "streamId": streamID, "data": data})
	}
}

func (s *server) handleStreamClose(dev *device, streamID string) {
	key := scopeID(dev.productName(), streamID)
	s.mu.Lock()
	st := s.streams[key]
	if st == nil {
		s.mu.Unlock()
		return
	}
	peer := s.streamPeer(st, dev)
	if peer == nil {
		s.mu.Unlock()
		return
	}
	delete(s.streams, key)
	s.mu.Unlock()
	if peer != nil {
		send(peer.conn, map[string]any{"type": "stream-close", "streamId": streamID})
	}
}

// handleRevoke：一端撤销配对。中继删除配对关系、关掉两端之间的流，并通知对方。
func (s *server) handleRevoke(dev *device, targetID string) {
	if !validWireID(targetID) {
		return
	}
	s.mu.Lock()
	targetID = scopeID(dev.productName(), targetID)
	key := pairKey(dev.id, targetID)
	delete(s.pairClaims, claimKey(dev.id, targetID))
	delete(s.pairClaims, claimKey(targetID, dev.id))
	// 配对关系撤销后，release-upload 能力/协商随之失效。
	delete(s.releaseUploadCaps, key)
	_, wasPaired := s.state.Pairs[key]
	if wasPaired {
		delete(s.state.Pairs, key)
		s.saveLocked()
	}
	var closed []*stream
	for id, st := range s.streams {
		if (st.A.id == dev.id && st.B.id == targetID) || (st.A.id == targetID && st.B.id == dev.id) {
			closed = append(closed, st)
			delete(s.streams, id)
		}
	}
	var targets []*device
	for _, role := range []string{"main", "host"} {
		if target := s.online[onlineKey(targetID, role)]; target != nil {
			targets = append(targets, target)
		}
	}
	s.mu.Unlock()
	// 手机只持host角色；先通知所有当前角色撤销，再关闭流，避免把撤销误判为断网重连。
	for _, target := range targets {
		send(target.conn, map[string]any{"type": "revoked", "byDeviceId": wireID(dev.id)})
	}
	for _, st := range closed {
		peer := st.A
		if st.A.id == dev.id {
			peer = st.B
		}
		send(peer.conn, map[string]any{"type": "stream-close", "streamId": st.ID})
	}
	if wasPaired {
		log.Printf("pair revoked %s -> %s", dev.id, targetID)
	}
}

func (s *server) disconnect(dev *device) {
	s.mu.Lock()
	key := onlineKey(dev.id, dev.role)
	owned := dev.id != "" && s.online[key] == dev
	if owned {
		delete(s.online, key)
		for id, req := range s.pairReqs {
			if req.From == dev.id || req.To == dev.id {
				delete(s.pairReqs, id)
			}
		}
		for key := range s.state.Pairs {
			parts := strings.SplitN(key, "|", 2)
			if len(parts) == 2 && (parts[0] == dev.id || parts[1] == dev.id) {
				peerID := parts[0]
				if peerID == dev.id {
					peerID = parts[1]
				}
				if peer := s.mainOf(peerID); peer != nil && !s.anyOnline(dev.id) {
					send(peer.conn, map[string]any{"type": "presence", "deviceId": wireID(dev.id), "online": false})
				}
			}
		}
	}
	var orphans []*stream
	for id, st := range s.streams {
		// 根因：按设备 ID 清理会误关另一角色和新连接的流，引发双端级联重连。
		// 只释放这条连接实际持有的流，旧连接的迟到 disconnect 不得跨代清理。
		if st.A == dev || st.B == dev {
			orphans = append(orphans, st)
			delete(s.streams, id)
		}
	}
	for key, cap := range s.releaseUploadCaps {
		// 能力绑定连接代次：任一端连接断开，这条 capability/协商立即作废。
		if cap.source == dev || cap.target == dev {
			delete(s.releaseUploadCaps, key)
		}
	}
	s.mu.Unlock()
	for _, st := range orphans {
		s.mu.Lock()
		peer := s.streamPeer(st, dev)
		s.mu.Unlock()
		if peer != nil {
			send(peer.conn, map[string]any{"type": "stream-close", "streamId": st.ID})
		}
	}
}

func (s *server) serveWS(w http.ResponseWriter, r *http.Request) {
	conn, ok := wsUpgrade(w, r)
	if !ok {
		return
	}
	dev := &device{conn: conn}
	_ = conn.SetReadDeadline(time.Now().Add(15 * time.Second))
	first := true
	defer func() {
		s.disconnect(dev)
		conn.Close()
	}()
	for {
		opcode, data, err := conn.readMessage()
		if err != nil || opcode != 0x1 {
			return
		}
		var msg envelope
		if json.Unmarshal(data, &msg) != nil {
			send(conn, relayError("PROTOCOL", "malformed message", ""))
			return
		}
		if first {
			first = false
			if msg.Type != "auth" {
				send(conn, relayError("AUTH_FAILED", "first message must be auth", ""))
				return
			}
			var auth authMsg
			if json.Unmarshal(data, &auth) != nil {
				send(conn, relayError("AUTH_FAILED", "malformed auth", ""))
				return
			}
			if err := s.handleAuth(dev, auth); err != nil {
				log.Printf("auth rejected: %v", err)
				send(conn, relayError("AUTH_FAILED", "authentication failed", ""))
				return
			}
			_ = conn.SetReadDeadline(time.Time{})
			continue
		}
		switch msg.Type {
		case "ping":
			var ping struct {
				ClientTs int64 `json:"clientTs"`
			}
			_ = json.Unmarshal(data, &ping)
			send(conn, map[string]any{"type": "pong", "clientTs": ping.ClientTs})
		case "pair-code-create":
			s.handlePairCodeCreate(dev, msg.RequestID, msg.Persistent)
		case "pair-request":
			var pr pairRequestMsg
			if json.Unmarshal(data, &pr) != nil {
				s.sendError(dev, "PROTOCOL", "malformed pair-request", msg.RequestID)
				continue
			}
			s.handlePairRequest(dev, pr, msg.RequestID)
		case "pair-resolve":
			s.handlePairResolve(dev, msg.PairRequestID, msg.Accept, msg.Device)
		case "stream-open":
			s.handleStreamOpen(dev, msg.StreamID, msg.TargetID)
		case "stream-frame":
			s.handleStreamFrame(dev, msg.StreamID, msg.Data)
		case "stream-close":
			s.handleStreamClose(dev, msg.StreamID)
		case "revoke":
			s.handleRevoke(dev, msg.TargetID)
		case "pair-sync":
			s.handlePairSync(dev, msg.TargetID)
		case "p2p-capability":
			s.handleP2PCapability(dev, msg.Version, msg.Signature)
		case "p2p-signal":
			s.handleP2PSignal(dev, msg, time.Now())
		case "release-upload-capability":
			s.handleReleaseUploadCapability(dev, msg, time.Now())
		case "release-upload-signal":
			s.handleReleaseUploadSignal(dev, msg, time.Now())
		default:
			s.sendError(dev, "PROTOCOL", "unknown message type", msg.RequestID)
		}
	}
}

func main() {
	listen := os.Getenv("RELAY_LISTEN")
	if listen == "" {
		listen = "127.0.0.1:48731"
	}
	statePath := os.Getenv("RELAY_STATE_FILE")
	if statePath == "" {
		statePath = "device-relay-state.json"
	}
	// RELAY_PRODUCTS：允许鉴权的产品白名单（逗号分隔）。未设置时只放行缺省产品，与多产品之前的部署一致。
	products := map[string]bool{}
	for _, name := range strings.Split(os.Getenv("RELAY_PRODUCTS"), ",") {
		if name = strings.TrimSpace(name); name != "" {
			products[name] = true
		}
	}
	if len(products) == 0 {
		products[defaultProduct] = true
	}
	s := &server{
		state:          loadState(statePath),
		statePath:      statePath,
		products:       products,
		online:         map[string]*device{},
		pairReqs:       map[string]*pairRequest{},
		pairCodes:      map[string]*pairCode{},
		streams:        map[string]*stream{},
		pairClaims:     map[string]bool{},
		usedNonces:     map[string]time.Time{},
		usedP2PSignals: map[string]time.Time{},
	}
	go func() {
		for range time.Tick(30 * time.Second) {
			s.pruneExpired(time.Now())
		}
	}()
	// P2P NAT traversal is opt-in at deployment time. No UDP socket is opened unless
	// RELAY_STUN_LISTEN is explicitly configured; production firewall changes remain separate.
	if stunListen := strings.TrimSpace(os.Getenv("RELAY_STUN_LISTEN")); stunListen != "" {
		stunConn, err := net.ListenPacket("udp", stunListen)
		if err != nil {
			log.Fatalf("P2P STUN listen failed: %v", err)
		}
		go func() {
			if err := serveSTUN(stunConn); err != nil {
				log.Printf("P2P STUN stopped: %v", err)
			}
		}()
		log.Printf("P2P STUN binding service listening on %s", stunListen)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		s.mu.Lock()
		defer s.mu.Unlock()
		fmt.Fprintf(w, "ok devices=%d online=%d streams=%d\n", len(s.state.Devices), s.onlineCount(), len(s.streams))
	})
	mux.HandleFunc("/v1/ws", s.serveWS)
	log.Printf("paired-device relay listening on %s", listen)
	log.Fatal(http.ListenAndServe(listen, mux))
}
