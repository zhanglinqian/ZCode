import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'paired/device_identity.dart';
import 'paired/device_store.dart';
import 'paired/pairing_client.dart';
import 'paired/pairing_code.dart';
import 'paired/lan_pairing.dart';
import 'paired/relay_transport.dart';
import 'remote/session_page.dart';
import 'remote/scan_page.dart';
import 'update/controller.dart';
import 'update/page.dart';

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

class _PairingPageState extends State<PairingPage> {
  static const _storage = FlutterSecureStorage();
  final _updates = UpdateController();
  final _identities = DeviceIdentityStore(_storage);
  final _devices = PairedDeviceStore(_storage);
  final _endpoint = TextEditingController(
    text: const String.fromEnvironment('FENJUE_RELAY_URL'),
  );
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
    _initialize();
    _updates.check();
  }

  Future<void> _initialize() async {
    try {
      final raw = await _storage.read(
        key: 'fenjue.mobile.connection.preferences.v1',
      );
      if (raw != null && mounted) {
        final value = jsonDecode(raw);
        if (value is Map &&
            value['relayUrl'] is String &&
            value['displayName'] is String) {
          final uri = Uri.tryParse(value['relayUrl'] as String);
          if (uri?.scheme == 'wss' && uri!.host.isNotEmpty) {
            _endpoint.text = uri.toString();
          }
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
    final address = _endpoint.text.trim();
    final uri = Uri.tryParse(address);
    if (address.isNotEmpty && (uri?.scheme != 'wss' || uri!.host.isEmpty)) {
      throw const FormatException('请填写有效的 WSS 中继地址');
    }
    await _storage.write(
      key: 'fenjue.mobile.connection.preferences.v1',
      value: jsonEncode({
        'relayUrl': address,
        'displayName': _name.text.trim(),
      }),
    );
  }

  Future<void> _load() async {
    try {
      final records = await _devices.list();
      if (mounted) setState(() => _records = records);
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
      final endpoint = Uri.parse(_endpoint.text.trim());
      final name = _name.text.trim();
      if (name.isEmpty || name.length > 80) {
        throw const FormatException('请填写有效的 WSS 中继地址和设备名称');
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
      if (endpoint.scheme != 'wss' || endpoint.host.isEmpty) {
        throw const FormatException('直连不可达，请填写 WSS 中继地址');
      }
      final relay = await RelayTransport.connect(
        endpoint: endpoint,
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
      final endpoint = Uri.parse(_endpoint.text.trim());
      if (record['lanEndpoint'] == null &&
          (endpoint.scheme != 'wss' || endpoint.host.isEmpty)) {
        throw const FormatException();
      }
      await _savePreferences();
      final identity = await _identities.load();
      if (!mounted) return;
      await Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => RemoteSessionPage(
            identity: identity,
            peer: record,
            endpoint: endpoint,
            onRevoked: () async {
              await _devices.remove(record['deviceId'] as String);
              await _load();
            },
          ),
        ),
      );
    } catch (_) {
      if (mounted) setState(() => _status = '请先填写有效的 WSS 中继地址');
    }
  }

  @override
  void dispose() {
    _updates.dispose();
    _relay?.close();
    _endpoint.dispose();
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
          controller: _endpoint,
          enabled: !_busy && !_loading,
          decoration: const InputDecoration(
            labelText: '中继地址',
            hintText: 'wss://你的域名/paired-relay/v1/ws',
          ),
        ),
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
            subtitle: Text(record['platform'] as String),
          ),
      ],
    ),
  );
}
