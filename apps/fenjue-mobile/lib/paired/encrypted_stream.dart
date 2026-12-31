import 'dart:async';
import 'dart:convert';
import 'dart:developer' as developer;
import 'dart:typed_data';
import 'dart:math';
import 'frame_codec.dart';
import 'identity.dart';
import 'byte_stream.dart';
import 'session_crypto.dart';

/// 传输加密层；不选择Host角色，不拥有业务重试或已接受命令队列。

/// 握手完成前连接就被对端或中间设备关闭，或以传输错误中断。
/// 与「收到 hello 但验签失败」区分开：调用方只对这种情况回落中继（docs/paired-devices §4）。
class HandshakeConnectionClosed implements Exception {
  const HandshakeConnectionClosed();
  @override
  String toString() => '握手完成前设备连接已关闭';
}

/// 握手时限内没有收到对端 hello。
class HandshakeTimeout implements Exception {
  const HandshakeTimeout();
  @override
  String toString() => '等待设备握手超时';
}

/// 目标端在握手阶段明确拒绝（未配对 / 产品不符 / 签名无效…），随后关流。
/// 与 [HandshakeConnectionClosed] 不同：对端可达且已明确说不，**不回落中继**——经中继到的是
/// 同一台设备、同一个拒绝（docs/paired-devices §4「已认证拒绝不换路」）。
/// [reason] 与 `packages/shared/src/paired-devices/session.ts` 的
/// `deviceSessionHelloRejectReasonSchema` 是同一个封闭集合。
class HandshakeRejected implements Exception {
  final String reason;
  const HandshakeRejected(this.reason);
  @override
  String toString() => '设备拒绝握手：$reason';
}

/// 目标端握手拒绝帧里的原因；与桌面端共用同一份枚举（见 [HandshakeRejected]）。
const handshakeRejectReasons = {
  'notPaired',
  'revoked',
  'productMismatch',
  'badSignature',
  'identityMismatch',
  'malformed',
  'unsupportedProtocol',
};

class EncryptedDeviceStream {
  static int _nextConnectionId = 0;
  final DeviceByteStream stream;
  final int _connectionId;
  final String _peerId;
  final String _transport;
  final StreamController<Uint8List> _input = StreamController();
  final Completer<void> _ready = Completer<void>();
  late final StreamSubscription<Uint8List> _subscription;
  DeviceSession? _session;
  Future<void> _receiveTail = Future.value();
  Future<void> _sendTail = Future.value();
  bool _closed = false;
  int _pendingBytes = 0;
  int _sentBytes = 0;
  int _receivedBytes = 0;
  Timer? _heartbeat;
  Timer? _byteSummaryTimer;
  final Stopwatch _clock = Stopwatch();
  int _lastReceivedAt = 0;
  int _pingSentAt = 0;
  String? _pendingHeartbeatNonce;
  EncryptedDeviceStream._(this.stream, this._peerId, this._transport)
    : _connectionId = ++_nextConnectionId;

  Stream<Uint8List> get input => _input.stream;

