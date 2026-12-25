import 'identity.dart';

/// 配对申请的签名对象。字段顺序固定，两端与中继都用同一段文本拼接：
/// 带 `clientRole` 走 v2 并在末尾追加角色行，不带走 v1。
///
/// 与 TypeScript `pairingRequestSigningPayload`（packages/shared/src/paired-devices/contract.ts）
/// 和 Go `pairingSigningPayload`（services/device-relay/main.go）逐字节一致；
/// 由跨语言黄金样例的三份合同测试共同钉住。
String pairingRequestSigningPayload({
  required String deviceId,
  required String displayName,
  required String appVersion,
  required String publicKey,
  String? clientRole,
}) {
  return [
    clientRole != null ? 'zcode-paired-pair/v2' : 'zcode-paired-pair/v1',
    deviceId,
    displayName,
    'android',
    appVersion,
    publicKey,
    ?clientRole,
  ].join('\n');
}

/// 手机发起配对的申请内容。局域网直连与经中继两条路径共用这一份构造，
/// 保证 requester 的字段、键顺序与签名完全相同。
///
/// `platform` 固定为 android，`clientRole` 固定为 controller：手机只作为控制端，
/// 角色属于签名身份。`productId` 声明 Fenjue source-server 产品，目标端逐条检查；它不在
/// v2 签名载荷中，以保持现有跨版本签名合同。
Future<Map<String, dynamic>> buildPairingRequest({
  required DeviceIdentity identity,
  required String displayName,
  required String appVersion,
  required String pairRequestId,
  required int requestedAt,
  String? pairingToken,
}) async {
  final requester = <String, Object>{
    'deviceId': identity.deviceId,
    'displayName': displayName,
    'platform': 'android',
    'appVersion': appVersion,
    'publicKey': identity.publicKey,
    'productId': 'fenjue',
    'clientRole': 'controller',
  };
  final signature = await identity.sign(
    pairingRequestSigningPayload(
      deviceId: identity.deviceId,
      displayName: displayName,
      appVersion: appVersion,
      publicKey: identity.publicKey,
      clientRole: 'controller',
    ),
  );
  return <String, dynamic>{
    'pairRequestId': pairRequestId,
    'requester': requester,
    'requestedAt': requestedAt,
    'signature': signature,
    'pairingToken': ?pairingToken,
  };
}
