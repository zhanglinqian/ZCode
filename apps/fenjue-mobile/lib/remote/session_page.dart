import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';
import 'package:flutter/material.dart';
import 'local_web_assets.dart';
import 'package:webview_flutter/webview_flutter.dart';
import '../paired/device_identity.dart';
import '../paired/pairing_client.dart' show newRequestId;
import '../paired/byte_stream.dart';
import '../paired/relay_transport.dart';
import '../paired/relay_stream.dart';
import '../paired/encrypted_stream.dart';

class RemoteSessionPage extends StatefulWidget {
  final DeviceIdentity identity;
  final Map<String, dynamic> peer;
  final Uri endpoint;
  final Future<void> Function() onRevoked;
  const RemoteSessionPage({
    super.key,
    required this.identity,
    required this.peer,
    required this.endpoint,
    required this.onRevoked,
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
  EncryptedDeviceStream? _channel;
  StreamSubscription<Uint8List>? _incoming;
  Future<void> _commands = Future.value();
  Future<void> _emissions = Future.value();
  int _queuedCommands = 0;
  int _queuedEmissions = 0;
  int _generation = 0;
  final String _bridgeKey = newRequestId() + newRequestId();
  String? _error;
  bool _backgrounded = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_initialize());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.hidden) {
      _backgrounded = true;
    } else if (state == AppLifecycleState.resumed && _backgrounded) {
      _backgrounded = false;
      // 后台可能冻结Socket，不能依据旧ready继续发送；复用Web代际恢复，不重放输入。
      _commands = _commands
          .then((_) async {
            if (!mounted || _revoked || _generation == 0) return;
            final generation = _generation;
            await _closeConnection();
            await _emit({
              'version': 1,
              'generation': generation,
              'type': 'closed',
            });
          })
          .catchError((Object _) {
            if (mounted) setState(() => _error = '恢复连接失败，请返回设备页重试');
          });
    }
  }

  Future<void> _initialize() async {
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
      DeviceByteStream? stream;
      EncryptedDeviceStream? channel;
      final lan = widget.peer['lanEndpoint'];
      if (lan is Map && lan['host'] is String && lan['port'] is int) {
        LanByteStream? lanStream;
        try {
          lanStream = await LanByteStream.connect(
            lan['host'] as String,
            lan['port'] as int,
          );
        } catch (_) {
          /* 仅TCP不可达回落中继，验签失败不回落。 */
        }
        if (lanStream != null) {
          try {
            // 连接成功不代表对端可达：本地 VPN/TUN 会就地应答连接请求（docs/paired-devices §4）。
            // 局域网承载以「1.5 秒内收到对端握手」为可用判据；只对超时和握手前断开回落中继。
            channel = await EncryptedDeviceStream.connect(
              stream: lanStream,
              identity: widget.identity,
              peerId: widget.peer['deviceId'] as String,
              peerPublicKey: widget.peer['publicKey'] as String,
              handshakeTimeout: const Duration(milliseconds: 1500),
            );
          } on HandshakeTimeout {
            /* 回落中继。 */
          } on HandshakeConnectionClosed {
            /* 回落中继。 */
          }
        }
      }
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
        stream = RelayByteStream.open(relay, widget.peer['deviceId'] as String);
        channel = await EncryptedDeviceStream.connect(
          stream: stream,
          identity: widget.identity,
          peerId: widget.peer['deviceId'] as String,
          peerPublicKey: widget.peer['publicKey'] as String,
        );
      }
      if (!mounted) {
        await channel.close();
        await _relay?.close();
        return;
      }
      _channel = channel;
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
    unawaited(_closeConnection());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: Text(widget.peer['displayName'] as String)),
    body: _error == null
        ? WebViewWidget(controller: _controller)
        : Center(child: Text(_error!)),
  );
}
