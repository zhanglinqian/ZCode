import 'dart:convert';

/// 统一配对码的不可变路由信息。令牌只用于本次申请，不得记录日志。
class PairingCode {
  final int version;
  final String deviceId;
  final List<String> hosts;
  final int port;
  final String token;
  final int? expiresAt;
  final String? relayCode;
  PairingCode._(
    this.version,
    this.deviceId,
    this.hosts,
    this.port,
    this.token,
    this.expiresAt,
    this.relayCode,
  );

  static PairingCode parse(String input, {DateTime? now}) {
    final compact = input.replaceAll(RegExp(r'\s'), '');
    final version = compact.startsWith('ZP3-')
        ? 3
        : compact.startsWith('ZP2-')
        ? 2
        : 0;
    if (version == 0 || compact.length > 16384) {
      throw const FormatException('配对码格式不正确');
    }
    dynamic raw;
    try {
      raw = jsonDecode(
        utf8.decode(
          base64Url.decode(base64Url.normalize(compact.substring(4))),
        ),
      );
    } catch (_) {
      throw const FormatException('配对码不完整或格式不正确，请重新复制');
    }
    if (version == 3) {
      // 当前桌面默认长期邀请码为ZP3；旧解析器只收ZP2会把相机已读出的码误判无效。
      if (raw is! Map<String, dynamic> ||
          raw['v'] != 3 ||
          raw.keys.any(
            (key) => !{
              'v',
              'deviceId',
              'hosts',
              'port',
              'token',
              'relayCode',
            }.contains(key),
          )) {
        throw const FormatException('配对码格式不正确');
      }
      final id = raw['deviceId'];
      final hosts = raw['hosts'];
      final port = raw['port'];
      final token = raw['token'];
      final relay = raw['relayCode'];
      final hex = RegExp(r'^[0-9a-f]{32}$');
      final validRelay =
          relay == null ||
          (relay is String &&
              RegExp(
                r'^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$',
              ).hasMatch(relay));
      if (id is! String ||
          !hex.hasMatch(id) ||
          token is! String ||
          !hex.hasMatch(token) ||
          hosts is! List ||
          hosts.isEmpty ||
          hosts.length > 8 ||
          hosts.any(
            (host) => host is! String || host.isEmpty || host.length > 64,
          ) ||
          port is! int ||
          port < 1 ||
          port > 65535 ||
          !validRelay) {
        throw const FormatException('配对码内容不正确');
      }
      return PairingCode._(
        3,
        id,
        List<String>.unmodifiable(hosts.cast<String>()),
        port,
        token,
        null,
        relay as String?,
      );
    }
    if (raw is! Map<String, dynamic> ||
        raw['v'] != 2 ||
        raw.keys.any(
          (key) => !{'v', 'lan', 'relayCode', 'expiresAt'}.contains(key),
        )) {
      throw const FormatException('配对码格式不正确');
    }
    final lan = raw['lan'];
    if (lan is! Map<String, dynamic> ||
        lan['v'] != 1 ||
        lan.length != 6 ||
        !lan.keys.every(
          {'v', 'deviceId', 'hosts', 'port', 'token', 'expiresAt'}.contains,
        )) {
      throw const FormatException('配对码局域网信息不正确');
    }
    final id = lan['deviceId'];
    final token = lan['token'];
    final hosts = lan['hosts'];
    final port = lan['port'];
    final expires = raw['expiresAt'];
    final lanExpires = lan['expiresAt'];
    final relay = raw['relayCode'];
    final hex = RegExp(r'^[0-9a-f]{32}$');
    if (id is! String ||
        !hex.hasMatch(id) ||
        token is! String ||
        !hex.hasMatch(token) ||
        hosts is! List ||
        hosts.isEmpty ||
        hosts.length > 8 ||
        hosts.any((h) => h is! String || h.isEmpty || h.length > 64) ||
        port is! int ||
        port < 1 ||
        port > 65535 ||
        expires is! int ||
        lanExpires is! int ||
        expires <= 0 ||
        expires > lanExpires ||
        (relay != null &&
            (relay is! String ||
                !RegExp(
                  r'^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$',
                ).hasMatch(relay)))) {
      throw const FormatException('配对码内容不正确');
    }
    if (expires <= (now ?? DateTime.now()).millisecondsSinceEpoch) {
      throw const FormatException('配对码已过期，请在电脑上重新生成');
    }
    return PairingCode._(
      2,
      id,
      List<String>.unmodifiable(hosts),
      port,
      token,
      expires,
      relay as String?,
    );
  }

  /// 发给LAN桌面的码结构须保留原版本：ZP3为稳定令牌，ZP2仍带短期过期时间。
  Map<String, dynamic> toLanPairingCode() => version == 3
      ? {
          'v': 3,
          'deviceId': deviceId,
          'hosts': hosts,
          'port': port,
          'token': token,
        }
      : {
          'v': 1,
          'deviceId': deviceId,
          'hosts': hosts,
          'port': port,
          'token': token,
          'expiresAt': expiresAt!,
        };
}
