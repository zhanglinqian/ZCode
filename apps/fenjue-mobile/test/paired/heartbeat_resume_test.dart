// 切回前台保持连接（docs/mobile/flutter-android-implementation.md「前后台恢复规则」）。
//
// 回到前台不再关闭连接，连接是否失效交给原生心跳判定；EncryptedDeviceStream.onForeground
// 只让判定尽早开始。这里用测试内的「假桌面端」走完整握手，钉住三件事：
// - 没有待应答的 ping 时，onForeground 立即发一个 ping；
// - 有待应答的 ping 时，onForeground 保留它（不换 nonce）、只刷新计时起点，
//   对端回原 nonce 的 pong 后连接仍然可用；
// - 已关闭的连接调用 onForeground 无副作用；pong 的 nonce 不对仍判非法（不放宽）。
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:fenjue_mobile/paired/byte_stream.dart';
import 'package:fenjue_mobile/paired/encrypted_stream.dart';
import 'package:fenjue_mobile/paired/frame_codec.dart';
import 'package:fenjue_mobile/paired/identity.dart';
import 'package:fenjue_mobile/paired/session_crypto.dart';
import 'package:flutter_test/flutter_test.dart';

const _xPrefix = [48, 42, 48, 5, 6, 3, 43, 101, 110, 3, 33, 0];
const _edPrefix = [48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0];

final _seed = List<int>.generate(32, (i) => 0x40 + i);
final _targetSeed = List<int>.generate(32, (i) => 0x80 + i);

Future<DeviceIdentity> _identity(List<int> seed, String id) async {
  final pair = await Ed25519().newKeyPairFromSeed(seed);
  final public = await pair.extractPublicKey();
  return DeviceIdentity(
    id,
    base64Encode([..._edPrefix, ...public.bytes]),
    pair,
  );
}

/// 目标端 hello 的签名消息，与桌面端对手机（协议 v2）的签法一致。
String _mobileMessage(String own, String peer, String ephemeral) => [
  'zcode-paired-device/hello/v2',
  'mobile',
  own,
  peer,
  ephemeral,
  'web-remote-replayable',
].join('\n');

/// 测试内的假桌面端：收到手机的 hello 后完成握手，记录解密出的 ping，并按测试的安排回 pong。
class _FakeTarget implements DeviceByteStream {
  final StreamController<Uint8List> _incoming = StreamController();
  final DeviceIdentity identity;
  final String phoneId;
  final List<String> pings = [];
  final Completer<void> ready = Completer();
  DeviceSession? _session;
  FrameDecoder? _decoder;
  bool closed = false;

  _FakeTarget(this.identity, this.phoneId);

  @override
  Stream<Uint8List> get input => _incoming.stream;

  void _reply(Map<String, Object?> frame) {
    if (closed) return;
    _incoming.add(Uint8List.fromList(encodeFrame(frame)));
  }

  Future<void> _answer(String nonce) async {
    final session = _session!;
    final sealed = await session.seal(
      utf8.encode(
        jsonEncode({
          'zcode_type': 'paired-device-session-pong',
          'nonce': nonce,
        }),
      ),
    );
    _reply({'type': 'data', 'payload': jsonEncode(sealed)});
  }

  /// 回一个 pong；[withNonce] 为空时用收到的那个 nonce。
  Future<void> pong(int pingIndex, {String? withNonce}) =>
      _answer(withNonce ?? pings[pingIndex]);

  Future<void> sendData(String text) async {
    final sealed = await _session!.seal(
      utf8.encode(jsonEncode({'text': text})),
    );
    _reply({'type': 'data', 'payload': jsonEncode(sealed)});
  }

  @override
  void write(List<int> bytes) {
    _decoder ??= FrameDecoder((value) => unawaited(_onFrame(value)));
    _decoder!.push(bytes);
  }

