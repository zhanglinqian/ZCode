import 'dart:async';
import 'dart:convert';
import 'dart:developer' as developer;
import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'paired/device_identity.dart';
import 'paired/device_store.dart';
import 'paired/pairing_client.dart';
import 'paired/pairing_code.dart';
import 'paired/lan_discovery.dart';
import 'paired/lan_pairing.dart';
import 'paired/relay_transport.dart';
import 'remote/session_page.dart';
import 'remote/transport_icon.dart';
import 'remote/scan_page.dart';
import 'update/controller.dart';
import 'update/page.dart';

// LAN配对不代表公网可达；固定中继避免空配置让蜂窝连接无限重试。
const mobileRelayUrl = 'wss://47.93.185.158/paired-relay/v1/ws';

void main() => runApp(const FenJueApp());

class FenJueApp extends StatelessWidget {
  const FenJueApp({super.key});
  @override
  Widget build(BuildContext context) => MaterialApp(
    title: '焚诀',
    theme: ThemeData(useMaterial3: true, colorSchemeSeed: Colors.deepOrange),
    darkTheme: ThemeData(
      useMaterial3: true,
      brightness: Brightness.dark,
      colorSchemeSeed: Colors.deepOrange,
    ),
    home: const PairingPage(),
  );
}

class PairingPage extends StatefulWidget {
  const PairingPage({super.key});
  @override
  State<PairingPage> createState() => _PairingPageState();
}

