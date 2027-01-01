//go:build windows

// fenjue-route-helper 是 release-upload 的只读路由/物理接口探针。
// 它只通过 Windows IP Helper API 检查指定接口别名、源 IPv4 与目的 IPv4 的
// 实际路由和物理属性，stdout 只输出 ok 或 reject，不记录地址或错误详情。
package main

import (
	"encoding/binary"
	"net"
	"os"
	"strings"
	"syscall"
	"unsafe"
)

const (
	ifTypeEthernetCSMACD = 6
	ifTypeIEEE80211      = 71

	ifOperStatusUp       = 1
	ifAdminStatusUp      = 1
	ifMediaConnected     = 1
	ifAccessBroadcast    = 2
	ifDadStatePreferred  = 4
	// MIB_IF_ROW2.InterfaceAndOperStatusFlags 位定义（netioapi.h）。
	ifFlagHardwareInterface  = 1 << 0
	ifFlagFilterInterface    = 1 << 1
	ifFlagConnectorPresent   = 1 << 2
	ifFlagNotMediaConnected  = 1 << 4
	ifFlagPaused             = 1 << 5
	ifFlagLowPower           = 1 << 6
)

type guid struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

type rawSockaddrInet struct {
	Family uint16
	Port   uint16
	Data   [6]uint32
}

type ipAddressPrefix struct {
	Prefix       rawSockaddrInet
	PrefixLength uint8
}

type mibIpForwardRow2 struct {
	InterfaceLuid        uint64
	InterfaceIndex       uint32
	DestinationPrefix    ipAddressPrefix
	NextHop              rawSockaddrInet
	SitePrefixLength     uint8
	ValidLifetime        uint32
	PreferredLifetime    uint32
	Metric               uint32
	Protocol             uint32
	Loopback             uint8
	AutoconfigureAddress uint8
	Publish              uint8
	Immortal             uint8
	Age                  uint32
	Origin               uint32
}

type mibIfRow2 struct {
	InterfaceLuid               uint64
	InterfaceIndex              uint32
	InterfaceGuid               guid
	Alias                       [257]uint16
	Description                 [257]uint16
	PhysicalAddressLength       uint32
	PhysicalAddress             [32]uint8
	PermanentPhysicalAddress    [32]uint8
	Mtu                         uint32
	Type                        uint32
	TunnelType                  uint32
	MediaType                   uint32
	PhysicalMediumType          uint32
	AccessType                  uint32
	DirectionType               uint32
	InterfaceAndOperStatusFlags uint8
	OperStatus                  uint32
	AdminStatus                 uint32
	MediaConnectState           uint32
	NetworkGuid                 guid
	ConnectionType              uint32
	TransmitLinkSpeed           uint64
	ReceiveLinkSpeed            uint64
	InOctets                    uint64
	InUcastPkts                 uint64
	InNUcastPkts                uint64
	InDiscards                  uint64
	InErrors                    uint64
	InUnknownProtos             uint64
	InUcastOctets               uint64
	InMulticastOctets           uint64
	InBroadcastOctets           uint64
	OutOctets                   uint64
	OutUcastPkts                uint64
	OutNUcastPkts               uint64
	OutDiscards                 uint64
	OutErrors                   uint64
	OutUcastOctets              uint64
	OutMulticastOctets          uint64
	OutBroadcastOctets          uint64
	OutQLen                     uint64
}

type mibUnicastIpAddressRow struct {
	Address            rawSockaddrInet
	InterfaceLuid      uint64
	InterfaceIndex     uint32
	PrefixOrigin       uint32
	SuffixOrigin       uint32
	ValidLifetime      uint32
	PreferredLifetime  uint32
	OnLinkPrefixLength uint8
	SkipAsSource       uint8
	DadState           uint32
	ScopeId            uint32
	CreationTimeStamp  uint64
}

type mibUnicastIpAddressTable struct {
	NumEntries uint32
	Table      [1]mibUnicastIpAddressRow
}

