import 'dart:convert';
import 'package:cryptography/cryptography.dart';

class DeviceIdentity {
  final String deviceId;
  final String publicKey;
  final SimpleKeyPair _pair;
  DeviceIdentity(this.deviceId, this.publicKey, this._pair);

  Future<String> sign(String message) async {
    final signature = await Ed25519().sign(
      utf8.encode(message),
      keyPair: _pair,
    );
    return base64Encode(signature.bytes);
  }
}
