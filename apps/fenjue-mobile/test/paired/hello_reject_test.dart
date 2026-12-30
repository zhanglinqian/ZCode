// 握手拒绝原因回传——Android 发起端。
//
// 桌面目标端校验本端 hello 失败时先回 { type: "hello-reject", reason } 再关流
// （packages/shared/src/paired-devices/session.ts 的 deviceSessionHelloRejectFrameSchema）。
// 本端必须把它当成「明确被拒」，而不是「握手前断开」：后者会让调用方回落中继，
// 而对端可达且已明确说不，换路没有意义（docs/paired-devices §4「已认证拒绝不换路」）。
//
// 不变量：
// - 合法拒绝帧 → HandshakeRejected，带原因；不是 HandshakeConnectionClosed / HandshakeTimeout。
// - 伪造或残缺的拒绝帧（未知原因、多余键）不是拒绝，按非法帧处理，同样不回落。
// - 原因集合与桌面端的七类一致。
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:fenjue_mobile/paired/byte_stream.dart';
import 'package:fenjue_mobile/paired/encrypted_stream.dart';
import 'package:fenjue_mobile/paired/frame_codec.dart';
import 'package:fenjue_mobile/paired/identity.dart';
import 'package:flutter_test/flutter_test.dart';

/// 由测试脚本化的对端字节流：本端写出 hello 时，对端按脚本回帧。
class _ScriptedPeer implements DeviceByteStream {
  final StreamController<Uint8List> _incoming = StreamController<Uint8List>();
  final List<Map<String, dynamic>> received = [];
  final List<Map<String, dynamic>> _replies;
  bool closed = false;

  /// [replies] 是本端 hello 到达后对端依次回出的帧；回完后对端关流。
  _ScriptedPeer(this._replies);

  @override
  Stream<Uint8List> get input => _incoming.stream;

  @override
  void write(List<int> bytes) {
    final decoder = FrameDecoder((value) {
      received.add(value as Map<String, dynamic>);
      if (received.length != 1) return; // 只对第一帧（本端 hello）回应
      for (final reply in _replies) {
        _incoming.add(Uint8List.fromList(encodeFrame(reply)));
      }
      unawaited(_incoming.close());
    });
    decoder.push(bytes);
  }

  @override
  Future<void> close() async {
    closed = true;
  }
}

final _seed = List<int>.generate(32, (i) => 0x40 + i);
const _edPrefix = [48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0];

Future<DeviceIdentity> _identity() async {
  final pair = await Ed25519().newKeyPairFromSeed(_seed);
  final public = await pair.extractPublicKey();
  return DeviceIdentity(
    List<String>.generate(32, (_) => 'a').join(),
    base64Encode([..._edPrefix, ...public.bytes]),
    pair,
  );
}

/// 走一遍握手，返回抛出的异常；成功则关闭并返回 null。
Future<Object?> _connect(_ScriptedPeer peer, DeviceIdentity identity) async {
  try {
    final channel = await EncryptedDeviceStream.connect(
      stream: peer,
      identity: identity,
      peerId: List<String>.generate(32, (_) => 'b').join(),
      peerPublicKey: 'unused-in-these-scenarios',
      transport: 'relay',
      handshakeTimeout: const Duration(seconds: 2),
    );
    await channel.close();
    return null;
  } catch (error) {
    return error;
  }
}

/// 三种握手异常的互斥分类，断言用。
String _classify(Object? error) => switch (error) {
  HandshakeRejected() => 'rejected',
  HandshakeConnectionClosed() => 'closed',
  HandshakeTimeout() => 'timeout',
  FormatException() => 'format',
  _ => 'other',
};

void main() {
  late DeviceIdentity identity;

  setUpAll(() async => identity = await _identity());

  test('合法拒绝帧 → HandshakeRejected，带原因，不是握手前断开或超时', () async {
    for (final reason in handshakeRejectReasons) {
      final peer = _ScriptedPeer([
        {'type': 'hello-reject', 'reason': reason},
      ]);
      final error = await _connect(peer, identity);
      expect(_classify(error), 'rejected', reason: reason);
      expect((error as HandshakeRejected).reason, reason);
      // 本端确实先发出了自己的 hello，拒绝帧是握手进行中到达的
      expect(peer.received.single['type'], 'hello');
      expect(peer.closed, isTrue);
    }
  });

  test('多余键的拒绝帧不是拒绝：按非法帧处理，同样不回落', () async {
    final peer = _ScriptedPeer([
      {'type': 'hello-reject', 'reason': 'notPaired', 'message': 'x'},
    ]);
    final error = await _connect(peer, identity);
    expect(_classify(error), 'format');
  });

  test('未知原因的拒绝帧不是拒绝：按非法帧处理', () async {
    final peer = _ScriptedPeer([
      {'type': 'hello-reject', 'reason': 'hostDown'},
    ]);
    final error = await _connect(peer, identity);
    expect(_classify(error), 'format');
  });

  test('对端不回任何帧直接关流仍是握手前断开（旧目标端的行为，可回落）', () async {
    final peer = _ScriptedPeer([]);
    final error = await _connect(peer, identity);
    expect(_classify(error), 'closed');
  });

  test('拒绝原因集合与桌面端的七类一致', () {
    expect(
      handshakeRejectReasons,
      unorderedEquals([
        'notPaired',
        'revoked',
        'productMismatch',
        'badSignature',
        'identityMismatch',
        'malformed',
        'unsupportedProtocol',
      ]),
    );
  });
}
