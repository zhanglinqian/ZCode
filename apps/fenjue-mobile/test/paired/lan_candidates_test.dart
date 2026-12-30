// 局域网地址是候选，不是事实（docs/paired-devices/README.md §4「局域网地址是候选」）。
//
// 修复原因（2026-12-20）：手机的局域网地址只在局域网配对时记一次、永不刷新，经中继配对的记录
// 没有地址，此后每次会话都走中继。这里用回环上的真实 socket 与假桌面端钉住拨号规则：
// - 候选按最近排序逐个试：握手前断开、握手超时都试下一个；
// - 已认证拒绝与验签失败不换路；
// - 局域网总预算用尽后不再试、返回 null（转中继）；
// - 收到地址通告后记录只多出/更新地址字段，其余字段不变；
// - 候选表经 JSON 往返后顺序不变；设备目录只改地址字段，设备不存在时不动存储。
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';
import 'package:fenjue_mobile/paired/byte_stream.dart';
import 'package:fenjue_mobile/paired/device_store.dart';
import 'package:fenjue_mobile/paired/encrypted_stream.dart';
import 'package:fenjue_mobile/paired/frame_codec.dart';
import 'package:fenjue_mobile/paired/identity.dart';
import 'package:fenjue_mobile/paired/lan_candidates.dart';
import 'package:fenjue_mobile/paired/lan_dial.dart';
import 'package:fenjue_mobile/paired/session_crypto.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';

const _xPrefix = [48, 42, 48, 5, 6, 3, 43, 101, 110, 3, 33, 0];
const _edPrefix = [48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0];

/// 身份由种子派生；设备 ID = 公钥 DER 的 SHA-256 前 16 字节（与设备目录的校验一致）。
Future<DeviceIdentity> _identity(List<int> seed) async {
  final pair = await Ed25519().newKeyPairFromSeed(seed);
  final public = await pair.extractPublicKey();
  final der = <int>[..._edPrefix, ...public.bytes];
  final digest = await Sha256().hash(der);
  return DeviceIdentity(
    digest.bytes
        .take(16)
        .map((b) => b.toRadixString(16).padLeft(2, '0'))
        .join(),
    base64Encode(der),
    pair,
  );
}

String _mobileMessage(String own, String peer, String ephemeral) => [
  'zcode-paired-device/hello/v2',
  'mobile',
  own,
  peer,
  ephemeral,
  'web-remote-replayable',
].join('\n');

/// 回环上的假桌面端。`behavior` 决定它对一条连接的回应。
enum _Behavior {
  /// 正常完成握手。
  handshake,

  /// 收到手机的 hello 后关闭，不握手。
  closeBeforeHandshake,

  /// 只收不应（模拟本地 VPN/TUN 就地应答、对端并不可达）。
  silent,

  /// 握手阶段明确拒绝。
  reject,

  /// 用另一把密钥签名（手机按记录里的公钥验签会失败）。
  wrongKey,
}

class _FakeTarget {
  final ServerSocket _server;
  final DeviceIdentity identity;
  final String phoneId;
  final _Behavior behavior;
  int connections = 0;

  _FakeTarget._(this._server, this.identity, this.phoneId, this.behavior) {
    _server.listen(_accept);
  }

  static Future<_FakeTarget> bind(
    DeviceIdentity identity,
    String phoneId,
    _Behavior behavior,
  ) async => _FakeTarget._(
    await ServerSocket.bind(InternetAddress.loopbackIPv4, 0),
    identity,
    phoneId,
    behavior,
  );

  LanEndpoint get endpoint =>
      LanEndpoint(_server.address.address, _server.port);

  void _accept(Socket socket) {
    connections++;
    if (behavior == _Behavior.closeBeforeHandshake) {
      // 收到 hello 后才关：确定性地走「握手前断开」。连接一建立就关的话，客户端可能连
      // Socket.connect 都没返回就被重置，那是另一条路径（TCP 不可达）。
      socket.listen((_) => socket.destroy(), onDone: () {});
      return;
    }
    if (behavior == _Behavior.silent) return;
    _serve(socket);
  }