class _PairingPageState extends State<PairingPage> with WidgetsBindingObserver {
  static const _storage = FlutterSecureStorage();
  final _updates = UpdateController();
  // 手机端局域网发现（docs/paired-devices/README.md §7.1「手机端发现」）：发现结果只是候选，
  // 只在有配对记录且应用在前台时监听。失败只记日志，不改界面与流程。
  final _discovery = LanDiscovery();
  StreamSubscription<DiscoveredDevice>? _discoverySubscription;
  bool _foreground = true;
  // 最近一次会话实际使用的承载（会话页回调），只在内存里，不写进设备记录。
  final _transports = <String, DeviceTransport>{};
  String? _activeSessionDeviceId;
  final _identities = DeviceIdentityStore(_storage);
  final _devices = PairedDeviceStore(_storage);
  final _endpoint = Uri.parse(mobileRelayUrl);
  final _name = TextEditingController(text: 'Android 手机');
  final _code = TextEditingController();
  List<Map<String, dynamic>> _records = [];
  RelayTransport? _relay;
  bool _busy = false;
  bool _loading = true;
  String? _status;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _initialize();
    _updates.check();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = switch (state) {
      AppLifecycleState.resumed => true,
      AppLifecycleState.inactive => _foreground,
      _ => false,
    };
    _syncDiscovery();
  }

  void _syncDiscovery() {
    final wanted = _foreground && _records.isNotEmpty;
    if (wanted && _discoverySubscription == null) {
      _discoverySubscription = _discovery.devices.listen(
        _onDiscovered,
        onError: (Object error) {
          developer.log('paired-device lan discovery failed', error: error);
        },
      );
    } else if (!wanted) {
      unawaited(_discoverySubscription?.cancel());
      _discoverySubscription = null;
    }
  }

  Future<void> _onDiscovered(DiscoveredDevice device) async {
    if (!mounted) return;
    final next = applyDiscovered(
      _records,
      device,
      DateTime.now().millisecondsSinceEpoch,
    );
    if (next == null) return;
    setState(() => _records = next);
    try {
      await _devices.refreshLanCandidates(device.deviceId, device.endpoints);
    } catch (error, stack) {
      // 落盘失败不影响内存里的候选；下一次发现或地址通告会再试。
      developer.log(
        'paired-device lan candidates not persisted',
        error: error,
        stackTrace: stack,
      );
    }
  }

  Future<void> _initialize() async {
    try {
      final raw = await _storage.read(
        key: 'fenjue.mobile.connection.preferences.v1',
      );
      if (raw != null && mounted) {
        final value = jsonDecode(raw);
        // 旧偏好的relayUrl可能为空或过期，升级后只恢复设备名称。
        if (value is Map && value['displayName'] is String) {
          final name = (value['displayName'] as String).trim();
          if (name.isNotEmpty && name.length <= 80) _name.text = name;
        }
      }
      await _load();
    } catch (_) {
      if (mounted) setState(() => _status = '无法读取连接偏好，请重新填写');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _savePreferences() async {
    await _storage.write(
      key: 'fenjue.mobile.connection.preferences.v1',
      value: jsonEncode({'displayName': _name.text.trim()}),
    );
  }

  Future<void> _load() async {
    try {
      final records = await _devices.list();
      if (mounted) setState(() => _records = records);
      _syncDiscovery();
    } catch (_) {
      if (mounted) setState(() => _status = '无法读取配对目录，请检查设备安全存储');
    }
  }

  Future<void> _pair() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _status = '正在连接，随后请在电脑上批准配对';
    });
    try {
      final code = PairingCode.parse(_code.text);
      final name = _name.text.trim();
      if (name.isEmpty || name.length > 80) {
        throw const FormatException('请填写有效的设备名称');
      }
      await _savePreferences();
      final identity = await _identities.load();
      if (!mounted) return;
      final local = await requestLanPairing(
        code: code,
        identity: identity,
        displayName: name,
        appVersion: '0.1.1',
      );
      if (local != null) {
        await _devices.save(local);
        await _load();
        if (mounted) setState(() => _status = '配对已保存');
        return;
      }
      final relay = await RelayTransport.connect(
        endpoint: _endpoint,
        identity: identity,
        displayName: name,
        appVersion: '0.1.1',
      );
      if (!mounted) {
        await relay.close();
        return;
      }
      _relay = relay;
      final record = await requestRelayPairing(
        relay: relay,
        identity: identity,
        code: code,
        displayName: name,
        appVersion: '0.1.1',
      );
      await _devices.save(record);
      await _load();
      if (mounted) setState(() => _status = '配对已保存');
    } on FormatException catch (error) {
      if (mounted) setState(() => _status = error.message);
    } catch (_) {
      if (mounted) setState(() => _status = '配对未完成，请检查网络、配对码和电脑端批准结果');
    } finally {
      await _relay?.close();
      _relay = null;
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _open(Map<String, dynamic> record) async {
    try {
      await _savePreferences();
      final identity = await _identities.load();
      if (!mounted) return;
      final deviceId = record['deviceId'] as String;
      setState(() => _activeSessionDeviceId = deviceId);
      await Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => RemoteSessionPage(
            identity: identity,
            peer: record,
            endpoint: _endpoint,
            // 会话页建连后报告本次走的通道；离开会话后保留并变淡，表示「上一次连接」。
            onTransport: (transport) {
              if (mounted) setState(() => _transports[deviceId] = transport);
            },
            // 目标端在已认证会话里通告当前局域网地址；只刷新该记录的地址字段。
            onEndpoints: (endpoints) => _devices.refreshLanCandidates(
              record['deviceId'] as String,
              endpoints,
            ),
            onRevoked: () async {
              await _devices.remove(record['deviceId'] as String);
              await _load();
            },
          ),
        ),
      );
    } catch (_) {
      if (mounted) setState(() => _status = '无法打开设备，请检查设备安全存储');
    } finally {
      if (mounted) setState(() => _activeSessionDeviceId = null);
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    unawaited(_discoverySubscription?.cancel());
    _updates.dispose();
    _relay?.close();
    _name.dispose();
    _code.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: const Text('远程设备'),
      actions: [
        ListenableBuilder(
          listenable: _updates,
          builder: (context, _) => IconButton(
            tooltip: '应用更新',
            icon: Badge(
              isLabelVisible: _updates.phase == UpdatePhase.available,
              child: const Icon(Icons.system_update_outlined),
            ),
            onPressed: () {
              Navigator.push(
                context,
                MaterialPageRoute(
                  builder: (_) => UpdatePage(controller: _updates),
                ),
              );
              if (_updates.phase == UpdatePhase.idle ||
                  _updates.phase == UpdatePhase.error) {
                _updates.check();
              }
            },
          ),
        ),
      ],
    ),
    body: ListView(
      padding: const EdgeInsets.all(20),
      children: [
        const Text('连接你的电脑', style: TextStyle(fontWeight: FontWeight.bold)),
        const SizedBox(height: 8),
        const Text('在电脑的设置 → 远程设备中生成配对码，粘贴后由电脑批准。'),
        const SizedBox(height: 20),
        TextField(
          controller: _name,
          enabled: !_busy && !_loading,
          decoration: const InputDecoration(labelText: '本机名称'),
        ),
        TextField(
          controller: _code,
          enabled: !_busy && !_loading,
          minLines: 3,
          maxLines: 5,
          decoration: InputDecoration(
            labelText: '电脑配对码',
            suffixIcon: IconButton(
              tooltip: '清空配对码',
              onPressed: (_busy || _loading) ? null : _code.clear,
              icon: const Icon(Icons.clear),
            ),
          ),
        ),
        const SizedBox(height: 16),
        FilledButton(
          onPressed: (_busy || _loading) ? null : _pair,
          child: Text(_busy ? '等待配对…' : '配对电脑'),
        ),
        OutlinedButton.icon(
          onPressed: _busy
              ? null
              : () async {
                  final value = await Navigator.of(context).push<String>(
                    MaterialPageRoute(builder: (_) => const PairingScanPage()),
                  );
                  if (mounted && value != null) _code.text = value;
                },
          icon: const Icon(Icons.qr_code_scanner),
          label: const Text('扫码配对'),
        ),
        if (_busy) const LinearProgressIndicator(),
        if (_status != null)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 12),
            child: Text(_status!),
          ),
        const Divider(height: 32),
        const Text('已配对设备'),
        for (final record in _records)
          ListTile(
            onTap: (_busy || _loading) ? null : () => _open(record),
            leading: const Icon(Icons.computer),
            title: Text(record['displayName'] as String),
            subtitle: Text(switch (_transports[record['deviceId']]) {
              final transport? =>
                '${record['platform']} · ${deviceTransportLabel(transport)}',
              null => record['platform'] as String,
            }),
            // 承载只反映最近一次会话实际走的通道；会话进行中正常显示，否则变淡。
            trailing: switch (_transports[record['deviceId']]) {
              final transport? => Opacity(
                opacity: _activeSessionDeviceId == record['deviceId'] ? 1 : 0.5,
                child: TransportIcon(transport),
              ),
              null => null,
            },
          ),
      ],
    ),
  );
}
