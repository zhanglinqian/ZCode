import 'dart:async';
import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';
import 'package:cryptography/cryptography.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'byte_stream.dart';
import 'identity.dart';
import 'p2p_contract.dart';
import 'p2p_signal_crypto.dart';
import 'relay_transport.dart';

const _p2pTimeout = Duration(seconds: 5);
const _signalTtlMs = 10000;
// 多网卡环境会产生多条 LAN/VPN/虚拟交换机与 srflx candidates；8 项会误拒合法协商。
// 保留所有 ICE 输出至 128 项，仍受 SDP 字节上限和固定协商 deadline 约束。
const _maxCandidates = 128;
const _maxSdpBytes = 64 * 1024;
const _ed25519SpkiPrefix = [48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0];

class DeviceP2PException implements Exception {
  final String code;
  final bool terminal;
  const DeviceP2PException(this.code, {required this.terminal});
  @override
  String toString() => code;
}

String _newNegotiationId() {
  final bytes = List<int>.generate(16, (_) => Random.secure().nextInt(256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  final hex = bytes
      .map((byte) => byte.toRadixString(16).padLeft(2, '0'))
      .join();
  return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
}

/// 自托管 STUN 端口：部署约定（2026-12-28 起线上 relay 监听 3480），与桌面
/// `SELF_HOSTED_STUN_PORT`、relay `RELAY_STUN_LISTEN` 保持一致，改端口需三端同步。
const int _selfHostedStunPort = 3480;

String _stunUrl(Uri relayEndpoint) {
  final host = relayEndpoint.host.contains(':')
      ? '[${relayEndpoint.host}]'
      : relayEndpoint.host;
  return 'stun:$host:$_selfHostedStunPort';
}

class DeviceP2PTransport {
  static Future<DeviceByteStream> connect({
    required RelayTransport relay,
    required Uri relayEndpoint,
    required DeviceIdentity identity,
    required String peerId,
    required String peerPublicKey,
    required String peerProductId,
  }) async {
    if (peerProductId != p2pDeviceProductId) {
      throw const DeviceP2PException(
        'paired-device.p2p.productMismatch',
        terminal: false,
      );
    }
    final attempt = _DeviceP2PAttempt(
      relay: relay,
      stunUrl: _stunUrl(relayEndpoint),
      identity: identity,
      peerId: peerId,
      peerPublicKey: peerPublicKey,
    );
    try {
      return await attempt.connect();
    } catch (_) {
      await attempt.close();
      rethrow;
    }
  }
}

class _DeviceP2PAttempt {
  final RelayTransport relay;
  final String stunUrl;
  final DeviceIdentity identity;
  final String peerId;
  final String peerPublicKey;
  final String negotiationId = _newNegotiationId();
  final StreamController<Map<String, dynamic>> _signals = StreamController();
  late final StreamIterator<Map<String, dynamic>> _signalIterator =
      StreamIterator(_signals.stream);
  StreamSubscription<Map<String, dynamic>>? _relaySubscription;
  Timer? _deadline;
  RTCPeerConnection? _peerConnection;
  RTCDataChannel? _dataChannel;
  P2PSignalCipher? _cipher;
  Completer<void>? _channelOpened;
  bool _closed = false;
  bool _timedOut = false;
  final DateTime _startedAt = DateTime.now();

  _DeviceP2PAttempt({
    required this.relay,
    required this.stunUrl,
    required this.identity,
    required this.peerId,
    required this.peerPublicKey,
  });

  Future<DeviceByteStream> connect() async {
    if (!RegExp(r'^[0-9a-f]{32}$').hasMatch(peerId)) {
      throw const DeviceP2PException(
        'paired-device.p2p.peerIdInvalid',
        terminal: true,
      );
    }
    _relaySubscription = relay.messages.listen(
      _receiveRelayMessage,
      onError: (Object error) => _signals.addError(error),
      onDone: () => _signals.addError(
        const DeviceP2PException(
          'paired-device.p2p.relayClosed',
          terminal: false,
        ),
      ),
    );
    _deadline = Timer(_p2pTimeout, () {
      _timedOut = true;
      _signals.addError(
        const DeviceP2PException('paired-device.p2p.timeout', terminal: false),
      );
      unawaited(_peerConnection?.close());
    });
    try {
      final ephemeral = await createP2PEphemeralKeyPair();
      _ensureActive();
      final init = {
        'version': p2pProtocolVersion,
        'nonce': ephemeral.nonce,
        'ephemeralPublicKey': ephemeral.publicKey,
      };
      await _sendSignal(
        P2PSignalFields(
          negotiationId: negotiationId,
          sequence: 0,
          issuedAt: DateTime.now().millisecondsSinceEpoch,
          expiresAt: DateTime.now().millisecondsSinceEpoch + _signalTtlMs,
          kind: 'init',
          payload: base64Encode(utf8.encode(jsonEncode(init))),
        ),
      );
      final acceptSignal = await _nextSignal();
      await _verifySignal(acceptSignal);
      if (acceptSignal['kind'] != 'accept' || acceptSignal['sequence'] != 0) {
        throw const DeviceP2PException(
          'paired-device.p2p.expectedAccept',
          terminal: true,
        );
      }
      dynamic accept;
      try {
        accept = jsonDecode(
          utf8.decode(base64Decode(acceptSignal['payload'] as String)),
        );
      } catch (_) {
        throw const DeviceP2PException(
          'paired-device.p2p.acceptMalformed',
          terminal: true,
        );
      }
      if (accept is! Map<String, dynamic> ||
          accept['version'] != 1 ||
          accept['initiatorNonce'] != ephemeral.nonce ||
          accept['initiatorEphemeralPublicKey'] != ephemeral.publicKey ||
          accept['responderNonce'] is! String ||
          accept['responderEphemeralPublicKey'] is! String) {
        throw const DeviceP2PException(
          'paired-device.p2p.acceptTranscriptMismatch',
          terminal: true,
        );
      }
      _cipher = await deriveP2PSignalCipher(
        local: ephemeral,
        peerPublicKey: accept['responderEphemeralPublicKey'] as String,
        negotiationId: negotiationId,
        localDeviceId: identity.deviceId,
        peerDeviceId: peerId,
        productId: p2pRelayProductId,
        role: 'host',
        initiatorNonce: ephemeral.nonce,
        responderNonce: accept['responderNonce'] as String,
      );
      _ensureActive();
      final peer = await createPeerConnection({
        'iceServers': [
          {'urls': stunUrl},
        ],
        'iceTransportPolicy': 'all',
      });
      _peerConnection = peer;
      peer.onIceConnectionState = (state) {
        if (!_closed &&
            state == RTCIceConnectionState.RTCIceConnectionStateFailed) {
          _signals.addError(
            const DeviceP2PException(
              'paired-device.p2p.iceFailed',
              terminal: false,
            ),
          );
        }
      };
      final channel = await peer.createDataChannel(
        'zcode-paired-device-v1',
        RTCDataChannelInit()..ordered = true,
      );
      _dataChannel = channel;
      _channelOpened = Completer<void>();
      channel.onDataChannelState = (state) {
        if (state == RTCDataChannelState.RTCDataChannelOpen &&
            !_channelOpened!.isCompleted) {
          _channelOpened!.complete();
        } else if (state == RTCDataChannelState.RTCDataChannelClosed &&
            !_channelOpened!.isCompleted) {
          _channelOpened!.completeError(
            const DeviceP2PException(
              'paired-device.p2p.dataChannelClosed',
              terminal: false,
            ),
          );
        }
      };
      final offer = await peer.createOffer();
      final localOffer = await _setLocalAndWaitForIce(peer, offer);
      _ensureActive();
      final sealedOffer = await _cipher!.seal(
        'data',
        utf8.encode(jsonEncode({'type': 'offer', 'sdp': localOffer.sdp})),
      );
      await _sendSignal(
        P2PSignalFields(
          negotiationId: negotiationId,
          sequence: sealedOffer.sequence,
          issuedAt: DateTime.now().millisecondsSinceEpoch,
          expiresAt: DateTime.now().millisecondsSinceEpoch + _signalTtlMs,
          kind: 'data',
          payload: sealedOffer.payload,
        ),
      );
      final answerSignal = await _nextSignal();
      await _verifySignal(answerSignal);
      final answer = await _openDescription(answerSignal, 'answer');
      await peer.setRemoteDescription(RTCSessionDescription(answer, 'answer'));
      _ensureActive();
      await _channelOpened!.future.timeout(_remaining());
      _ensureActive();
      final stream = _DataChannelByteStream(channel, peer);
      await _completeNegotiation();
      return stream;
    } on DeviceP2PException {
      rethrow;
    } catch (error) {
      if (_timedOut) {
        throw const DeviceP2PException(
          'paired-device.p2p.timeout',
          terminal: false,
        );
      }
      throw DeviceP2PException(
        'paired-device.p2p.connectivityFailure:$error',
        terminal: false,
      );
    }
  }

  Duration _remaining() => _timeRemaining;

  void _ensureActive() {
    if (_closed || _timedOut) {
      throw const DeviceP2PException(
        'paired-device.p2p.timeout',
        terminal: false,
      );
    }
  }

  Future<void> _sendSignal(P2PSignalFields fields) =>
      relay.sendP2PSignal(peerId, fields);

  void _receiveRelayMessage(Map<String, dynamic> message) {
    if (message['type'] == 'error') {
      final error = message['error'];
      if (error is Map && error['requestId'] == negotiationId) {
        final code = error['code']?.toString() ?? 'PROTOCOL';
        final terminal = {
          'AUTH_FAILED',
          'NOT_PAIRED',
          'REVOKED',
          'PROTOCOL',
        }.contains(code);
        _signals.addError(
          DeviceP2PException(
            'paired-device.p2p.relay.$code',
            terminal: terminal,
          ),
        );
      }
      return;
    }
    if (message['type'] == 'p2p-signal' &&
        message['negotiationId'] == negotiationId) {
      _signals.add(message);
    }
  }

  Future<Map<String, dynamic>> _nextSignal() async {
    if (!await _signalIterator.moveNext()) {
      throw const DeviceP2PException(
        'paired-device.p2p.signalClosed',
        terminal: false,
      );
    }
    return _signalIterator.current;
  }

  Future<void> _verifySignal(Map<String, dynamic> message) async {
    final sourceId = message['sourceDeviceId'];
    final targetId = message['targetDeviceId'];
    final sequence = message['sequence'];
    final issuedAt = message['issuedAt'];
    final expiresAt = message['expiresAt'];
    final kind = message['kind'];
    final payload = message['payload'];
    final signature = message['signature'];
    final now = DateTime.now().millisecondsSinceEpoch;
    if (sourceId != peerId ||
        targetId != identity.deviceId ||
        message['negotiationId'] != negotiationId ||
        sequence is! int ||
        sequence < 0 ||
        sequence > 64 ||
        issuedAt is! int ||
        expiresAt is! int ||
        issuedAt > now + 5000 ||
        expiresAt < now ||
        expiresAt < issuedAt ||
        expiresAt - issuedAt > _signalTtlMs ||
        kind is! String ||
        !{'init', 'accept', 'data', 'cancel'}.contains(kind) ||
        payload is! String ||
        payload.isEmpty ||
        signature is! String) {
      throw const DeviceP2PException(
        'paired-device.p2p.signalIdentityInvalid',
        terminal: true,
      );
    }
    late final List<int> publicKey;
    try {
      publicKey = base64Decode(peerPublicKey);
    } catch (_) {
      throw const DeviceP2PException(
        'paired-device.p2p.peerKeyInvalid',
        terminal: true,
      );
    }
    if (publicKey.length != _ed25519SpkiPrefix.length + 32 ||
        !List.generate(
          _ed25519SpkiPrefix.length,
          (index) => publicKey[index] == _ed25519SpkiPrefix[index],
        ).every((matches) => matches)) {
      throw const DeviceP2PException(
        'paired-device.p2p.peerKeyInvalid',
        terminal: true,
      );
    }
    final fields = P2PSignalFields(
      negotiationId: negotiationId,
      sequence: sequence,
      issuedAt: issuedAt,
      expiresAt: expiresAt,
      kind: kind,
      payload: payload,
    );
    final signed = p2pSignalSigningPayload(
      sourceDeviceId: peerId,
      targetDeviceId: identity.deviceId,
      role: 'main',
      fields: fields,
    );
    late final bool valid;
    try {
      valid = await Ed25519().verify(
        utf8.encode(signed),
        signature: Signature(
          base64Decode(signature),
          publicKey: SimplePublicKey(
            publicKey.sublist(_ed25519SpkiPrefix.length),
            type: KeyPairType.ed25519,
          ),
        ),
      );
    } catch (_) {
      throw const DeviceP2PException(
        'paired-device.p2p.signalSignatureInvalid',
        terminal: true,
      );
    }
    if (!valid) {
      throw const DeviceP2PException(
        'paired-device.p2p.signalSignatureInvalid',
        terminal: true,
      );
    }
  }

  Future<String> _openDescription(
    Map<String, dynamic> signal,
    String expectedType,
  ) async {
    if (signal['kind'] != 'data' || signal['sequence'] is! int) {
      throw const DeviceP2PException(
        'paired-device.p2p.signalOrderInvalid',
        terminal: true,
      );
    }
    late final Uint8List bytes;
    try {
      bytes = await _cipher!.open(
        'data',
        signal['sequence'] as int,
        signal['payload'] as String,
      );
    } catch (_) {
      throw const DeviceP2PException(
        'paired-device.p2p.signalAuthenticationFailed',
        terminal: true,
      );
    }
    dynamic value;
    try {
      value = jsonDecode(utf8.decode(bytes));
    } catch (_) {
      throw const DeviceP2PException(
        'paired-device.p2p.sdpMalformed',
        terminal: true,
      );
    }
    if (value is! Map<String, dynamic> ||
        value['type'] != expectedType ||
        value['sdp'] is! String) {
      throw const DeviceP2PException(
        'paired-device.p2p.sdpMalformed',
        terminal: true,
      );
    }
    final sdp = value['sdp'] as String;
    if (utf8.encode(sdp).length > _maxSdpBytes) {
      throw const DeviceP2PException(
        'paired-device.p2p.sdpTooLarge',
        terminal: false,
      );
    }
    if (RegExp(r'^a=candidate:', multiLine: true).allMatches(sdp).length >
        _maxCandidates) {
      throw const DeviceP2PException(
        'paired-device.p2p.candidateLimitExceeded',
        terminal: false,
      );
    }
    return sdp;
  }

  Future<RTCSessionDescription> _setLocalAndWaitForIce(
    RTCPeerConnection peer,
    RTCSessionDescription description,
  ) async {
    final complete = Completer<void>();
    peer.onIceGatheringState = (state) {
      if (state == RTCIceGatheringState.RTCIceGatheringStateComplete &&
          !complete.isCompleted) {
        complete.complete();
      }
    };
    await peer.setLocalDescription(description).timeout(_remaining());
    if (await peer.getIceGatheringState() ==
            RTCIceGatheringState.RTCIceGatheringStateComplete &&
        !complete.isCompleted) {
      complete.complete();
    }
    final maxGatherTime = const Duration(seconds: 2);
    final remaining = _remaining();
    await complete.future.timeout(
      remaining < maxGatherTime ? remaining : maxGatherTime,
    );
    final local = await peer.getLocalDescription();
    if (local?.sdp == null || local!.sdp!.isEmpty) {
      throw const FormatException('paired-device.p2p.sdpMissing');
    }
    final sdp = local.sdp!;
    if (utf8.encode(sdp).length > _maxSdpBytes) {
      throw const DeviceP2PException(
        'paired-device.p2p.sdpTooLarge',
        terminal: false,
      );
    }
    if (RegExp(r'^a=candidate:', multiLine: true).allMatches(sdp).length >
        _maxCandidates) {
      throw const DeviceP2PException(
        'paired-device.p2p.candidateLimitExceeded',
        terminal: false,
      );
    }
    return local;
  }

  Duration get _timeRemaining {
    final deadline = _startedAt.add(_p2pTimeout);
    final remaining = deadline.difference(DateTime.now());
    return remaining.isNegative || remaining == Duration.zero
        ? const Duration(milliseconds: 1)
        : remaining;
  }

  Future<void> _completeNegotiation() async {
    if (_closed) return;
    _closed = true;
    _deadline?.cancel();
    _peerConnection?.onIceConnectionState = null;
    _dataChannel?.onDataChannelState = null;
    await _relaySubscription?.cancel();
    await _signalIterator.cancel();
    await _signals.close();
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    _deadline?.cancel();
    await _relaySubscription?.cancel();
    await _signalIterator.cancel();
    await _signals.close();
    try {
      await _dataChannel?.close();
    } catch (_) {}
    try {
      await _peerConnection?.close();
    } catch (_) {}
  }
}

class _DataChannelByteStream implements DeviceByteStream {
  final RTCDataChannel _channel;
  final RTCPeerConnection _peer;
  final StreamController<Uint8List> _input = StreamController();
  late final StreamSubscription<RTCDataChannelMessage> _messages;
  late final StreamSubscription<RTCDataChannelState> _states;
  Future<void> _sendTail = Future.value();
  int _queuedBytes = 0;
  int _pendingBytes = 0;
  bool _closed = false;

  _DataChannelByteStream(this._channel, this._peer) {
    _messages = _channel.messageStream.listen((message) {
      if (_closed) return;
      if (!message.isBinary) {
        _finish(const FormatException('paired-device.p2p.textFrameRejected'));
        return;
      }
      final bytes = Uint8List.fromList(message.binary);
      if (_pendingBytes + bytes.length > 32 * 1024 * 1024) {
        _finish(StateError('paired-device.p2p.receiveQueueOverflow'));
        return;
      }
      _pendingBytes += bytes.length;
      _input.add(bytes);
    }, onError: (Object error) => _finish(error));
    _states = _channel.stateChangeStream.listen((state) {
      if (state == RTCDataChannelState.RTCDataChannelClosed) {
        _finish(StateError('paired-device.p2p.dataChannelClosed'));
      }
    }, onError: (Object error) => _finish(error));
  }

  @override
  Stream<Uint8List> get input => _input.stream.map((bytes) {
    _pendingBytes -= bytes.length;
    return bytes;
  });

  @override
  void write(List<int> bytes) {
    if (_closed) throw StateError('paired-device.p2p.dataChannelClosed');
    if (bytes.isEmpty) return;
    if (_queuedBytes + bytes.length > 8 * 1024 * 1024) {
      _finish(StateError('paired-device.p2p.sendQueueOverflow'));
      throw StateError('paired-device.p2p.sendQueueOverflow');
    }
    for (var offset = 0; offset < bytes.length; offset += 16 * 1024) {
      final end = min(offset + 16 * 1024, bytes.length);
      final chunk = Uint8List.fromList(bytes.sublist(offset, end));
      _queuedBytes += chunk.length;
      _sendTail = _sendTail
          .then((_) async {
            if (_closed) return;
            await _channel.send(RTCDataChannelMessage.fromBinary(chunk));
          })
          .whenComplete(() => _queuedBytes -= chunk.length)
          .catchError((Object error) {
            _finish(error);
          });
    }
  }

  void _finish(Object error) {
    if (_closed) return;
    _closed = true;
    _input.addError(error);
    unawaited(_input.close());
    unawaited(_messages.cancel());
    unawaited(_states.cancel());
    unawaited(_channel.close().catchError((Object _) {}));
    unawaited(_peer.close().catchError((Object _) {}));
  }

  @override
  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    await _messages.cancel();
    await _states.cancel();
    await _channel.close();
    await _peer.close();
    await _input.close();
  }
}
