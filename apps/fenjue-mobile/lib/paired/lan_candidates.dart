// 局域网候选地址表。纯函数、无平台依赖，便于单测。
//
// 规格见 docs/paired-devices/README.md §4「局域网地址是候选，不是事实」：
// 局域网地址会变，任何一侧都不能把配对那一刻记下的地址当事实。候选来自配对码（初值）、
// 局域网发现（手机端 NSD，`lan_discovery.dart`）与目标端在已认证会话里的地址通告。候选是否可用只由握手证明。

import 'dart:io';

const maxLanCandidates = 8;

int? _ipv4(String host) {
  final address = InternetAddress.tryParse(host);
  if (address?.type != InternetAddressType.IPv4) return null;
  return address!.rawAddress.fold<int>(0, (value, byte) => (value << 8) | byte);
}

// 桌面枚举时虚拟网卡可能排在物理网卡之前，两次 TCP 超时就会耗尽 3 秒。
// 只调整本轮顺序，组内保留最近顺序，跨网段和 VPN 地址仍可参与握手。
List<LanEndpoint> prioritizeLanCandidates(
  List<LanEndpoint> candidates,
  List<String> prefixes,
) {
  final networks = <({int address, int shift})>[];
  for (final prefix in prefixes) {
    final parts = prefix.split('/');
    if (parts.length != 2) continue;
    final address = _ipv4(parts.first);
    final length = int.tryParse(parts.last);
    if (address == null || length == null || length < 1 || length > 32) {
      continue;
    }
    networks.add((address: address, shift: 32 - length));
  }
  if (networks.isEmpty) return candidates;
  final local = <LanEndpoint>[];
  final others = <LanEndpoint>[];
  for (final endpoint in candidates) {
    final ip = _ipv4(endpoint.host);
    final matches =
        ip != null &&
        networks.any((n) => (ip >> n.shift) == (n.address >> n.shift));
    (matches ? local : others).add(endpoint);
  }
  return [...local, ...others];
}

class LanEndpoint {
  final String host;
  final int port;
  const LanEndpoint(this.host, this.port);

  @override
  bool operator ==(Object other) =>
      other is LanEndpoint && other.host == host && other.port == port;

  @override
  int get hashCode => Object.hash(host, port);

  @override
  String toString() => '$host:$port';
}

bool _isIpv4Literal(String host) =>
    RegExp(r'^(\d{1,3}\.){3}\d{1,3}$').hasMatch(host);

bool _isValidPort(Object? port) => port is int && port >= 1 && port <= 65535;

/// 解析一条候选；host 必须是 IPv4 字面量（不解析主机名，避免被引去解析任意域名）。
LanEndpoint? parseLanEndpoint(Object? raw) {
  if (raw is! Map || raw['host'] is! String) return null;
  final host = raw['host'] as String;
  if (!_isIpv4Literal(host) || !_isValidPort(raw['port'])) return null;
  return LanEndpoint(host, raw['port'] as int);
}

/// 记录里的候选，按最近排序。旧记录只有 `lanEndpoint` 一个地址，视为单条候选。
List<LanEndpoint> lanCandidatesOf(Map<String, dynamic> record) {
  final raw = record['lanCandidates'];
  final result = <LanEndpoint>[];
  if (raw is List) {
    for (final item in raw) {
      final endpoint = parseLanEndpoint(item);
      if (endpoint != null && !result.contains(endpoint)) result.add(endpoint);
    }
  }
  final legacy = parseLanEndpoint(record['lanEndpoint']);
  if (legacy != null && !result.contains(legacy)) result.add(legacy);
  return result;
}

/// 把新收到的候选放到最前（最近的来源最优先），保留没出现的旧候选，截断到上限。
///
/// 只产出地址字段：返回的映射是原记录的浅拷贝加上 `lanCandidates` 与 `lanEndpoint`
/// （后者取第一条，兼容只认它的旧代码），其余键一律不动。
Map<String, dynamic> withRefreshedLanCandidates(
  Map<String, dynamic> record,
  List<LanEndpoint> endpoints,
  int now,
) {
  if (endpoints.isEmpty) return Map<String, dynamic>.from(record);
  final oldSeenAt = <LanEndpoint, int>{};
  final raw = record['lanCandidates'];
  if (raw is List) {
    for (final item in raw) {
      final endpoint = parseLanEndpoint(item);
      final seenAt = (item as Map)['seenAt'];
      if (endpoint != null && seenAt is int && seenAt >= 0) {
        oldSeenAt[endpoint] = seenAt;
      }
    }
  }
  final merged = <LanEndpoint>[...endpoints, ...lanCandidatesOf(record)];
  final seen = <LanEndpoint>{};
  final ordered = merged.where(seen.add).take(maxLanCandidates).toList();
  return <String, dynamic>{
    ...record,
    'lanCandidates': [
      // 新收到的记当前时间；保留下来的旧候选沿用原时间，顺序即新旧。
      for (final endpoint in ordered)
        {
          'host': endpoint.host,
          'port': endpoint.port,
          'seenAt': endpoints.contains(endpoint)
              ? now
              : oldSeenAt[endpoint] ?? now,
        },
    ],
    'lanEndpoint': {'host': ordered.first.host, 'port': ordered.first.port},
  };
}

/// 局域网候选→可持久化的映射（配对成功时写入初值）。
List<Map<String, dynamic>> initialLanCandidates(
  LanEndpoint endpoint,
  int now,
) => [
  {'host': endpoint.host, 'port': endpoint.port, 'seenAt': now},
];