  Future<void> _serve(Socket socket) async {
    final outgoing = StreamController<Uint8List>();
    outgoing.stream.listen(socket.add, onDone: socket.destroy);
    DeviceSession? session;
    var handshakeSent = false;
    final decoder = FrameDecoder((value) async {
      try {
        if (handshakeSent) {
          await session!.open(jsonDecode((value as Map)['payload'] as String));
          return;
        }
        final hello =
            (value as Map<String, dynamic>)['hello'] as Map<String, dynamic>;
        if (behavior == _Behavior.reject) {
          outgoing.add(
            Uint8List.fromList(
              encodeFrame({'type': 'hello-reject', 'reason': 'revoked'}),
            ),
          );
          await outgoing.close();
          return;
        }
        final ephemeral = await X25519().newKeyPair();
        final public = await ephemeral.extractPublicKey();
        final encoded = base64Encode([..._xPrefix, ...public.bytes]);
        final signing = behavior == _Behavior.wrongKey
            ? await _identity(List.filled(32, 9))
            : identity;
        final signature = await signing.sign(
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
        session = DeviceSession(
          await derive(identity.deviceId, phoneId),
          await derive(phoneId, identity.deviceId),
        );
        handshakeSent = true;
        outgoing.add(
          Uint8List.fromList(
            encodeFrame({
              'type': 'hello',
              'hello': {
                'protocolVersion': 2,
                'clientKind': 'mobile',
                'deviceId': identity.deviceId,
                'peerDeviceId': phoneId,
                'ephemeralPublicKey': encoded,
                'signature': signature,
              },
            }),
          ),
        );
      } catch (_) {
        socket.destroy();
      }
    });
    socket.listen(
      decoder.push,
      onError: (_) => socket.destroy(),
      onDone: () => outgoing.close(),
    );
  }

  Future<void> close() => _server.close();
}

class _MemoryStorage extends FlutterSecureStorage {
  final values = <String, String>{};
  int writes = 0;

  @override
  Future<String?> read({
    required String key,
    AppleOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    AppleOptions? mOptions,
    WindowsOptions? wOptions,
  }) async => values[key];

