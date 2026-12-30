import 'dart:async';
import 'dart:convert';
import 'dart:developer' as developer;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';
import 'local_web_assets.dart';
import 'transport_icon.dart';
import '../theme.dart';
import 'package:webview_flutter/webview_flutter.dart';
import '../paired/device_identity.dart';
import '../paired/lan_dial.dart';
import '../paired/lan_discovery.dart';
import '../paired/device_p2p.dart';
import '../paired/pairing_client.dart' show newRequestId;
import '../paired/lan_candidates.dart';
import '../paired/relay_transport.dart';
import '../paired/relay_stream.dart';
import '../paired/byte_stream.dart';
import '../paired/encrypted_stream.dart';

String _safeP2PFailureReason(String code) {
  final reason = code.split(':').first;
  return RegExp(r'^paired-device\.p2p\.[a-zA-Z0-9.-]+$').hasMatch(reason)
      ? reason
      : 'paired-device.p2p.connectivityFailure';
}

class RemoteSessionPage extends StatefulWidget {
  final DeviceIdentity identity;
  final Map<String, dynamic> peer;
  final Uri endpoint;
  final Future<void> Function() onRevoked;

  /// 目标端通告了当前的局域网可达地址（已认证会话内）。实现方只更新该记录的地址字段。
  final Future<void> Function(List<LanEndpoint> endpoints)? onEndpoints;

  /// 本次会话实际使用的承载：局域网、P2P 或中继。只在通道建立后调用一次，供设备列表展示。
  final void Function(DeviceTransport transport)? onTransport;
  const RemoteSessionPage({
    super.key,
    required this.identity,
    required this.peer,
    required this.endpoint,
    required this.onRevoked,
    this.onEndpoints,
    this.onTransport,
  });
  @override
  State<RemoteSessionPage> createState() => _RemoteSessionPageState();
}

