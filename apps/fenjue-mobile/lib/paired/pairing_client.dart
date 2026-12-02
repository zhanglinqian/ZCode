import 'dart:async';
import 'dart:math';
import 'identity.dart';
import 'pairing_code.dart';
import 'relay_transport.dart';

String newRequestId() {
  final random = Random.secure();
  return List.generate(
    16,
    (_) => random.nextInt(256).toRadixString(16).padLeft(2, '0'),
  ).join();
}

/// 一次申请唯一关联；批准结果交给调用者持久化后才可展示成功。
Future<Map<String, dynamic>> requestRelayPairing({
  required RelayTransport relay,
  required DeviceIdentity identity,
  required PairingCode code,
  required String displayName,
  required String appVersion,
}) async {
  final shortCode = code.relayCode;
  if (shortCode == null) throw StateError('该配对码没有中继路由，请在同一局域网连接');
  final expiresAt = code.expiresAt;
  if (expiresAt != null && DateTime.now().millisecondsSinceEpoch >= expiresAt) {
    throw StateError('配对码已过期');
  }
  if (identity.deviceId == code.deviceId) throw StateError('不能配对本机');
  final requestId = newRequestId();
  final pairRequestId = newRequestId();
  final requester = <String, Object>{
    'deviceId': identity.deviceId,
    'displayName': displayName,
    'platform': 'android',
    'appVersion': appVersion,
    'publicKey': identity.publicKey,
    'clientRole': 'controller',
  };
  final signature = await identity.sign(
    [
      'zcode-paired-pair/v2',
      identity.deviceId,
      displayName,
      'android',
      appVersion,
      identity.publicKey,
      'controller',
    ].join('\n'),
  );
  final result = Completer<Map<String, dynamic>>();
  late final StreamSubscription<Map<String, dynamic>> subscription;
  subscription = relay.messages.listen(
    (message) {
      if (result.isCompleted) return;
      if (message['type'] == 'error') {
        final error = message['error'];
        if (error is Map && error['requestId'] == requestId) {
          result.completeError(StateError('配对请求被中继拒绝'));
        }
        return;
      }
      if (message['type'] != 'pair-result' ||
          message['pairRequestId'] != pairRequestId) {
        return;
      }
      final outcome = message['outcome'];
      if (outcome == 'delivered') return;
      if (outcome != 'accepted') {
        result.completeError(StateError('配对未获批准或已过期'));
        return;
      }
      final peer = message['peer'];
      if (peer is! Map<String, dynamic> ||
          peer['deviceId'] != code.deviceId ||
          peer['publicKey'] is! String ||
          peer['displayName'] is! String ||
          peer['platform'] is! String ||
          peer['pairedAt'] is! int) {
        // 返回设备必须绑定统一码目标，防止错误关联申请后信任另一台设备。
        result.completeError(const FormatException('配对返回的设备与目标不一致'));
        return;
      }
      result.complete(Map<String, dynamic>.unmodifiable(peer));
    },
    onError: (Object error) {
      if (!result.isCompleted) result.completeError(error);
    },
    onDone: () {
      if (!result.isCompleted) result.completeError(StateError('配对连接已关闭'));
    },
  );
  try {
    relay.send({
      'type': 'pair-request',
      'requestId': requestId,
      'code': shortCode,
      'request': {
        'pairRequestId': pairRequestId,
        'requester': requester,
        'requestedAt': DateTime.now().millisecondsSinceEpoch,
        'signature': signature,
        'pairingToken': code.token,
      },
    });
    return await result.future.timeout(const Duration(seconds: 70));
  } finally {
    await subscription.cancel();
  }
}