var (
	iphlpapi                       = syscall.NewLazyDLL("iphlpapi.dll")
	procGetIfEntry2Ex              = iphlpapi.NewProc("GetIfEntry2Ex")
	procGetBestRoute2              = iphlpapi.NewProc("GetBestRoute2")
	procGetUnicastIpAddressTable   = iphlpapi.NewProc("GetUnicastIpAddressTable")
	procFreeMibTable               = iphlpapi.NewProc("FreeMibTable")
	procConvertInterfaceAliasToLuid = iphlpapi.NewProc("ConvertInterfaceAliasToLuid")
	procConvertInterfaceLuidToIndex = iphlpapi.NewProc("ConvertInterfaceLuidToIndex")
)

var virtualDescriptionMarkers = []string{
	"virtual",
	"hyper-v",
	"vmware",
	"vmnet",
	"virtualbox",
	"wireguard",
	"wintun",
	"openvpn",
	"tailscale",
	"zerotier",
	"tap-",
	"tunnel",
	"vpn",
	"npcap",
	"wfp",
	"qos packet",
	"packet scheduler",
	"loopback",
	"pseudo",
	"bluetooth",
	"kernel debug",
	"docker",
}

func utf16ToString(value []uint16) string {
	length := 0
	for length < len(value) && value[length] != 0 {
		length++
	}
	return syscall.UTF16ToString(value[:length])
}

func parseIPv4(value string) net.IP {
	ip := net.ParseIP(value)
	if ip == nil {
		return nil
	}
	return ip.To4()
}

func sockaddrFromIPv4(ip net.IP) rawSockaddrInet {
	var address rawSockaddrInet
	address.Family = 2 // AF_INET
	address.Data[0] = binary.LittleEndian.Uint32(ip)
	return address
}

func resolveInterface(alias string) (uint64, uint32, bool) {
	aliasPointer, err := syscall.UTF16PtrFromString(alias)
	if err != nil {
		return 0, 0, false
	}
	var luid uint64
	if status, _, _ := procConvertInterfaceAliasToLuid.Call(
		uintptr(unsafe.Pointer(aliasPointer)),
		uintptr(unsafe.Pointer(&luid)),
	); status != 0 || luid == 0 {
		return 0, 0, false
	}
	var index uint32
	if status, _, _ := procConvertInterfaceLuidToIndex.Call(
		uintptr(unsafe.Pointer(&luid)),
		uintptr(unsafe.Pointer(&index)),
	); status != 0 || index == 0 {
		return 0, 0, false
	}
	return luid, index, true
}

func getInterfaceEntry(luid uint64) (mibIfRow2, bool) {
	var row mibIfRow2
	row.InterfaceLuid = luid
	if status, _, _ := procGetIfEntry2Ex.Call(
		2, // MibIfEntryNormalWithoutStatistics
		uintptr(unsafe.Pointer(&row)),
	); status != 0 {
		return mibIfRow2{}, false
	}
	return row, true
}

func isPhysicalInterface(row *mibIfRow2, alias string) bool {
	if row.InterfaceLuid == 0 || row.InterfaceIndex == 0 {
		return false
	}
	if utf16ToString(row.Alias[:]) != alias {
		return false
	}
	if row.Type != ifTypeEthernetCSMACD && row.Type != ifTypeIEEE80211 {
		return false
	}
	flags := row.InterfaceAndOperStatusFlags
	if flags&ifFlagHardwareInterface == 0 ||
		flags&ifFlagFilterInterface != 0 ||
		flags&ifFlagConnectorPresent == 0 ||
		flags&ifFlagNotMediaConnected != 0 ||
		flags&ifFlagPaused != 0 ||
		flags&ifFlagLowPower != 0 {
		return false
	}
	if row.OperStatus != ifOperStatusUp ||
		row.AdminStatus != ifAdminStatusUp ||
		row.MediaConnectState != ifMediaConnected ||
		row.AccessType != ifAccessBroadcast {
		return false
	}
	description := strings.ToLower(utf16ToString(row.Description[:]))
	for _, marker := range virtualDescriptionMarkers {
		if strings.Contains(description, marker) {
			return false
		}
	}
	return true
}

