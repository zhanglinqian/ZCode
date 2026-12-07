import 'dart:async';
import 'byte_stream.dart';
import 'frame_codec.dart';
import 'identity.dart';
import 'pairing_client.dart' show newRequestId;
import 'pairing_code.dart';

/// null只表示申请没有送达且所有直连地址不可达；发送申请后收到过对端字节的任何失败均抛出。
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
  // 连接建好后一个字节都没收到就断开：以「从未送达」完成（docs/paired-devices §4）。
  final unreached = Completer<Map<String, dynamic>?>();
  var receivedAny = false;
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
      receivedAny = true;
      try {
        decoder.push(bytes);
      } catch (error) {
        if (!result.isCompleted) result.completeError(error);
      }
    },
    onError: (Object error) {
      if (result.isCompleted || unreached.isCompleted) return;
      // 同 onDone：连接被重置但从未收到字节，也算未送达。
      if (!receivedAny) {
        unreached.complete(null);
        return;
      }
      result.completeError(error);
    },
    onDone: () {
      // 连接被重置时 onError 之后还会触发 onDone，两个完成方都要判重。
      if (result.isCompleted || unreached.isCompleted) return;
      // 本地 VPN/TUN 会就地应答连接请求，connect 成功后申请根本到不了电脑，代理约 5 秒
      // 才关闭这条假连接。此时一个字节都没收到，按「未送达」处理，交回调用方回落中继配对；
      // 收到过字节说明对端真实存在，仍按配对失败处理。
      if (!receivedAny) {
        unreached.complete(null);
        return;
      }
      result.completeError(StateError('电脑关闭配对连接'));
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
        'code': code.toLanPairingCode(),
      }),
    );
    return await Future.any([
      result.future.timeout(const Duration(seconds: 65)),
      unreached.future,
    ]);
  } finally {
    await subscription.cancel();
    await stream.close();
  }
}
