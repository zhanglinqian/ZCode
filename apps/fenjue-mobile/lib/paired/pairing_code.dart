import 'dart:convert';

/// 统一配对码的不可变路由信息。令牌只用于本次申请，不得记录日志。
class PairingCode {
  final String deviceId;
  final List<String> hosts;
  final int port;
  final String token;
  final int expiresAt;
  final String? relayCode;
  PairingCode._(
    this.deviceId,
    this.hosts,
    this.port,
    this.token,
    this.expiresAt,
    this.relayCode,
  );

  static PairingCode parse(String input, {DateTime? now}) {
    final compact = input.replaceAll(RegExp(r'\s'), '');
    if (!compact.startsWith('ZP2-') || compact.length > 16384) {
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
      id,
      List<String>.unmodifiable(hosts),
      port,
      token,
      expires,
      relay as String?,
    );
  }
}
