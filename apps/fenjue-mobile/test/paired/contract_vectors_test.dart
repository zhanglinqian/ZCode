// 配对设备线格式的跨语言黄金样例——Dart 侧合同测试。
//
// 与 TypeScript（packages/desktop/test/pairedDevicesContractVectors.test.ts）和
// Go 中继（services/device-relay/contract_vectors_test.go）读同一份样例：
// packages/shared/test/fixtures/paired-devices-contract-vectors.json。
//
// 不变量：
// - 本端构造的配对申请必须与样例逐字节一致（签名载荷、JSON 键顺序、签名值）。
// - 样例的 checks 段记录现行行为，包括已知缺陷（手机申请不带 productId）；
//   断言失败说明行为变了，需确认是有意的。
// - 身份由样例的公开测试种子派生，仓库内不含私钥。
import 'dart:convert';
import 'dart:io';

import 'package:cryptography/cryptography.dart';
import 'package:fenjue_mobile/paired/identity.dart';
import 'package:fenjue_mobile/paired/pairing_request.dart';
import 'package:flutter_test/flutter_test.dart';

final Map<String, dynamic> _vectors =
    jsonDecode(
          File(
            '../../packages/shared/test/fixtures/paired-devices-contract-vectors.json',
          ).readAsStringSync(),
        )
        as Map<String, dynamic>;

const _androidSeedHex = '404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f';

/// 从样例的公开测试种子构造身份；公钥必须是样例里记录的那一个。
Future<DeviceIdentity> _androidIdentity() async {
  final pair = await Ed25519().newKeyPairFromSeed(
    List<int>.generate(32, (i) => int.parse(_androidSeedHex.substring(i * 2, i * 2 + 2), radix: 16)),
  );
  final public = await pair.extractPublicKey();
  final der = <int>[48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0, ...public.bytes];
  final publicKey = base64Encode(der);
  expect(publicKey, (_vectors['devices'] as Map<String, dynamic>)['android']['publicKey']);
  return DeviceIdentity(
    (_vectors['devices'] as Map<String, dynamic>)['android']['deviceId'] as String,
    publicKey,
    pair,
  );
}

void main() {
  final androidV2 = (_vectors['requests'] as Map<String, dynamic>)['androidV2'] as Map<String, dynamic>;
  final requester = androidV2['requester'] as Map<String, dynamic>;

  test('合并后的构造与黄金样例逐字节一致', () async {
    final identity = await _androidIdentity();
    final built = await buildPairingRequest(
      identity: identity,
      displayName: requester['displayName'] as String,
      appVersion: requester['appVersion'] as String,
      pairRequestId: androidV2['pairRequestId'] as String,
      requestedAt: androidV2['requestedAt'] as int,
      pairingToken: null,
    );
    // 签名载荷逐字节一致（手机固定带 controller 角色，走 v2）。
    final payload = pairingRequestSigningPayload(
      deviceId: identity.deviceId,
      displayName: requester['displayName'] as String,
      appVersion: requester['appVersion'] as String,
      publicKey: identity.publicKey,
      clientRole: 'controller',
    );
    expect(
      payload,
      (_vectors['checks'] as Map<String, dynamic>)['payload']['androidV2'],
    );
    // 签名值一致（Ed25519 签名是确定性的，同一种子对同一载荷只有一种结果）。
    expect(built['signature'], androidV2['signature']);
    // requester 的键、顺序与值一致。
    expect(
      jsonEncode(built['requester']),
      jsonEncode(requester),
      reason: 'requester 必须与样例逐字节相同（含键顺序）',
    );
    // 整个申请对象序列化后与样例逐字节相同。
    expect(
      jsonEncode(built),
      jsonEncode(androidV2),
      reason: '配对申请必须与样例逐字节相同（含键顺序）',
    );
  });

  test('手机申请不带 productId（现行行为，方案 §8.4 D5）', () {
    // 修复 D5 时先改样例的 productGate，再改申请构造，最后改这条断言。
    expect(requester.containsKey('productId'), false);
    expect(((_vectors['checks'] as Map<String, dynamic>)['productGate'] as Map<String, dynamic>)['androidV2']['fenjue'], false);
  });

  test('clientRole 受签名保护：去掉角色后签名不再匹配 v2 载荷', () async {
    final identity = await _androidIdentity();
    final payloadOfV2 = pairingRequestSigningPayload(
      deviceId: identity.deviceId,
      displayName: requester['displayName'] as String,
      appVersion: requester['appVersion'] as String,
      publicKey: identity.publicKey,
      clientRole: 'controller',
    );
    final tampered = pairingRequestSigningPayload(
      deviceId: identity.deviceId,
      displayName: requester['displayName'] as String,
      appVersion: requester['appVersion'] as String,
      publicKey: identity.publicKey,
      clientRole: null,
    );
    // 去掉角色后载荷退回 v1，不再是原签名的对象。
    expect(tampered.startsWith('zcode-paired-pair/v2\n'), isFalse);
    expect(tampered.startsWith('zcode-paired-pair/v1\n'), isTrue);
    expect(tampered == payloadOfV2, isFalse);
  });
}