  static Future<EncryptedDeviceStream> connect({
    required DeviceByteStream stream,
    required DeviceIdentity identity,
    required String peerId,
    required String peerPublicKey,
    required String transport,
    Duration handshakeTimeout = const Duration(seconds: 15),
  }) async {
    final channel = EncryptedDeviceStream._(stream, peerId, transport);
    final own = await DeviceHandshake.create(identity, peerId, mobile: true);
    final decoder = FrameDecoder((value) {
      if (channel._closed) return;
      final size = utf8.encode(jsonEncode(value)).length;
      if (channel._pendingBytes + size > 32 * 1024 * 1024) {
        channel._fail(StateError('加密连接接收缓冲已满'));
        return;
      }
      channel._pendingBytes += size;
      channel._receiveTail = channel._receiveTail
          .then((_) async {
            try {
              if (channel._closed) return;
              if (value is! Map<String, dynamic>) {
                throw const FormatException('非法会话帧');
              }
              if (channel._session == null) {
                // 目标端明确拒绝：只认 {type, reason} 两个键且原因在封闭集合内，否则当作非法帧。
                // 这条帧未经认证，只用来放弃本次连接，不改变任何信任状态。
                if (value['type'] == 'hello-reject') {
                  if (value.length == 2 &&
                      value['reason'] is String &&
                      handshakeRejectReasons.contains(value['reason'])) {
                    throw HandshakeRejected(value['reason'] as String);
                  }
                  throw const FormatException('非法设备握手拒绝帧');
                }
                if (value['type'] != 'hello' ||
                    value['hello'] is! Map<String, dynamic>) {
                  throw const FormatException('缺少设备握手');
                }
                channel._session = await own.complete(
                  peerPublicKey,
                  value['hello'] as Map<String, dynamic>,
                );
                channel._ready.complete();
              } else {
                if (value['type'] != 'data' || value['payload'] is! String) {
                  throw const FormatException('非法加密数据帧');
                }
                final frame = jsonDecode(value['payload'] as String);
                if (frame is! Map<String, dynamic>) {
                  throw const FormatException('非法密文');
                }
                final bytes = await channel._session!.open(frame);
                if (!channel._closed) {
                  final payload = jsonDecode(utf8.decode(bytes));
                  if (payload is Map &&
                      payload['zcode_type'] == 'paired-device-session-pong') {
                    if (payload.length != 2 ||
                        payload['nonce'] is! String ||
                        payload['nonce'] != channel._pendingHeartbeatNonce) {
                      throw const FormatException('非法设备心跳应答');
                    }
                    channel._pendingHeartbeatNonce = null;
                  } else {
                    channel._receivedBytes += bytes.length;
                    channel._input.add(Uint8List.fromList(bytes));
                  }
                }
              }
            } finally {
              channel._pendingBytes -= size;
            }
          })
          .catchError((Object error) {
            channel._fail(error);
          });
    });
    channel._subscription = stream.input.listen(
      (bytes) {
        channel._lastReceivedAt = channel._clock.elapsedMilliseconds;
        try {
          decoder.push(bytes);
        } catch (error) {
          channel._fail(error);
        }
      },
      onError: (Object error) {
        // 握手完成前的传输错误（如连接被重置）与握手前关闭同样处理：对端关闭连接时
        // 本端收到的是 reset 而不是 EOF，只认 EOF 会漏掉这种断开。
        channel._fail(
          channel._ready.isCompleted
              ? error
              : const HandshakeConnectionClosed(),
        );
      },
      // EOF可能紧跟最后一个加密控制帧，必须先排空解密队列，不能抢先丢弃撤销通知。
      // 握手完成前就断开用专门类型报告，让调用方能与验签失败区分开、据此回落中继。
      onDone: () {
        unawaited(
          channel._receiveTail.then((_) {
            channel._fail(
              channel._ready.isCompleted
                  ? StateError('设备连接已断开')
                  : const HandshakeConnectionClosed(),
            );
          }),
        );
      },
    );
    try {
      stream.write(encodeFrame({'type': 'hello', 'hello': own.hello}));
      // 本地 VPN/TUN 会就地应答连接请求，连接成功不代表对端可达；握手时限内没收到 hello
      // 以专门类型报告，调用方据此回落中继。
      await channel._ready.future.timeout(
        handshakeTimeout,
        onTimeout: () => throw const HandshakeTimeout(),
      );
      channel._startHeartbeat();
      return channel;
    } catch (_) {
      await channel.close();
      rethrow;
    }
  }

  void _startHeartbeat() {
    _clock.start();
    _heartbeat = Timer.periodic(
      const Duration(seconds: 10),
      (_) => _heartbeatTick(Random.secure()),
    );
    // 长时间在线连接可能数小时不关闭，仅在关闭时输出无法观测小时级承载字节占比；
    // 存活期间按固定周期输出累计快照，关闭时仍输出最终汇总（同一连接为累计值）。
    _byteSummaryTimer = Timer.periodic(const Duration(hours: 1), (_) {
      if (_closed || _session == null) return;
      _logByteSummary('interval');
    });
  }

