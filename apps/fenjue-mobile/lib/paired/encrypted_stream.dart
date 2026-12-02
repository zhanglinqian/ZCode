import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';
import 'dart:math';
import 'frame_codec.dart';
import 'identity.dart';
import 'byte_stream.dart';
import 'session_crypto.dart';

/// 传输加密层；不选择Host角色，不拥有业务重试或已接受命令队列。
class EncryptedDeviceStream {
  final DeviceByteStream stream;
  final StreamController<Uint8List> _input = StreamController();
  final Completer<void> _ready = Completer<void>();
  late final StreamSubscription<Uint8List> _subscription;
  DeviceSession? _session;
  Future<void> _receiveTail = Future.value();
  Future<void> _sendTail = Future.value();
  bool _closed = false;
  int _pendingBytes = 0;
  Timer? _heartbeat;
  final Stopwatch _clock = Stopwatch();
  int _lastReceivedAt = 0;
  int _pingSentAt = 0;
  String? _pendingHeartbeatNonce;
  EncryptedDeviceStream._(this.stream);

  Stream<Uint8List> get input => _input.stream;

  static Future<EncryptedDeviceStream> connect({
    required DeviceByteStream stream,
    required DeviceIdentity identity,
    required String peerId,
    required String peerPublicKey,
  }) async {
    final channel = EncryptedDeviceStream._(stream);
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
      onError: channel._fail,
      // EOF可能紧跟最后一个加密控制帧，必须先排空解密队列，不能抢先丢弃撤销通知。
      onDone: () {
        unawaited(
          channel._receiveTail.then((_) {
            channel._fail(StateError('设备连接已断开'));
          }),
        );
      },
    );
    try {
      stream.write(encodeFrame({'type': 'hello', 'hello': own.hello}));
      await channel._ready.future.timeout(const Duration(seconds: 15));
      channel._startHeartbeat();
      return channel;
    } catch (_) {
      await channel.close();
      rethrow;
    }
  }

  void _startHeartbeat() {
    _clock.start();
    final random = Random.secure();
    _heartbeat = Timer.periodic(const Duration(seconds: 10), (_) {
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
    });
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
    _clock.stop();
    await _subscription.cancel();
    await stream.close();
    unawaited(_input.close());
  }
}
