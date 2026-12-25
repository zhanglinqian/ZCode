import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'identity.dart';
import 'p2p_contract.dart';

/// 一条已鉴权连接的消息传输。重连由上层 connection owner 管理。
class RelayTransport {
  final WebSocket _socket;
  final DeviceIdentity _identity;
  final StreamController<Map<String, dynamic>> _messages =
      StreamController.broadcast();
  final Completer<void> _authenticated = Completer<void>();
  late final StreamSubscription<dynamic> _subscription;
  Timer? _heartbeat;
  bool _closed = false;
  RelayTransport._(this._socket, this._identity);

  Stream<Map<String, dynamic>> get messages => _messages.stream;

  static Future<RelayTransport> connect({
    required Uri endpoint,
    required DeviceIdentity identity,
    required String displayName,
    required String appVersion,
    bool allowInsecureForDevelopment = false,
  }) async {
    if (endpoint.scheme != 'wss' &&
        !(allowInsecureForDevelopment && endpoint.scheme == 'ws')) {
      throw ArgumentError('中继必须使用 WSS');
    }
    final socket = await WebSocket.connect(
      endpoint.toString(),
    ).timeout(const Duration(seconds: 15));
    socket.pingInterval = const Duration(seconds: 20);
    final transport = RelayTransport._(socket, identity);
    transport._subscription = socket.listen(
      transport._receive,
      onError: (Object error) => transport._finish(error),
      onDone: () => transport._finish(StateError('中继连接已断开')),
    );
    try {
      final random = Random.secure();
      final nonce = base64Encode(List.generate(16, (_) => random.nextInt(256)));
      final timestamp = DateTime.now().millisecondsSinceEpoch;
      final signature = await identity.sign(
        'zcode-paired-relay-auth/v1\n${identity.deviceId}\n$nonce\n$timestamp',
      );
      transport.send({
        'type': 'auth',
        'deviceId': identity.deviceId,
        'role': 'host',
        'nonce': nonce,
        'timestamp': timestamp,
        'signature': signature,
        'device': {
          'displayName': displayName,
          'platform': 'android',
          'appVersion': appVersion,
          'publicKey': identity.publicKey,
        },
      });
      await transport._authenticated.future.timeout(
        const Duration(seconds: 15),
      );
      transport.send({
        'type': 'p2p-capability',
        'version': p2pProtocolVersion,
        'signature': await identity.sign(
          p2pCapabilitySigningPayload(
            identity.deviceId,
            p2pProtocolVersion,
            'host',
          ),
        ),
      });
      transport._heartbeat = Timer.periodic(const Duration(seconds: 20), (_) {
        transport.send({
          'type': 'ping',
          'clientTs': DateTime.now().millisecondsSinceEpoch,
        });
      });
      return transport;
    } catch (_) {
      await transport.close();
      rethrow;
    }
  }

  Future<void> sendP2PSignal(
    String targetDeviceId,
    P2PSignalFields fields,
  ) async {
    if (!RegExp(r'^[0-9a-f]{32}$').hasMatch(targetDeviceId) ||
        !validP2PNegotiationId(fields.negotiationId) ||
        fields.sequence < 0 ||
        fields.sequence > 64 ||
        !{'init', 'accept', 'data', 'cancel'}.contains(fields.kind) ||
        fields.payload.isEmpty ||
        fields.payload.length > 128 * 1024 ||
        fields.expiresAt < fields.issuedAt ||
        fields.expiresAt - fields.issuedAt > 10000) {
      throw const FormatException('P2P 协商信令无效');
    }
    final payload = p2pSignalSigningPayload(
      sourceDeviceId: _identity.deviceId,
      targetDeviceId: targetDeviceId,
      role: 'host',
      fields: fields,
    );
    send({
      'type': 'p2p-signal',
      'targetDeviceId': targetDeviceId,
      ...fields.toJson(),
      'signature': await _identity.sign(payload),
    });
  }

  void _receive(dynamic raw) {
    try {
      if (raw is! String || raw.length > 1024 * 1024) {
        throw const FormatException('非法中继消息');
      }
      final message = jsonDecode(raw);
      if (message is! Map<String, dynamic> || message['type'] is! String) {
        throw const FormatException('非法中继消息');
      }
      if (!_authenticated.isCompleted) {
        if (message['type'] != 'auth_ack') throw StateError('中继鉴权失败');
        _authenticated.complete();
        return;
      }
      _messages.add(message);
    } catch (error) {
      _finish(error);
      unawaited(_socket.close());
    }
  }

  void send(Map<String, Object?> message) {
    if (_closed) throw StateError('中继连接已关闭');
    final encoded = jsonEncode(message);
    if (encoded.length > 1024 * 1024) throw const FormatException('中继消息过大');
    _socket.add(encoded);
  }

  void _finish(Object error) {
    if (_closed) return;
    _closed = true;
    _heartbeat?.cancel();
    if (!_authenticated.isCompleted) {
      _authenticated.completeError(error);
    } else {
      _messages.addError(error);
    }
    unawaited(_messages.close());
  }

  Future<void> close() async {
    _heartbeat?.cancel();
    await _subscription.cancel();
    await _socket.close();
    _finish(StateError('中继连接已关闭'));
  }
}