  Future<void> _onFrame(dynamic value) async {
    if (_session != null) {
      final frame = value as Map<String, dynamic>;
      final payload = frame['payload'] as String;
      final opened =
          jsonDecode(utf8.decode(await _session!.open(jsonDecode(payload))))
              as Map<String, dynamic>;
      if (opened['zcode_type'] == 'paired-device-session-ping') {
        pings.add(opened['nonce'] as String);
      }
      return;
    }
    final hello =
        (value as Map<String, dynamic>)['hello'] as Map<String, dynamic>;
    final ephemeral = await X25519().newKeyPair();
    final public = await ephemeral.extractPublicKey();
    final encoded = base64Encode([..._xPrefix, ...public.bytes]);
    final signature = await identity.sign(
      _mobileMessage(identity.deviceId, phoneId, encoded),
    );
    final secret = await X25519().sharedSecretKey(
      keyPair: ephemeral,
      remotePublicKey: SimplePublicKey(
        base64Decode(
          hello['ephemeralPublicKey'] as String,
        ).sublist(_xPrefix.length),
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
    _session = DeviceSession(
      await derive(identity.deviceId, phoneId),
      await derive(phoneId, identity.deviceId),
    );
    _reply({
      'type': 'hello',
      'hello': {
        'protocolVersion': 2,
        'clientKind': 'mobile',
        'deviceId': identity.deviceId,
        'peerDeviceId': phoneId,
        'ephemeralPublicKey': encoded,
        'signature': signature,
      },
    });
    ready.complete();
  }

  @override
  Future<void> close() async {
    closed = true;
  }
}

Future<(EncryptedDeviceStream, _FakeTarget, List<Object>, List<String>)>
_connect() async {
  final phone = await _identity(
    _seed,
    List<String>.generate(32, (_) => 'a').join(),
  );
  final target = await _identity(
    _targetSeed,
    List<String>.generate(32, (_) => 'b').join(),
  );
  final peer = _FakeTarget(target, phone.deviceId);
  final errors = <Object>[];
  final frames = <String>[];
  final channel = await EncryptedDeviceStream.connect(
    stream: peer,
    identity: phone,
    peerId: target.deviceId,
    peerPublicKey: target.publicKey,
    transport: 'relay',
  );
  // input 是单订阅流：收到的数据帧在这里解出 text，供用例断言连接仍然可用。
  channel.input.listen(
    (bytes) =>
        frames.add((jsonDecode(utf8.decode(bytes)) as Map)['text'] as String),
    onError: errors.add,
  );
  await peer.ready.future;
  return (channel, peer, errors, frames);
}

Future<bool> _until(bool Function() condition, {int seconds = 3}) async {
  final deadline = DateTime.now().add(Duration(seconds: seconds));
  while (!condition() && DateTime.now().isBefore(deadline)) {
    await Future<void>.delayed(const Duration(milliseconds: 20));
  }
  return condition();
}

void main() {
  test('没有待应答的 ping：onNetworkChanged 立即发出一个 ping，不等心跳周期', () async {
    final (channel, target, errors, _) = await _connect();
    // 连接刚建立时周期心跳要到第 10 秒才发第一个 ping。
    channel.onNetworkChanged();
    expect(await _until(() => target.pings.length == 1, seconds: 2), isTrue);
    expect(errors, isEmpty);
    await channel.close();
  });

  test('有待应答的 ping：onForeground 保留它不重发，原 nonce 的 pong 仍被接受', () async {
    final (channel, target, errors, frames) = await _connect();
    channel.onForeground();
    expect(await _until(() => target.pings.length == 1, seconds: 2), isTrue);
    channel.onForeground();
    channel.onNetworkChanged();
    // 给重发留出时间：不应出现第二个 ping。
    await Future<void>.delayed(const Duration(milliseconds: 300));
    expect(target.pings, hasLength(1));
    await target.pong(0);
    await target.sendData('still-alive');
    expect(
      await _until(() => frames.contains('still-alive'), seconds: 3),
      isTrue,
      reason: '原 nonce 的 pong 被接受后，连接应继续收到对端数据',
    );
    expect(errors, isEmpty);
    await channel.close();
  });

  test('已关闭的连接：onForeground 无副作用', () async {
    final (channel, target, errors, _) = await _connect();
    await channel.close();
    channel.onForeground();
    await Future<void>.delayed(const Duration(milliseconds: 200));
    expect(target.pings, isEmpty);
    expect(errors, isEmpty);
  });

  test('pong 的 nonce 不对待应答的 ping：仍判非法并关闭连接（不放宽）', () async {
    final (channel, target, errors, _) = await _connect();
    channel.onForeground();
    expect(await _until(() => target.pings.length == 1, seconds: 2), isTrue);
    await target.pong(0, withNonce: 'f' * 32);
    expect(await _until(() => errors.isNotEmpty, seconds: 3), isTrue);
    expect(errors.single, isA<FormatException>());
  });
}