  void _logByteSummary(String trigger) {
    developer.log(
      'paired-device session byte summary connectionId=$_connectionId '
      'peer=$_peerId transport=$_transport trigger=$trigger sentBytes=$_sentBytes '
      'receivedBytes=$_receivedBytes durationMs=${_clock.elapsedMilliseconds}',
      name: 'paired-device-session',
    );
  }

  /// App 从后台回到前台时调用。切回前台不再主动断开连接（2026-12-20 起），连接是否
  /// 失效交给心跳判定；这里只是让判定尽早开始，而不是最多再等一个心跳周期。
  ///
  /// 有待应答的 ping 时保留它、只把计时起点刷新到当前：pong 的 nonce 必须与待应答的
  /// ping 一致，否则按非法应答关闭连接——若在这里换一个新 nonce，后台前那个 ping 迟到的
  /// pong 会把还活着的连接判死。刷新计时同时消除了「刚好在 ping 未应答时切后台，恢复后
  /// 第一拍按后台前的时间戳立刻判死」的边界。
  // 网络波动可能连续回调，不能像前台恢复那样反复刷新超时时间。
  void onNetworkChanged() {
    if (_heartbeat != null && _pendingHeartbeatNonce == null) {
      _heartbeatTick(Random.secure());
    }
  }

  void onForeground() {
    // 心跳在握手完成后才启动；握手未完成时不发送，避免把未就绪当成失败。
    if (_heartbeat == null) return;
    if (_pendingHeartbeatNonce != null) {
      _pingSentAt = _clock.elapsedMilliseconds;
      return;
    }
    _heartbeatTick(Random.secure());
  }

  void _heartbeatTick(Random random) {
    if (_closed) return;
    final now = _clock.elapsedMilliseconds;
    if (_pendingHeartbeatNonce != null) {
      // TCP黑洞不会产生EOF；用连接心跳检测静默失联。传输中有字节则允许大帧继续排空。
      if (now - _pingSentAt >= 20000 && now - _lastReceivedAt >= 20000) {
        _fail(StateError('设备心跳超时'));
      }
      return;
    }
    final nonce = List.generate(
      16,
      (_) => random.nextInt(256).toRadixString(16).padLeft(2, '0'),
    ).join();
    _pendingHeartbeatNonce = nonce;
    _pingSentAt = now;
    unawaited(
      send(
        Uint8List.fromList(
          utf8.encode(
            jsonEncode({
              'zcode_type': 'paired-device-session-ping',
              'nonce': nonce,
            }),
          ),
        ),
      ).catchError((Object error) {
        _fail(error);
      }),
    );
  }

  Future<void> send(Uint8List bytes) {
    final copy = Uint8List.fromList(bytes);
    final result = _sendTail.then((_) async {
      if (_closed || _session == null) throw StateError('加密连接未就绪');
      final sealed = await _session!.seal(copy);
      if (_closed) throw StateError('加密连接已关闭');
      stream.write(
        encodeFrame({'type': 'data', 'payload': jsonEncode(sealed)}),
      );
      _sentBytes += copy.lengthInBytes;
    });
    _sendTail = result.catchError((Object error) {
      _fail(error);
    });
    return result;
  }

  void _fail(Object error) {
    if (_closed) return;
    if (!_ready.isCompleted) {
      _ready.completeError(error);
    } else {
      _input.addError(error);
    }
    unawaited(close());
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    _heartbeat?.cancel();
    _byteSummaryTimer?.cancel();
    _clock.stop();
    if (_session != null) {
      _logByteSummary('close');
    }
    await _subscription.cancel();
    await stream.close();
    unawaited(_input.close());
  }
}