func hasPreferredSourceAddress(luid uint64, index uint32, source net.IP) bool {
	var table *mibUnicastIpAddressTable
	if status, _, _ := procGetUnicastIpAddressTable.Call(
		2, // AF_INET
		uintptr(unsafe.Pointer(&table)),
	); status != 0 || table == nil {
		return false
	}
	defer procFreeMibTable.Call(uintptr(unsafe.Pointer(table)))
	count := table.NumEntries
	if count == 0 {
		return false
	}
	wanted := binary.LittleEndian.Uint32(source)
	rowSize := unsafe.Sizeof(mibUnicastIpAddressRow{})
	base := uintptr(unsafe.Pointer(table)) + unsafe.Offsetof(table.Table)
	for i := uintptr(0); i < uintptr(count); i++ {
		row := (*mibUnicastIpAddressRow)(unsafe.Pointer(base + i*rowSize))
		if row.InterfaceLuid != luid || row.InterfaceIndex != index {
			continue
		}
		if row.Address.Family != 2 || row.Address.Data[0] != wanted {
			continue
		}
		if row.DadState != ifDadStatePreferred {
			continue
		}
		return true
	}
	return false
}

func routeMatchesInterface(luid uint64, index uint32, source, remote net.IP) bool {
	sourceAddress := sockaddrFromIPv4(source)
	remoteAddress := sockaddrFromIPv4(remote)
	var bestRoute mibIpForwardRow2
	var bestSource rawSockaddrInet
	if status, _, _ := procGetBestRoute2.Call(
		0,
		0,
		uintptr(unsafe.Pointer(&sourceAddress)),
		uintptr(unsafe.Pointer(&remoteAddress)),
		0,
		uintptr(unsafe.Pointer(&bestRoute)),
		uintptr(unsafe.Pointer(&bestSource)),
	); status != 0 {
		return false
	}
	if bestRoute.InterfaceLuid != luid || bestRoute.InterfaceIndex != index {
		return false
	}
	if bestRoute.Loopback != 0 {
		return false
	}
	if bestSource.Family != 2 || bestSource.Data[0] != sourceAddress.Data[0] {
		return false
	}
	return true
}

func verifiedSource(alias, source string) (uint64, uint32, net.IP, bool) {
	if alias == "" || strings.ContainsRune(alias, '\x00') {
		return 0, 0, nil, false
	}
	sourceIP := parseIPv4(source)
	if sourceIP == nil {
		return 0, 0, nil, false
	}
	luid, index, ok := resolveInterface(alias)
	if !ok {
		return 0, 0, nil, false
	}
	row, ok := getInterfaceEntry(luid)
	if !ok {
		return 0, 0, nil, false
	}
	if row.InterfaceIndex != index || !isPhysicalInterface(&row, alias) {
		return 0, 0, nil, false
	}
	if !hasPreferredSourceAddress(luid, index, sourceIP) {
		return 0, 0, nil, false
	}
	return luid, index, sourceIP, true
}

func parseFlags(args []string) (string, map[string]string, bool) {
	if len(args) < 2 {
		return "", nil, false
	}
	command := args[1]
	if command != "physical" && command != "route" {
		return "", nil, false
	}
	values := map[string]string{}
	for i := 2; i < len(args); i += 2 {
		if i+1 >= len(args) {
			return "", nil, false
		}
		key := strings.TrimPrefix(args[i], "--")
		switch key {
		case "interface", "source", "remote":
		default:
			return "", nil, false
		}
		if _, exists := values[key]; exists {
			return "", nil, false
		}
		values[key] = args[i+1]
	}
	if values["interface"] == "" || values["source"] == "" {
		return "", nil, false
	}
	if command == "physical" && values["remote"] != "" {
		return "", nil, false
	}
	if command == "route" && values["remote"] == "" {
		return "", nil, false
	}
	return command, values, true
}

func run() int {
	command, values, ok := parseFlags(os.Args)
	if !ok {
		return 1
	}
	luid, index, sourceIP, ok := verifiedSource(values["interface"], values["source"])
	if !ok {
		os.Stdout.WriteString("reject\n")
		return 0
	}
	if command == "route" {
		remoteIP := parseIPv4(values["remote"])
		if remoteIP == nil || !routeMatchesInterface(luid, index, sourceIP, remoteIP) {
			os.Stdout.WriteString("reject\n")
			return 0
		}
	}
	os.Stdout.WriteString("ok\n")
	return 0
}

func main() {
	os.Exit(run())
}
