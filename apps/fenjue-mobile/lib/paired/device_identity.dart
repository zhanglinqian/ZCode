import 'dart:convert';
import 'package:cryptography/cryptography.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'identity.dart';
export 'identity.dart';

/// 单个实例拥有身份初始化；私钥种子只进入平台安全存储。
class DeviceIdentityStore {
  final FlutterSecureStorage storage;
  Future<DeviceIdentity>? _identity;
  DeviceIdentityStore(this.storage);

  Future<DeviceIdentity> load() => _identity ??= _load();

  Future<DeviceIdentity> _load() async {
    const key = 'fenjue.mobile.device.identity.v1';
    final existing = await storage.read(key: key);
    final algorithm = Ed25519();
    final pair = existing == null
        ? await algorithm.newKeyPair()
        : await algorithm.newKeyPairFromSeed(base64Decode(existing));
    if (existing == null) {
      final data = await pair.extract();
      await storage.write(key: key, value: base64Encode(data.bytes));
    }
    final public = await pair.extractPublicKey();
    // Node createPublicKey/export(spki) 的 Ed25519 DER 前缀。
    final der = <int>[
      48,
      42,
      48,
      5,
      6,
      3,
      43,
      101,
      112,
      3,
      33,
      0,
      ...public.bytes,
    ];
    final hash = await Sha256().hash(der);
    final id = hash.bytes
        .take(16)
        .map((b) => b.toRadixString(16).padLeft(2, '0'))
        .join();
    return DeviceIdentity(id, base64Encode(der), pair);
  }
}
