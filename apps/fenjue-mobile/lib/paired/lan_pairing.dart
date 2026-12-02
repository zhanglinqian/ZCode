import 'dart:async';
import 'byte_stream.dart';
import 'frame_codec.dart';
import 'identity.dart';
import 'pairing_client.dart' show newRequestId;
import 'pairing_code.dart';

/// null只表示申请尚未发出且所有直连地址不可达；发送申请后任何失败均抛出。
Future<Map<String, dynamic>?> requestLanPairing({
  required PairingCode code,
  required DeviceIdentity identity,
  required String displayName,
  required String appVersion,
}) async {
  LanByteStream? stream;
  String? host;
  for (final candidate in code.hosts) {
    try {
      stream = await LanByteStream.connect(candidate, code.port);
      host = candidate;
      break;
    } catch (_) {
      /* 尚未发送申请，可以尝试下一条路由。 */
    }
  }
  if (stream == null) return null;
  final result = Completer<Map<String, dynamic>>();
  final requestId = newRequestId();
  final decoder = FrameDecoder((value) {
    if (result.isCompleted) return;
    if (value is! Map<String, dynamic> ||
        value['type'] != 'pair-result' ||
        value['pairRequestId'] != requestId ||
        value['accepted'] != true) {
      result.completeError(StateError('电脑未批准配对'));
      return;
    }
    final peer = value['device'];
    if (peer is! Map<String, dynamic> || peer['deviceId'] != code.deviceId) {
      result.completeError(const FormatException('配对目标身份不一致'));
      return;
    }
    result.complete({
      ...peer,
      'lanEndpoint': {'host': host, 'port': code.port},
    });
  });
  final subscription = stream.input.listen(
    (bytes) {
      try {
        decoder.push(bytes);
      } catch (error) {
        if (!result.isCompleted) result.completeError(error);
      }
    },
    onError: (Object error) {
      if (!result.isCompleted) result.completeError(error);
    },
    onDone: () {
      if (!result.isCompleted) result.completeError(StateError('电脑关闭配对连接'));
    },
  );
  try {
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
    stream.write(
      encodeFrame({
        'type': 'pair-request',
        'request': {
          'pairRequestId': requestId,
          'requester': {
            'deviceId': identity.deviceId,
            'displayName': displayName,
            'platform': 'android',
            'appVersion': appVersion,
            'publicKey': identity.publicKey,
            'clientRole': 'controller',
          },
          'requestedAt': DateTime.now().millisecondsSinceEpoch,
          'signature': signature,
          'pairingToken': code.token,
        },
        'code': {
          'v': 1,
          'deviceId': code.deviceId,
          'hosts': code.hosts,
          'port': code.port,
          'token': code.token,
          'expiresAt': code.expiresAt,
        },
      }),
    );
    return await result.future.timeout(const Duration(seconds: 65));
  } finally {
    await subscription.cancel();
    await stream.close();
  }
}
