import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';
import 'pairing_client.dart' show newRequestId;
import 'relay_transport.dart';
import 'byte_stream.dart';

/// 一个 streamId 只归创建时的 relay 连接所有，不能转移到重连后的连接。
class RelayByteStream implements DeviceByteStream {
  final RelayTransport relay;
  final String streamId;
  final StreamController<Uint8List> _input = StreamController();
  late final StreamSubscription<Map<String, dynamic>> _subscription;
  bool _closed = false;
  int _pendingBytes = 0;
  RelayByteStream._(this.relay, this.streamId);

  @override
  Stream<Uint8List> get input => _input.stream.map((bytes) {
    _pendingBytes -= bytes.length;
    return bytes;
  });

  static RelayByteStream open(RelayTransport relay, String targetDeviceId) {
    if (!RegExp(r'^[0-9a-f]{32}$').hasMatch(targetDeviceId)) {
      throw ArgumentError('无效目标设备');
    }
    final hex = newRequestId();
    final id =
        '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
    final stream = RelayByteStream._(relay, id);
    stream._subscription = relay.messages.listen(
      stream._receive,
      onError: (Object error) => stream._finish(error),
      onDone: () => stream._finish(StateError('中继连接已断开')),
    );
    try {
      relay.send({
        'type': 'stream-open',
        'streamId': id,
        'targetDeviceId': targetDeviceId,
      });
    } catch (error) {
      stream._subscription.cancel();
      stream._input.close();
      rethrow;
    }
    return stream;
  }

  void _receive(Map<String, dynamic> message) {
    if (_closed) return;
    if (message['type'] == 'error') {
      final error = message['error'];
      if (error is Map && error['requestId'] == streamId) {
        _finish(StateError('中继拒绝建立设备连接'));
      }
      return;
    }
    if (message['streamId'] != streamId) return;
    if (message['type'] == 'stream-close') {
      _finish(StateError('对端关闭连接'));
    } else if (message['type'] == 'stream-frame') {
      try {
        final encoded = message['data'];
        if (encoded is! String || encoded.length > 720 * 1024) {
          throw const FormatException('非法中继数据帧');
        }
        final bytes = base64Decode(encoded);
        if (bytes.isEmpty || bytes.length > 512 * 1024) {
          throw const FormatException('中继数据帧大小非法');
        }
        // WebView暂停消费时必须限制内存；不能无限缓存远端字节。
        if (_pendingBytes + bytes.length > 32 * 1024 * 1024) {
          throw StateError('设备连接接收缓冲已满');
        }
        _pendingBytes += bytes.length;
        _input.add(bytes);
      } catch (error) {
        _finish(error);
      }
    }
  }

  @override
  void write(List<int> bytes) {
    if (_closed) throw StateError('设备连接已关闭');
    if (bytes.length > 25 * 1024 * 1024 + 4) throw ArgumentError('帧过大');
    for (var offset = 0; offset < bytes.length; offset += 512 * 1024) {
      final end = (offset + 512 * 1024).clamp(0, bytes.length);
      relay.send({
        'type': 'stream-frame',
        'streamId': streamId,
        'data': base64Encode(bytes.sublist(offset, end)),
      });
    }
  }

  void _finish(Object error) {
    if (_closed) return;
    _closed = true;
    try {
      relay.send({'type': 'stream-close', 'streamId': streamId});
    } catch (_) {
      // 中继断开时没有可用的通知承载。
    }
    _input.addError(error);
    unawaited(_input.close());
    unawaited(_subscription.cancel());
  }

  @override
  Future<void> close() async {
    if (_closed) return;
    try {
      relay.send({'type': 'stream-close', 'streamId': streamId});
    } finally {
      _closed = true;
      await _subscription.cancel();
      unawaited(_input.close());
    }
  }
}