  @override
  Future<void> write({
    required String key,
    required String? value,
    AppleOptions? iOptions,
    AndroidOptions? aOptions,
    LinuxOptions? lOptions,
    WebOptions? webOptions,
    AppleOptions? mOptions,
    WindowsOptions? wOptions,
  }) async {
    writes++;
    if (value == null) {
      values.remove(key);
    } else {
      values[key] = value;
    }
  }
}

late DeviceIdentity _phone;
late DeviceIdentity _target;

String get _phoneId => _phone.deviceId;
String get _targetId => _target.deviceId;

/// 经存储往返得到一条合法的已配对记录。
Map<String, dynamic> _record({Map<String, dynamic> extra = const {}}) =>
    jsonDecode(
          jsonEncode({
            'deviceId': _targetId,
            'displayName': 'MacBook Air',
            'platform': 'darwin',
            'appVersion': '4.2.5-a.2',
            'publicKey': _target.publicKey,
            'pairedAt': 1760000000000,
            'clientRole': 'controller',
            ...extra,
          }),
        )
        as Map<String, dynamic>;

void main() {
  setUpAll(() async {
    _phone = await _identity(List.generate(32, (i) => 0x40 + i));
    _target = await _identity(List.generate(32, (i) => 0x80 + i));
  });

  Future<EncryptedDeviceStream?> dial(List<_FakeTarget> targets) =>
      dialLanCandidates(
        candidates: targets.map((t) => t.endpoint).toList(),
        identity: _phone,
        peerId: _targetId,
        peerPublicKey: _target.publicKey,
      );

  const vpn = LanEndpoint('10.0.0.1', 50001);
  const tunnel = LanEndpoint('10.1.0.1', 50001);
  const local = LanEndpoint('192.168.51.10', 50001);
  const other = LanEndpoint('192.168.50.11', 50002);
  const candidates = [vpn, tunnel, local, other];

  test('每次按当前前缀稳定分组，换网不改记录且保留动态端口', () {
    expect(prioritizeLanCandidates(candidates, ['192.168.50.20/23']), [
      local,
      other,
      vpn,
      tunnel,
    ]);
    expect(prioritizeLanCandidates(candidates, ['192.168.50.20/24']), [
      other,
      vpn,
      tunnel,
      local,
    ]);
    expect(
      prioritizeLanCandidates(candidates, ['10.1.0.2/30', '192.168.50.20/24']),
      [tunnel, other, vpn, local],
    );
    expect(
      prioritizeLanCandidates(candidates, ['bad', '::1/64', '10.2.0.1/24']),
      candidates,
    );
    expect(prioritizeLanCandidates(candidates, []), candidates);
  });

  test('前两个虚拟网卡会耗尽预算，同网段第三个地址应先握手', () async {
    final good = await _FakeTarget.bind(_target, _phoneId, _Behavior.handshake);
    addTearDown(good.close);
    final tried = <String>[];
    final channel = await dialLanCandidates(
      candidates: candidates,
      prefixes: const ['192.168.50.20/23'],
      identity: _phone,
      peerId: _targetId,
      peerPublicKey: _target.publicKey,
      connect: (host, port) async {
        tried.add(host);
        if (host != local.host) {
          await Future<void>.delayed(const Duration(milliseconds: 1500));
          throw const SocketException('unreachable');
        }
        return LanByteStream.connect(good.endpoint.host, good.endpoint.port);
      },
    );
    if (channel != null) await channel.close();
    expect(tried, [local.host]);
    expect(good.connections, 1);
    expect(channel, isNotNull);
  });

  test('候选按序尝试：握手前断开、握手超时之后，第三个候选握手成功', () async {
    final closed = await _FakeTarget.bind(
      _target,
      _phoneId,
      _Behavior.closeBeforeHandshake,
    );
    final silent = await _FakeTarget.bind(_target, _phoneId, _Behavior.silent);
    final good = await _FakeTarget.bind(_target, _phoneId, _Behavior.handshake);
    addTearDown(() async {
      await closed.close();
      await silent.close();
      await good.close();
    });
    final channel = await dial([closed, silent, good]);
    expect(channel, isNotNull, reason: '前两个候选不可用时应试到第三个');
    expect(closed.connections, 1);
    expect(silent.connections, 1);
    expect(good.connections, 1);
    await channel!.close();
  });

  test('已认证拒绝不换路：第一个候选明确拒绝，第二个能握手也不连', () async {
    final reject = await _FakeTarget.bind(_target, _phoneId, _Behavior.reject);
    final good = await _FakeTarget.bind(_target, _phoneId, _Behavior.handshake);
    addTearDown(() async {
      await reject.close();
      await good.close();
    });
    await expectLater(
      dial([reject, good]),
      throwsA(isA<HandshakeRejected>()),
      reason: '经中继到的是同一台设备、同一个拒绝',
    );
    expect(good.connections, 0);
  });

  test('验签失败不换路：签名的不是记录里的那把公钥', () async {
    final wrong = await _FakeTarget.bind(_target, _phoneId, _Behavior.wrongKey);
    final good = await _FakeTarget.bind(_target, _phoneId, _Behavior.handshake);
    addTearDown(() async {
      await wrong.close();
      await good.close();
    });
    await expectLater(
      dial([wrong, good]),
      throwsA(
        anyOf(isNot(HandshakeTimeout()), isNot(HandshakeConnectionClosed())),
      ),
      reason: '地址只是候选，冒充者过不了公钥校验',
    );
    expect(good.connections, 0);
  });

  test('预算用尽转中继：两个候选各耗 1.5 秒握手时限，第三个不再试', () async {
    final silent = [
      for (var i = 0; i < 2; i++)
        await _FakeTarget.bind(_target, _phoneId, _Behavior.silent),
      await _FakeTarget.bind(_target, _phoneId, _Behavior.handshake),
    ];
    addTearDown(() => Future.wait(silent.map((t) => t.close())));
    final stopwatch = Stopwatch()..start();
    final channel = await dial(silent);
    expect(channel, isNull, reason: '3 秒预算用尽应转中继');
    expect(stopwatch.elapsed, lessThan(const Duration(seconds: 5)));
    expect(silent[2].connections, 0, reason: '超预算后不再试新候选');
  });

  test('没有候选（经中继配对的旧记录）：直接返回 null，不发起连接', () async {
    final good = await _FakeTarget.bind(_target, _phoneId, _Behavior.handshake);
    addTearDown(() => good.close());
    expect(await dial([]), isNull);
    expect(good.connections, 0);
  });

  test('地址通告：新候选排最前，旧候选保留，只多出/更新地址字段', () {
    final record = _record(
      extra: {
        'lanCandidates': [
          {'host': '192.168.1.3', 'port': 47311, 'seenAt': 100},
          {'host': '192.168.60.3', 'port': 47311, 'seenAt': 200},
        ],
        'lanEndpoint': {'host': '192.168.1.3', 'port': 47311},
      },
    );
    final refreshed = withRefreshedLanCandidates(record, [
      const LanEndpoint('10.9.0.5', 47311),
      const LanEndpoint('192.168.60.3', 47311),
    ], 300);
    for (final key in ['deviceId', 'displayName', 'platform', 'publicKey']) {
      expect(refreshed[key], record[key]);
    }
    expect(lanCandidatesOf(refreshed), [
      const LanEndpoint('10.9.0.5', 47311),
      const LanEndpoint('192.168.60.3', 47311),
      const LanEndpoint('192.168.1.3', 47311),
    ], reason: '新收到的在前，保留下来的旧候选沿用原时间、排在后面');
    expect((refreshed['lanCandidates'] as List).map((c) => c['seenAt']), [
      300,
      300,
      100,
    ]);
    expect(refreshed['lanEndpoint'], {
      'host': '10.9.0.5',
      'port': 47311,
    }, reason: '只认 lanEndpoint 的旧代码看到的是最近一条');
    expect(record['lanEndpoint'], {
      'host': '192.168.1.3',
      'port': 47311,
    }, reason: '原记录不被原地修改');
  });

  test('旧记录只有 lanEndpoint：视为单条候选；非法条目被丢弃', () {
    expect(
      lanCandidatesOf({
        'lanEndpoint': {'host': '192.168.60.102', 'port': 47311},
      }),
      [const LanEndpoint('192.168.60.102', 47311)],
    );
    expect(
      lanCandidatesOf({
        'lanCandidates': [
          {'host': 'mac.local', 'port': 47311, 'seenAt': 1},
          {'host': '192.168.60.1', 'port': 0, 'seenAt': 1},
          {'host': '192.168.60.2', 'port': 47311, 'seenAt': 1},
          {'host': '192.168.60.2', 'port': 47311, 'seenAt': 1},
        ],
      }),
      [const LanEndpoint('192.168.60.2', 47311)],
      reason: '不解析主机名、端口须合法、同地址去重',
    );
  });

  test('设备目录：只改地址字段，其余字段与重读结果一致', () async {
    final storage = _MemoryStorage();
    final store = PairedDeviceStore(storage);
    final record = _record();
    await store.save(record);
    // save 之后目录被别处改过名字：刷新地址不能把它盖回去。
    final renamed = {...record, 'displayName': '新名字'};
    await storage.write(
      key: 'fenjue.mobile.paired.devices.v1',
      value: jsonEncode([renamed]),
    );
    await store.refreshLanCandidates(_targetId, [
      const LanEndpoint('192.168.60.102', 47311),
    ]);
    final reread = (await store.list()).single;
    expect(reread['displayName'], '新名字');
    expect(reread['pairedAt'], record['pairedAt']);
    expect(reread['clientRole'], 'controller');
    expect(lanCandidatesOf(reread), [
      const LanEndpoint('192.168.60.102', 47311),
    ]);
    // 再通告一次：JSON 往返后仍是候选，且新地址在前。
    await store.refreshLanCandidates(_targetId, [
      const LanEndpoint('10.9.0.1', 47311),
    ]);
    expect(lanCandidatesOf((await store.list()).single), [
      const LanEndpoint('10.9.0.1', 47311),
      const LanEndpoint('192.168.60.102', 47311),
    ]);
  });

  test('设备目录：设备已被移除或通告为空时不写存储', () async {
    final storage = _MemoryStorage();
    final store = PairedDeviceStore(storage);
    await store.save(_record());
    final writes = storage.writes;
    await store.refreshLanCandidates('f' * 32, [
      const LanEndpoint('192.168.60.102', 47311),
    ]);
    await store.refreshLanCandidates(_targetId, const []);
    expect(storage.writes, writes);
    expect(lanCandidatesOf((await store.list()).single), isEmpty);
  });
}
