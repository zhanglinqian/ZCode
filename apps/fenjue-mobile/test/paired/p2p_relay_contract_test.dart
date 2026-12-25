import 'dart:convert';
import 'dart:io';

import 'package:cryptography/cryptography.dart';
import 'package:fenjue_mobile/paired/p2p_contract.dart';
import 'package:fenjue_mobile/paired/p2p_signal_crypto.dart';
import 'package:flutter_test/flutter_test.dart';

const _ed25519SpkiPrefix = [48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0];

final Map<String, dynamic> _vector =
    jsonDecode(
          File(
            '../../packages/shared/test/fixtures/paired-device-p2p-signal.json',
          ).readAsStringSync(),
        )
        as Map<String, dynamic>;

void main() {
  test(
    'P2P relay signature payload matches the shared TS/Go golden vector',
    () async {
      final fields = P2PSignalFields(
        negotiationId: _vector['negotiationId'] as String,
        sequence: _vector['sequence'] as int,
        issuedAt: _vector['issuedAt'] as int,
        expiresAt: _vector['expiresAt'] as int,
        kind: _vector['kind'] as String,
        payload: _vector['payload'] as String,
      );
      final payload = p2pSignalSigningPayload(
        sourceDeviceId: _vector['sourceDeviceId'] as String,
        targetDeviceId: _vector['targetDeviceId'] as String,
        role: _vector['role'] as String,
        fields: fields,
      );
      expect(payload, _vector['signingPayload']);
      final publicKey = base64Decode(_vector['publicKey'] as String);
      expect(publicKey.take(_ed25519SpkiPrefix.length), _ed25519SpkiPrefix);
      expect(
        await Ed25519().verify(
          utf8.encode(payload),
          signature: Signature(
            base64Decode(_vector['signature'] as String),
            publicKey: SimplePublicKey(
              publicKey.sublist(_ed25519SpkiPrefix.length),
              type: KeyPairType.ed25519,
            ),
          ),
        ),
        isTrue,
      );
    },
  );

  test(
    'X25519 + HKDF + AES-GCM signal keys are directional and replay protected',
    () async {
      final host = await createP2PEphemeralKeyPair();
      final main = await createP2PEphemeralKeyPair();
      const negotiationId = '123e4567-e89b-42d3-a456-426614174000';
      final hostCipher = await deriveP2PSignalCipher(
        local: host,
        peerPublicKey: main.publicKey,
        negotiationId: negotiationId,
        localDeviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        peerDeviceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        productId: p2pRelayProductId,
        role: 'host',
        initiatorNonce: host.nonce,
        responderNonce: main.nonce,
      );
      final mainCipher = await deriveP2PSignalCipher(
        local: main,
        peerPublicKey: host.publicKey,
        negotiationId: negotiationId,
        localDeviceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        peerDeviceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        productId: p2pRelayProductId,
        role: 'main',
        initiatorNonce: host.nonce,
        responderNonce: main.nonce,
      );
      final offer = await hostCipher.seal('data', utf8.encode('offer'));
      expect(
        utf8.decode(
          await mainCipher.open('data', offer.sequence, offer.payload),
        ),
        'offer',
      );
      await expectLater(
        mainCipher.open('data', offer.sequence, offer.payload),
        throwsA(isA<FormatException>()),
      );
      final answer = await mainCipher.seal('data', utf8.encode('answer'));
      expect(
        utf8.decode(
          await hostCipher.open('data', answer.sequence, answer.payload),
        ),
        'answer',
      );
    },
  );
}
