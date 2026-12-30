import 'dart:async';
import 'dart:developer' as developer;
import 'package:flutter/services.dart';
import 'lan_candidates.dart';

/// 一条已解析的局域网服务：设备 ID 与它的 IPv4 候选地址。
class DiscoveredDevice {
  final String deviceId;
  final List<LanEndpoint> endpoints;
  const DiscoveredDevice(this.deviceId, this.endpoints);

  @override
  String toString() => '$deviceId ${endpoints.join(',')}';
}

final _deviceIdPattern = RegExp(r'^[0-9a-f]{32}$');
final _ipv4Pattern = RegExp(r'^(\d{1,3}\.){3}\d{1,3}$');

/// 校验原生层交来的一条发现事件（docs/paired-devices/README.md §7.1「手机端发现」）。
/// 只认 `product` 为 `fenjue`、`id` 为 32 位十六进制、端口合法的服务；主机名与 IPv6 被丢弃，
/// 地址去重后最多 8 条。原生层已经按同样规则过滤过，这里再校验一次：通道对面的内容不当作可信输入。
DiscoveredDevice? parseDiscoveredService(Object? raw) {
  if (raw is! Map || raw['product'] != 'fenjue') return null;
  final id = raw['id'];
  final port = raw['port'];
  if (id is! String || !_deviceIdPattern.hasMatch(id)) return null;
  if (port is! int || port < 1 || port > 65535) return null;
  final hosts = raw['hosts'];
  final endpoints = <LanEndpoint>[];
  if (hosts is List) {
    for (final host in hosts) {
      if (host is! String || !_ipv4Pattern.hasMatch(host)) continue;
      final endpoint = LanEndpoint(host, port);
      if (!endpoints.contains(endpoint)) endpoints.add(endpoint);
    }
  }
  if (endpoints.isEmpty) return null;
  return DiscoveredDevice(id, endpoints.take(maxLanCandidates).toList());
}

/// 把一条发现结果并入配对记录。
///
/// 修复原因（2026-12-20）：此前手机没有任何发现能力，两端都换网络后必须先经中继连一次才能拿到
/// 新地址。发现结果只是候选，沿用 `withRefreshedLanCandidates` 的合并规则（新地址在前）。
/// 设备不在配对记录里、或候选顺序没有变化时返回 null——调用方据此不落盘、不重建列表。
List<Map<String, dynamic>>? applyDiscovered(
  List<Map<String, dynamic>> records,
  DiscoveredDevice device,
  int now,
) {
  final index = records.indexWhere(
    (record) => record['deviceId'] == device.deviceId,
  );
  if (index < 0) return null;
  final record = records[index];
  final refreshed = withRefreshedLanCandidates(record, device.endpoints, now);
  final before = lanCandidatesOf(record);
  final after = lanCandidatesOf(refreshed);
  if (before.length == after.length) {
    var same = true;
    for (var i = 0; i < before.length; i++) {
      if (before[i] != after[i]) same = false;
    }
    if (same) return null;
  }
  return [...records]..[index] = refreshed;
}

/// 手机端局域网发现。原生层在 `LanDiscoveryChannel.kt`：开始监听即发现，取消监听即停。
/// 发现失败（无权限、开着 VPN、非 Android 环境）只记日志——它是优化不是依赖，
/// 地址通告仍会兜底。
class LanDiscovery {
  static const _networks = MethodChannel('dev.fenjue.mobile/lan_networks');

  static Future<List<String>> currentPrefixes() async {
    try {
      return await _networks.invokeListMethod<String>('prefixes') ?? const [];
    } on MissingPluginException {
      return const [];
    } on PlatformException catch (error) {
      developer.log('LAN prefix lookup failed: ${error.code}');
      return const [];
    }
  }

  final EventChannel channel;
  LanDiscovery({
    this.channel = const EventChannel('dev.fenjue.mobile/lan_discovery'),
  });

  Stream<DiscoveredDevice> get devices => channel
      .receiveBroadcastStream()
      .map(parseDiscoveredService)
      .where((device) => device != null)
      .cast<DiscoveredDevice>()
      .handleError((Object error) {
        developer.log('paired-device lan discovery error', error: error);
      });
}
