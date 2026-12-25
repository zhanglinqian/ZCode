package main

import (
	"encoding/binary"
	"net"
	"sync"
	"time"
)

const (
	stunMagicCookie             uint32 = 0x2112A442
	stunBindingRequest          uint16 = 0x0001
	stunBindingSuccess          uint16 = 0x0101
	stunXORMappedAddress        uint16 = 0x0020
	stunHeaderBytes                    = 20
	stunMaxPacketBytes                 = 2048
	stunMaxResponseBytes               = 64
	stunPerSourceInterval              = 50 * time.Millisecond
	stunRateEntryTTL                   = time.Minute
	stunMaxRateEntries                 = 4096
	stunGlobalRequestsPerSecond        = 1000
)

type stunRateLimiter struct {
	mu           sync.Mutex
	last         map[string]time.Time
	globalWindow time.Time
	globalCount  int
}

func newSTUNRateLimiter() *stunRateLimiter {
	return &stunRateLimiter{last: map[string]time.Time{}}
}

// allow applies per-source and global budgets, and caps memory if source addresses are spoofed.
func (l *stunRateLimiter) allow(source string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.globalWindow.IsZero() || now.Sub(l.globalWindow) >= time.Second {
		l.globalWindow = now
		l.globalCount = 0
	}
	if l.globalCount >= stunGlobalRequestsPerSecond {
		return false
	}
	if last, ok := l.last[source]; ok {
		if now.Sub(last) < stunPerSourceInterval {
			return false
		}
	} else if len(l.last) >= stunMaxRateEntries {
		for key, at := range l.last {
			if now.Sub(at) > stunRateEntryTTL {
				delete(l.last, key)
			}
		}
		if len(l.last) >= stunMaxRateEntries {
			return false
		}
	}
	l.last[source] = now
	l.globalCount++
	return true
}

// buildSTUNBindingSuccess supports RFC 8489 Binding requests only. It stores no mapping:
// XOR-MAPPED-ADDRESS is the source observed by this UDP socket for this datagram.
func buildSTUNBindingSuccess(request []byte, source net.Addr) ([]byte, bool) {
	if len(request) < stunHeaderBytes || len(request) > stunMaxPacketBytes || source == nil {
		return nil, false
	}
	messageType := binary.BigEndian.Uint16(request[0:2])
	messageLength := int(binary.BigEndian.Uint16(request[2:4]))
	if messageType != stunBindingRequest || messageLength%4 != 0 || len(request) != stunHeaderBytes+messageLength ||
		binary.BigEndian.Uint32(request[4:8]) != stunMagicCookie || request[0]&0xC0 != 0 {
		return nil, false
	}
	udp, ok := source.(*net.UDPAddr)
	if !ok || udp.Port < 1 || udp.Port > 65535 {
		return nil, false
	}
	ip4 := udp.IP.To4()
	ip6 := udp.IP.To16()
	if ip4 == nil && ip6 == nil {
		return nil, false
	}
	addressLength := 8
	if ip4 == nil {
		addressLength = 20
	}
	attributeLength := 4 + addressLength
	response := make([]byte, stunHeaderBytes+attributeLength)
	binary.BigEndian.PutUint16(response[0:2], stunBindingSuccess)
	binary.BigEndian.PutUint16(response[2:4], uint16(attributeLength))
	binary.BigEndian.PutUint32(response[4:8], stunMagicCookie)
	copy(response[8:20], request[8:20])
	binary.BigEndian.PutUint16(response[20:22], stunXORMappedAddress)
	binary.BigEndian.PutUint16(response[22:24], uint16(addressLength))
	value := response[24:]
	xorPort := uint16(udp.Port) ^ uint16(stunMagicCookie>>16)
	binary.BigEndian.PutUint16(value[2:4], xorPort)
	if ip4 != nil {
		value[1] = 0x01
		cookie := []byte{0x21, 0x12, 0xA4, 0x42}
		for i := range ip4 {
			value[4+i] = ip4[i] ^ cookie[i]
		}
	} else {
		value[1] = 0x02
		mask := append([]byte{0x21, 0x12, 0xA4, 0x42}, request[8:20]...)
		for i := range ip6 {
			value[4+i] = ip6[i] ^ mask[i]
		}
	}
	if len(response) > stunMaxResponseBytes {
		return nil, false
	}
	return response, true
}

// serveSTUN handles small, stateless Binding requests only; this is not a TURN server/data relay.
func serveSTUN(conn net.PacketConn) error {
	limiter := newSTUNRateLimiter()
	buffer := make([]byte, stunMaxPacketBytes)
	for {
		n, source, err := conn.ReadFrom(buffer)
		if err != nil {
			return err
		}
		if source == nil || !limiter.allow(source.String(), time.Now()) {
			continue
		}
		response, ok := buildSTUNBindingSuccess(buffer[:n], source)
		if !ok {
			continue
		}
		if _, err = conn.WriteTo(response, source); err != nil {
			// STUN is optional; a failed datagram must not terminate the relay service.
			continue
		}
	}
}
