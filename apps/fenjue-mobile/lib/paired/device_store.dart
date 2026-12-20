import 'dart:convert';
import 'package:cryptography/cryptography.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'lan_candidates.dart';

/// 配对目录单一写入方；串行读改写，防止并发配对与撤销覆盖彼此。
class PairedDeviceStore {
  final FlutterSecureStorage storage;
  Future<void> _tail = Future.value();
  static const _key = 'fenjue.mobile.paired.devices.v1';
  PairedDeviceStore(this.storage);

  Future<T> _serialize<T>(Future<T> Function() action) {
    final next = _tail.then((_) => action());
    _tail = next.then<void>((_) {}, onError: (Object _, StackTrace _) {});
    return next;
  }

  Future<Map<String, dynamic>> _validate(dynamic value) async {
    if (value is! Map<String, dynamic> ||
        value['deviceId'] is! String ||
        !RegExp(r'^[0-9a-f]{32}$').hasMatch(value['deviceId'] as String) ||
        value['displayName'] is! String ||
        (value['displayName'] as String).trim().isEmpty ||
        (value['displayName'] as String).length > 80 ||
        !{'darwin', 'win32', 'linux', 'android'}.contains(value['platform']) ||
        value['publicKey'] is! String ||
        value['appVersion'] is! String ||
        value['pairedAt'] is! int ||
        (value['pairedAt'] as int) < 0) {
      throw const FormatException('配对设备记录损坏，需要重新配对');
    }
    final publicKey = base64Decode(value['publicKey'] as String);
    const prefix = [48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0];
    if (publicKey.length != 44 ||
        List.generate(12, (i) => publicKey[i] == prefix[i]).contains(false)) {
      throw const FormatException('配对设备公钥不正确');
    }
    final digest = await Sha256().hash(publicKey);
    final expected = digest.bytes
        .take(16)
        .map((b) => b.toRadixString(16).padLeft(2, '0'))
        .join();
    if (expected != value['deviceId']) {
      throw const FormatException('配对设备身份与公钥不一致');
    }
    return Map<String, dynamic>.unmodifiable(value);
  }

  Future<List<Map<String, dynamic>>> _read() async {
    final raw = await storage.read(key: _key);
    if (raw == null) return [];
    final values = jsonDecode(raw);
    if (values is! List) throw const FormatException('配对设备目录损坏');
    final records = await Future.wait(values.map(_validate));
    if (records.map((record) => record['deviceId']).toSet().length !=
        records.length) {
      throw const FormatException('配对设备目录身份重复');
    }
    return records;
  }

  Future<List<Map<String, dynamic>>> list() =>
      _serialize(() async => List.unmodifiable(await _read()));

  Future<void> save(Map<String, dynamic> value) => _serialize(() async {
    final record = await _validate(value);
    final records = await _read();
    final existing = records.where(
      (item) => item['deviceId'] == record['deviceId'],
    );
    if (existing.isNotEmpty &&
        existing.first['publicKey'] != record['publicKey']) {
      // 已信任公钥不可被新申请结果静默替换。
      throw StateError('设备公钥发生变化，请先移除旧配对');
    }
    records.removeWhere((item) => item['deviceId'] == record['deviceId']);
    records.add(record);
    await storage.write(key: _key, value: jsonEncode(records));
  });

  /// 只更新一条记录的局域网候选地址，其余字段以当前存储为准。
  ///
  /// 修复原因（2026-12-20）：此前手机的局域网地址只在配对时写一次。这里刻意不走 `save()`
  /// ——save 用调用方手里的整条快照覆盖存储，与并发的改名交错时会把新名字盖回旧值
  /// （桌面端同款缺陷，重构方案 §8.4 D3）。设备已被移除时不做任何事。
  Future<void> refreshLanCandidates(
    String deviceId,
    List<LanEndpoint> endpoints,
  ) => _serialize(() async {
    if (endpoints.isEmpty) return;
    final records = await _read();
    final index = records.indexWhere((item) => item['deviceId'] == deviceId);
    if (index < 0) return;
    records[index] = withRefreshedLanCandidates(
      records[index],
      endpoints,
      DateTime.now().millisecondsSinceEpoch,
    );
    await storage.write(key: _key, value: jsonEncode(records));
  });

  Future<void> remove(String deviceId) => _serialize(() async {
    final records = await _read();
    records.removeWhere((item) => item['deviceId'] == deviceId);
    await storage.write(key: _key, value: jsonEncode(records));
  });
}
