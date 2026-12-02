import 'dart:convert';
import 'dart:typed_data';
import 'package:cryptography/cryptography.dart';
import 'identity.dart';

const _maxCounter = 9007199254740991;
const _xPrefix = [48, 42, 48, 5, 6, 3, 43, 101, 110, 3, 33, 0];
const _edPrefix = [48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0];

List<int> _publicKey(String encoded, List<int> prefix) {
  final bytes = base64Decode(encoded);
  if (bytes.length != prefix.length + 32 ||
      List.generate(
        prefix.length,
        (i) => bytes[i] == prefix[i],
      ).contains(false)) {
    throw const FormatException('paired-device.handshake.invalidKey');
  }
  return bytes.sublist(prefix.length);
}

String _mobileMessage(String own, String peer, String ephemeral) => [
  'zcode-paired-device/hello/v2',
  'mobile',
  own,
  peer,
  ephemeral,
  'web-remote-replayable',
].join('\n');

class DeviceHandshake {
  final DeviceIdentity identity;
  final SimpleKeyPair _ephemeral;
  final Map<String, Object> hello;
  DeviceHandshake._(this.identity, this._ephemeral, this.hello);

  static Future<DeviceHandshake> create(
    DeviceIdentity identity,
    String peerId, {
    bool mobile = false,
  }) async {
    final ephemeral = await X25519().newKeyPair();
    final public = await ephemeral.extractPublicKey();
    final encoded = base64Encode([..._xPrefix, ...public.bytes]);
    final signature = await identity.sign(
      mobile
          ? _mobileMessage(identity.deviceId, peerId, encoded)
          : '${identity.deviceId}\n$peerId\n$encoded',
    );
    return DeviceHandshake._(identity, ephemeral, {
      'protocolVersion': mobile ? 2 : 1,
      if (mobile) 'clientKind': 'mobile',
      'deviceId': identity.deviceId,
      'peerDeviceId': peerId,
      'ephemeralPublicKey': encoded,
      'signature': signature,
    });
  }

  Future<DeviceSession> complete(
    String peerPublicKey,
    Map<String, dynamic> peer,
  ) async {
    final mobile = hello['protocolVersion'] == 2;
    final fields = {
      'protocolVersion',
      'deviceId',
      'peerDeviceId',
      'ephemeralPublicKey',
      'signature',
      if (mobile) 'clientKind',
    };
    if (peer.length != fields.length ||
        !peer.keys.every(fields.contains) ||
        peer['protocolVersion'] != hello['protocolVersion'] ||
        (mobile && peer['clientKind'] != 'mobile') ||
        peer['deviceId'] != hello['peerDeviceId'] ||
        peer['peerDeviceId'] != identity.deviceId) {
      throw const FormatException('paired-device.handshake.identityMismatch');
    }
    final peerId = peer['deviceId'] as String;
    final encoded = peer['ephemeralPublicKey'] as String;
    final signature = Signature(
      base64Decode(peer['signature'] as String),
      publicKey: SimplePublicKey(
        _publicKey(peerPublicKey, _edPrefix),
        type: KeyPairType.ed25519,
      ),
    );
    if (!await Ed25519().verify(
      utf8.encode(
        mobile
            ? _mobileMessage(peerId, identity.deviceId, encoded)
            : '$peerId\n${identity.deviceId}\n$encoded',
      ),
      signature: signature,
    )) {
      throw const FormatException('paired-device.handshake.badSignature');
    }
    final secret = await X25519().sharedSecretKey(
      keyPair: _ephemeral,
      remotePublicKey: SimplePublicKey(
        _publicKey(encoded, _xPrefix),
        type: KeyPairType.x25519,
      ),
    );
    final keys = [hello['ephemeralPublicKey'] as String, encoded]..sort();
    final salt = await Sha256().hash(utf8.encode(keys.join('\n')));
    Future<SecretKey> derive(String from, String to) =>
        Hkdf(hmac: Hmac.sha256(), outputLength: 32).deriveKey(
          secretKey: secret,
          nonce: salt.bytes,
          info: utf8.encode('zcode-paired-device/v1/$from/$to'),
        );
    return DeviceSession(
      await derive(identity.deviceId, peerId),
      await derive(peerId, identity.deviceId),
    );
  }
}

/// 每条连接独立持有计数器；调用者须串行处理接收帧。
class DeviceSession {
  final SecretKey _sendKey;
  final SecretKey _receiveKey;
  int _sendCounter = 0;
  int _receiveCounter = -1;
  DeviceSession(this._sendKey, this._receiveKey);

  Uint8List _nonce(int counter) {
    final nonce = Uint8List(12);
    ByteData.sublistView(nonce).setUint64(4, counter, Endian.big);
    return nonce;
  }

  Future<Map<String, Object>> seal(List<int> plaintext) async {
    if (_sendCounter >= _maxCounter) {
      throw StateError('paired-device.session.counterExhausted');
    }
    final counter = _sendCounter++;
    final box = await AesGcm.with256bits().encrypt(
      plaintext,
      secretKey: _sendKey,
      nonce: _nonce(counter),
    );
    return {
      'counter': counter,
      'ciphertext': base64Encode([...box.cipherText, ...box.mac.bytes]),
    };
  }

  Future<List<int>> open(Map<String, dynamic> frame) async {
    final counter = frame['counter'];
    final encoded = frame['ciphertext'];
    if (frame.length != 2 ||
        counter is! int ||
        counter < 0 ||
        counter > _maxCounter ||
        counter <= _receiveCounter ||
        encoded is! String ||
        encoded.length > 18 * 1024 * 1024) {
      throw const FormatException('paired-device.session.invalidFrame');
    }
    final bytes = base64Decode(encoded);
    if (bytes.length < 16) {
      throw const FormatException('paired-device.session.invalidFrame');
    }
    final result = await AesGcm.with256bits().decrypt(
      SecretBox(
        bytes.sublist(0, bytes.length - 16),
        nonce: _nonce(counter),
        mac: Mac(bytes.sublist(bytes.length - 16)),
      ),
      secretKey: _receiveKey,
    );
    // 认证成功才推进计数器，伪造帧不能污染后续接收状态。
    _receiveCounter = counter;
    return result;
  }
}