class _RemoteSessionPageState extends State<RemoteSessionPage>
    with WidgetsBindingObserver {
  final _controller = WebViewController();
  RelayTransport? _relay;
  StreamSubscription<Map<String, dynamic>>? _relayEvents;
  bool _revoked = false;
  StreamSubscription<dynamic>? _networkEvents;
  EncryptedDeviceStream? _channel;
  StreamSubscription<Uint8List>? _incoming;
  Future<void> _commands = Future.value();
  Future<void> _emissions = Future.value();
  int _queuedCommands = 0;
  int _queuedEmissions = 0;
  int _generation = 0;

  /// 对端记录的会话内副本：收到地址通告后立即更新，同一次会话里重连也能用上新地址。
  late Map<String, dynamic> _peer = widget.peer;
  final String _bridgeKey = newRequestId() + newRequestId();
  static const _fileSelectorChannel = MethodChannel(
    'dev.fenjue.mobile/file_selector',
  );
  static const _keepAliveChannel = MethodChannel(
    'dev.fenjue.mobile/session_keepalive',
  );
  String? _error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _networkEvents = const EventChannel('dev.fenjue.mobile/default_network')
        .receiveBroadcastStream()
        .listen(
          (_) {
            if (mounted && !_revoked) _channel?.onNetworkChanged();
          },
          onError: (Object error) {
            developer.log('Default network watch unavailable', error: error);
          },
        );
    unawaited(_initialize());
  }

  Future<void> _startKeepAlive() async {
    try {
      await _keepAliveChannel.invokeMethod<void>('start');
    } catch (error, stackTrace) {
      developer.log(
        'Android session keepalive start failed',
        error: error,
        stackTrace: stackTrace,
      );
    }
  }

  Future<void> _stopKeepAlive() async {
    try {
      await _keepAliveChannel.invokeMethod<void>('stop');
    } catch (error, stackTrace) {
      developer.log(
        'Android session keepalive stop failed',
        error: error,
        stackTrace: stackTrace,
      );
    }
  }

  Future<List<String>> _showFileSelector(FileSelectorParams params) async {
    if (!mounted || _revoked || params.mode == FileSelectorMode.save) {
      return const [];
    }

    try {
      final uris = await _fileSelectorChannel.invokeListMethod<String>('open', {
        'acceptTypes': params.acceptTypes,
        'allowMultiple': params.mode == FileSelectorMode.openMultiple,
      });
      if (!mounted || _revoked) return const [];
      final selected = uris ?? const <String>[];
      if (selected.any((value) => Uri.tryParse(value)?.scheme != 'content')) {
        developer.log('Android file selector returned a non-content URI');
        return const [];
      }
      return selected;
    } catch (error, stackTrace) {
      developer.log(
        'Android file selector failed',
        error: error,
        stackTrace: stackTrace,
      );
      return const [];
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // 修复原因（2026-12-20）：这里原先在回到前台时无条件关闭连接并向网页发 closed，
    // 网页随即重连——每次切后台再切回都重新连接。现在回到前台保持连接，是否失效交给
    // 原生心跳判定（10 秒 ping、20 秒静默即失联，关闭后仍走原有的 closed 恢复路径）；
    // onForeground 只让判定尽早开始。连接只在网页发出 leave 与页面释放时主动关闭。
    if (state == AppLifecycleState.resumed) _channel?.onForeground();
  }

  Future<void> _initialize() async {
    // Android后台网络策略会销毁普通后台进程的TCP socket；先启动会话期FGS再加载连接。
    await _startKeepAlive();
    if (!mounted) return;
    try {
      final origin = await LocalWebAssets.originFor(
        widget.peer['deviceId'] as String,
      );
      final userAgent = await _controller.getUserAgent();
      final version = RegExp(r'Chrome/(\d+)').firstMatch(userAgent ?? '');
      if (version != null && int.parse(version.group(1)!) < 111) {
        if (mounted) {
          setState(
            () => _error = '请先更新 Android System WebView 或 Chrome（需要 111 及以上版本）',
          );
        }
        return;
      }
      await _controller.setJavaScriptMode(JavaScriptMode.unrestricted);
      await _controller.setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (request) {
            final uri = Uri.tryParse(request.url);
            return uri?.origin == origin.origin
                ? NavigationDecision.navigate
                : NavigationDecision.prevent;
          },
        ),
      );
      final platformController = _controller.platform;
      if (platformController is AndroidWebViewController) {
        // 未接管 Android file chooser 时 WebView 会回空列表，Composer 永远拿不到 File。
        await platformController.setOnShowFileSelector(_showFileSelector);
      }
      await _controller.addJavaScriptChannel(
        'FenJueNative',
        onMessageReceived: (message) {
          final bytes = utf8.encode(message.message).length;
          if (_queuedCommands + bytes > 32 * 1024 * 1024) {
            unawaited(_closeConnection());
            if (mounted) setState(() => _error = '连接繁忙，请返回设备页重试');
            return;
          }
          _queuedCommands += bytes;
          _commands = _commands
              .then((_) async {
                try {
                  if (mounted) await _receive(message.message);
                } finally {
                  _queuedCommands -= bytes;
                }
              })
              .catchError((Object _) {
                if (mounted) {
                  unawaited(
                    _emit({
                      'version': 1,
                      'generation': _generation,
                      'type': 'closed',
                    }),
                  );
                }
              });
        },
      );
      if (!mounted) return;
      await _controller.loadRequest(
        origin.replace(
          queryParameters: {
            'bridgeKey': _bridgeKey,
            'deviceId': widget.peer['deviceId'] as String,
            'name': widget.peer['displayName'] as String,
          },
        ),
      );
    } catch (_) {
      if (mounted) setState(() => _error = '无法加载内嵌远控页面');
    }
  }

  Future<void> _emit(Map<String, Object?> event) {
    if (!mounted) return Future.value();
    final encoded = jsonEncode(event);
    final bytes = utf8.encode(encoded).length;
    if (_queuedEmissions + bytes > 32 * 1024 * 1024) {
      unawaited(_closeConnection());
      if (mounted) setState(() => _error = '页面接收缓冲已满，请重新连接');
      return Future.value();
    }
    _queuedEmissions += bytes;
    final next = _emissions.then((_) async {
      try {
        if (mounted) {
          await _controller.runJavaScript(
            'window.dispatchEvent(new CustomEvent("fenjue-native",{detail:$encoded}));',
          );
        }
      } finally {
        _queuedEmissions -= bytes;
      }
    });
    _emissions = next.catchError((Object _) {
      if (mounted) setState(() => _error = '页面通信失败，请重新连接');
    });
    return _emissions;
  }

  Future<void> _receive(String raw) async {
    if (raw.length > 32 * 1024 * 1024 || !mounted) return;
    final message = jsonDecode(raw);
    if (message is! Map ||
        message['version'] != 1 ||
        message['bridgeKey'] != _bridgeKey ||
        message['generation'] is! int) {
      return;
    }
    if (message['type'] == 'leave') {
      await _closeConnection();
      if (mounted) Navigator.of(context).pop();
      return;
    }
    final generation = message['generation'] as int;
    if (_revoked) return;
    if (message['type'] == 'connect') {
      if (generation <= _generation) return;
      _generation = generation;
      await _closeConnection();
      final candidates = lanCandidatesOf(_peer);
      final prefixes = candidates.length > 1
          ? await LanDiscovery.currentPrefixes()
          : const <String>[];
      if (!mounted || _revoked || generation != _generation) return;
      DeviceByteStream? stream;
      // 规则见 lan_dial.dart：候选举尽或 3 秒预算用尽才转中继。
      var channel = await dialLanCandidates(
        candidates: candidates,
        prefixes: prefixes,
        identity: widget.identity,
        peerId: widget.peer['deviceId'] as String,
        peerPublicKey: widget.peer['publicKey'] as String,
      );
      final usedLan = channel != null;
      var usedP2p = false;
      if (channel == null) {
        final relay = await RelayTransport.connect(
          endpoint: widget.endpoint,
          identity: widget.identity,
          displayName: 'Android 手机',
          appVersion: '0.1.1',
        );
        _relay = relay;
        _relayEvents = relay.messages.listen((message) {
          if (message['type'] == 'revoked' &&
              message['byDeviceId'] == widget.peer['deviceId']) {
            unawaited(_applyRevocation());
          }
        }, onError: (Object _) {});

        relay.send({
          'type': 'pair-sync',
          'targetDeviceId': widget.peer['deviceId'],
        });
        final p2pAttempt = Stopwatch()..start();
        try {
          final p2pStream = await DeviceP2PTransport.connect(
            relay: relay,
            relayEndpoint: widget.endpoint,
            identity: widget.identity,
            peerId: widget.peer['deviceId'] as String,
            peerPublicKey: widget.peer['publicKey'] as String,
            peerProductId: widget.peer['productId'] as String? ?? 'zcode',
          );
          channel = await EncryptedDeviceStream.connect(
            stream: p2pStream,
            identity: widget.identity,
            peerId: widget.peer['deviceId'] as String,
            peerPublicKey: widget.peer['publicKey'] as String,
            transport: 'p2p',
          );
          usedP2p = true;
          p2pAttempt.stop();
          developer.log(
            'paired-device p2p attempt outcome=success '
            'durationMs=${p2pAttempt.elapsedMilliseconds}',
            name: 'paired-device-session',
          );
        } on DeviceP2PException catch (error) {
          p2pAttempt.stop();
          developer.log(
            'paired-device p2p attempt outcome=failed '
            'reason=${_safeP2PFailureReason(error.code)} '
            'terminal=${error.terminal} '
            'durationMs=${p2pAttempt.elapsedMilliseconds}',
            name: 'paired-device-session',
          );
          if (error.terminal) rethrow;
        } on HandshakeRejected catch (error) {
          p2pAttempt.stop();
          developer.log(
            'paired-device p2p attempt outcome=failed '
            'reason=paired-device.handshake.rejected.${error.reason} '
            'terminal=true durationMs=${p2pAttempt.elapsedMilliseconds}',
            name: 'paired-device-session',
          );
          rethrow;
        } on HandshakeTimeout {
          p2pAttempt.stop();
          developer.log(
            'paired-device p2p attempt outcome=failed '
            'reason=paired-device.handshake.timeout terminal=false '
            'durationMs=${p2pAttempt.elapsedMilliseconds}',
            name: 'paired-device-session',
          );
        } on HandshakeConnectionClosed {
          p2pAttempt.stop();
          developer.log(
            'paired-device p2p attempt outcome=failed '
            'reason=paired-device.stream.closed terminal=false '
            'durationMs=${p2pAttempt.elapsedMilliseconds}',
            name: 'paired-device-session',
          );
        }
        if (channel == null) {
          developer.log('paired-device transport=relay');
          stream = RelayByteStream.open(
            relay,
            widget.peer['deviceId'] as String,
          );
          channel = await EncryptedDeviceStream.connect(
            stream: stream,
            identity: widget.identity,
            peerId: widget.peer['deviceId'] as String,
            peerPublicKey: widget.peer['publicKey'] as String,
            transport: 'relay',
          );
        }
      }
      if (!mounted) {
        await channel.close();
        await _relay?.close();
        return;
      }
      _channel = channel;
      widget.onTransport?.call(
        sessionTransport(usedLan: usedLan, usedP2p: usedP2p),
      );
      var closedNotified = false;
      void notifyClosed() {
        if (_revoked || closedNotified) return;
        closedNotified = true;
        // 同一个流的error随后还会触发done，只允许一次代际失效通知。
        unawaited(
          _emit({'version': 1, 'generation': generation, 'type': 'closed'}),
        );
      }

      _incoming = channel.input.listen(
        (bytes) {
          if (_revoked) return;
          final payload = jsonDecode(utf8.decode(bytes));
          if (payload is Map &&
              payload.length == 2 &&
              payload['zcode_type'] == 'paired-device-session-endpoints') {
            // 地址通告只在原生层处理，不转给内嵌网页：它不是业务消息。
            unawaited(_acceptEndpoints(payload['endpoints']));
            return;
          }
          if (payload is Map &&
              payload.length == 1 &&
              payload['zcode_type'] == 'paired-device-session-revoked') {
            // 来自已验证目标的AEAD帧，不能把撤销当作断网继续退避重连。
            unawaited(_applyRevocation());
            return;
          }
          unawaited(
            _emit({
              'version': 1,
              'generation': generation,
              'type': 'frame',
              'payload': payload,
            }),
          );
        },
        onDone: notifyClosed,
        onError: (Object _) => notifyClosed(),
      );
      await _emit({'version': 1, 'generation': generation, 'type': 'ready'});
    } else if (generation == _generation && message['type'] == 'send') {
      await _channel?.send(
        Uint8List.fromList(utf8.encode(jsonEncode(message['payload']))),
      );
    } else if (generation == _generation && message['type'] == 'disconnect') {
      await _closeConnection();
    }
  }

  /// 收到目标端的地址通告：先更新会话内副本（同一次会话里重连立即可用），再交给实现方落盘。
  /// 只更新地址字段；通告在已认证的 AEAD 通道内，但地址本身仍只是候选。
  Future<void> _acceptEndpoints(Object? raw) async {
    if (raw is! List) return;
    final endpoints = raw.take(8).map(parseLanEndpoint).nonNulls.toList();
    if (endpoints.isEmpty) return;
    _peer = withRefreshedLanCandidates(
      _peer,
      endpoints,
      DateTime.now().millisecondsSinceEpoch,
    );
    try {
      await widget.onEndpoints?.call(endpoints);
    } catch (error, stack) {
      // 落盘失败不影响当前会话；下一次通告会再试。
      developer.log(
        'paired-device lan candidates not persisted',
        error: error,
        stackTrace: stack,
      );
    }
  }

  Future<void> _applyRevocation() async {
    if (_revoked) return;
    _revoked = true;
    var error = '电脑已撤销配对，请返回重新配对';
    try {
      await widget.onRevoked();
    } catch (_) {
      error = '电脑已撤销配对，但无法更新设备目录，请检查安全存储';
    } finally {
      await _emit({
        'version': 1,
        'generation': _generation,
        'type': 'closed',
        'revoked': true,
      });
      await _closeConnection();
      if (mounted) setState(() => _error = error);
    }
  }

  Future<void> _closeConnection() async {
    await _relayEvents?.cancel();
    _relayEvents = null;
    await _incoming?.cancel();
    _incoming = null;
    await _channel?.close();
    _channel = null;
    await _relay?.close();
    _relay = null;
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    unawaited(_networkEvents?.cancel());
    unawaited(_closeConnection());
    unawaited(_stopKeepAlive());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: Text(widget.peer['displayName'] as String)),
    body: _error == null
        ? WebViewWidget(controller: _controller)
        : Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: AppColors.notice.withValues(alpha: 0.08),
                  border: Border.all(
                    color: AppColors.notice.withValues(alpha: 0.25),
                  ),
                  borderRadius: BorderRadius.circular(14),
                ),
                child: Text(_error!),
              ),
            ),
          ),
  );
}
