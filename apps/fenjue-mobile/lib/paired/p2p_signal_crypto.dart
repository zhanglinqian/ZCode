import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';
import 'package:cryptography/cryptography.dart';

const _x25519SpkiPrefix = [48, 42, 48, 5, 6, 3, 43, 101, 110, 3, 33, 0];
const _maxSequence = 64;

class P2PEphemeralKeyPair {
  final SimpleKeyPair keyPair;
  final String publicKey;
  final String nonce;
  const P2PEphemeralKeyPair(this.keyPair, this.publicKey, this.nonce);
}

Future<P2PEphemeralKeyPair> createP2PEphemeralKeyPair() async {
  final keyPair = await X25519().newKeyPair();
  final publicKey = await keyPair.extractPublicKey();
  final nonce = List<int>.generate(16, (_) => Random.secure().nextInt(256));
  return P2PEphemeralKeyPair(
    keyPair,
    base64Encode([..._x25519SpkiPrefix, ...publicKey.bytes]),
    base64Encode(nonce),
  );
}

class P2PSignalCipher {
  final SecretKey _sendKey;
  final SecretKey _receiveKey;
  final String _negotiationId;
  final String _productId;
  final String _initiatorDeviceId;
  final String _targetDeviceId;
  int _sentSequence = 0;
  int _receivedSequence = 0;

  P2PSignalCipher._(
    this._sendKey,
    this._receiveKey,
    this._negotiationId,
    this._productId,
    this._initiatorDeviceId,
    this._targetDeviceId,
  );

  Uint8List _nonce(int sequence) {
    if (sequence < 1 || sequence > _maxSequence) {
      throw const FormatException('paired-device.p2p.signalSequenceInvalid');
    }
    final nonce = Uint8List(12);
    ByteData.sublistView(nonce).setUint32(8, sequence, Endian.big);
    return nonce;
  }

  List<int> _aad(String kind, int sequence) => utf8.encode(
    [
      'zcode-paired-p2p-signal-aead/v1',
      _productId,
      _initiatorDeviceId,
      _targetDeviceId,
      _negotiationId,
      kind,
      '$sequence',
    ].join('\n'),
  );

  Future<({int sequence, String payload})> seal(
    String kind,
    List<int> plaintext,
  ) async {
    final sequence = ++_sentSequence;
    final box = await AesGcm.with256bits().encrypt(
      plaintext,
      secretKey: _sendKey,
      nonce: _nonce(sequence),
      aad: _aad(kind, sequence),
    );
    return (
      sequence: sequence,
      payload: base64Encode([...box.cipherText, ...box.mac.bytes]),
    );
  }

  Future<Uint8List> open(String kind, int sequence, String payload) async {
    if (sequence != _receivedSequence + 1) {
      throw const FormatException('paired-device.p2p.signalReplay');
    }
    final encoded = base64Decode(payload);
    if (encoded.length < 16 || base64Encode(encoded) != payload) {
      throw const FormatException('paired-device.p2p.signalMalformed');
    }
    final plain = await AesGcm.with256bits().decrypt(
      SecretBox(
        encoded.sublist(0, encoded.length - 16),
        nonce: _nonce(sequence),
        mac: Mac(encoded.sublist(encoded.length - 16)),
      ),
      secretKey: _receiveKey,
      aad: _aad(kind, sequence),
    );
    _receivedSequence = sequence;
    return Uint8List.fromList(plain);
  }
}

Future<P2PSignalCipher> deriveP2PSignalCipher({
  required P2PEphemeralKeyPair local,
  required String peerPublicKey,
  required String negotiationId,
  required String localDeviceId,
  required String peerDeviceId,
  required String productId,
  required String role,
  required String initiatorNonce,
  required String responderNonce,
}) async {
  if (!RegExp(
        r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
      ).hasMatch(negotiationId) ||
      (role != 'host' && role != 'main')) {
    throw const FormatException('paired-device.p2p.contextInvalid');
  }
  final peerEncoded = base64Decode(peerPublicKey);
  if (peerEncoded.length != _x25519SpkiPrefix.length + 32 ||
      !List.generate(
        _x25519SpkiPrefix.length,
        (index) => peerEncoded[index] == _x25519SpkiPrefix[index],
      ).every((matches) => matches)) {
    throw const FormatException('paired-device.p2p.invalidKeyMaterial');
  }
  final initNonceBytes = base64Decode(initiatorNonce);
  final responseNonceBytes = base64Decode(responderNonce);
  if (initNonceBytes.length != 16 || responseNonceBytes.length != 16) {
    throw const FormatException('paired-device.p2p.invalidKeyMaterial');
  }
  final initiatorDeviceId = role == 'host' ? localDeviceId : peerDeviceId;
  final targetDeviceId = role == 'host' ? peerDeviceId : localDeviceId;
  final sharedSecret = await X25519().sharedSecretKey(
    keyPair: local.keyPair,
    remotePublicKey: SimplePublicKey(
      peerEncoded.sublist(_x25519SpkiPrefix.length),
      type: KeyPairType.x25519,
    ),
  );
  final info = [
    'zcode-paired-p2p-signal-key/v1',
    productId,
    initiatorDeviceId,
    targetDeviceId,
    negotiationId,
    initiatorNonce,
    responderNonce,
  ].join('\n');
  final material = await Hkdf(hmac: Hmac.sha256(), outputLength: 64).deriveKey(
    secretKey: sharedSecret,
    nonce: [...initNonceBytes, ...responseNonceBytes],
    info: utf8.encode(info),
  );
  final bytes = await material.extractBytes();
  final hostSend = role == 'host';
  return P2PSignalCipher._(
    SecretKey(bytes.sublist(hostSend ? 0 : 32, hostSend ? 32 : 64)),
    SecretKey(bytes.sublist(hostSend ? 32 : 0, hostSend ? 64 : 32)),
    negotiationId,
    productId,
    initiatorDeviceId,
    targetDeviceId,
  );
}
