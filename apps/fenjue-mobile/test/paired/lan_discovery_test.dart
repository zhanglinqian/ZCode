// 手机端局域网发现（docs/paired-devices/README.md §7.1「手机端发现」）。
//
// 修复原因（2026-12-20）：此前手机没有任何发现能力，地址只来自配对码和地址通告，两端都换网络后
// 必须先经中继连一次才能拿到新地址。这里钉住 Dart 侧的三件事：
// - 原生层交来的事件先校验：产品不符、ID 格式不对、端口越界、主机名/IPv6 一律丢弃；
// - 发现结果只并入已配对的设备，新地址排最前，候选顺序没变化时不产生更新（不落盘）；
// - 平台通道上的错误不向上抛：发现是优化不是依赖，地址通告仍会兜底。
import 'package:fenjue_mobile/paired/lan_candidates.dart';
import 'package:fenjue_mobile/paired/lan_discovery.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

const _channelName = 'dev.fenjue.mobile/lan_discovery';
const _mac = 'f401da6200000000000000000000000a';
const _rog = '2dbab40000000000000000000000000b';

Map<String, Object?> _event({
  Object? id = _mac,
  Object? product = 'fenjue',
  Object? port = 47311,
  Object? hosts = const ['192.168.60.102'],
}) => {
  'id': id,
  'name': 'MacBook Air (f401da62-1a2b3c4d)',
  'product': product,
  'port': port,
  'hosts': hosts,
};

Map<String, dynamic> _record(String deviceId) => {
  'deviceId': deviceId,
  'displayName': 'MacBook Air',
  'platform': 'darwin',
  'appVersion': '4.2.6-a.1',
  'publicKey': 'k',
  'pairedAt': 1,
};

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('parseDiscoveredService', () {
    test('合法事件：设备 ID、端口与 IPv4 地址原样解析', () {
      final device = parseDiscoveredService(
        _event(hosts: const ['192.168.60.102', '10.9.0.1']),
      );
      expect(device!.deviceId, _mac);
      expect(device.endpoints.map((e) => e.toString()), [
        '192.168.60.102:47311',
        '10.9.0.1:47311',
      ]);
    });

    test('产品不是焚诀、ID 格式不对、端口越界：丢弃', () {
      expect(parseDiscoveredService(_event(product: 'zcode')), isNull);
      expect(parseDiscoveredService(_event(product: null)), isNull);
      expect(parseDiscoveredService(_event(id: 'F401DA62')), isNull);
      expect(parseDiscoveredService(_event(id: 42)), isNull);
      expect(parseDiscoveredService(_event(port: 0)), isNull);
      expect(parseDiscoveredService(_event(port: 65536)), isNull);
      expect(parseDiscoveredService(_event(port: '47311')), isNull);
      expect(parseDiscoveredService('not a map'), isNull);
      expect(parseDiscoveredService(null), isNull);
    });

    test('主机名与 IPv6 被丢弃，重复地址去重，超过 8 条截断，没有 IPv4 则丢弃', () {
      final device = parseDiscoveredService(
        _event(
          hosts: const [
            '192.168.60.102',
            '192.168.60.102',
            'mac.local',
            'fe80::1',
            '192.168.60.1',
          ],
        ),
      )!;
      expect(device.endpoints.map((e) => e.host), [
        '192.168.60.102',
        '192.168.60.1',
      ]);
      final nine = parseDiscoveredService(
        _event(hosts: [for (var i = 1; i <= 9; i++) '10.0.0.$i']),
      )!;
      expect(nine.endpoints, hasLength(maxLanCandidates));
      expect(nine.endpoints.last.host, '10.0.0.8');
      expect(
        parseDiscoveredService(_event(hosts: const ['mac.local'])),
        isNull,
      );
      expect(parseDiscoveredService(_event(hosts: '192.168.60.102')), isNull);
    });
  });

  group('applyDiscovered', () {
    test('新发现的地址排到候选最前，旧候选保留，其余记录不动', () {
      final records = [
        _record(_mac)
          ..['lanCandidates'] = [
            {'host': '192.168.1.3', 'port': 47311, 'seenAt': 100},
          ],
        _record(_rog),
      ];
      final next = applyDiscovered(
        records,
        parseDiscoveredService(_event())!,
        300,
      )!;
      expect(identical(next[1], records[1]), isTrue);
      expect(identical(next[0], records[0]), isFalse);
      expect(lanCandidatesOf(next[0]), [
        const LanEndpoint('192.168.60.102', 47311),
        const LanEndpoint('192.168.1.3', 47311),
      ]);
      // 原列表不被原地修改。
      expect(lanCandidatesOf(records[0]), [
        const LanEndpoint('192.168.1.3', 47311),
      ]);
    });

    test('设备不在配对记录里：不产生更新', () {
      final records = [_record(_rog)];
      expect(
        applyDiscovered(records, parseDiscoveredService(_event())!, 300),
        isNull,
      );
      expect(
        applyDiscovered([], parseDiscoveredService(_event())!, 300),
        isNull,
      );
    });

    test('同一地址再次发现：候选顺序没变，不产生更新', () {
      final records = [
        _record(_mac)
          ..['lanCandidates'] = [
            {'host': '192.168.60.102', 'port': 47311, 'seenAt': 100},
            {'host': '192.168.1.3', 'port': 47311, 'seenAt': 100},
          ],
      ];
      expect(
        applyDiscovered(records, parseDiscoveredService(_event())!, 300),
        isNull,
        reason: '重复广播不应每次都落盘',
      );
    });

    test('同一台电脑的另一张网卡：作为新候选加入', () {
      final records = [
        _record(_mac)
          ..['lanCandidates'] = [
            {'host': '192.168.60.102', 'port': 47311, 'seenAt': 100},
          ],
      ];
      final next = applyDiscovered(
        records,
        parseDiscoveredService(_event(hosts: const ['10.9.0.1']))!,
        300,
      )!;
      expect(lanCandidatesOf(next.single), [
        const LanEndpoint('10.9.0.1', 47311),
        const LanEndpoint('192.168.60.102', 47311),
      ]);
    });
  });

  group('平台通道', () {
    final binding = TestWidgetsFlutterBinding.instance;
    late List<Object?> sent;

    setUp(() {
      sent = [];
      // 原生层的最小替身：记下 listen/cancel，事件由用例手动投递。
      binding.defaultBinaryMessenger.setMockMessageHandler(_channelName, (
        message,
      ) async {
        final call = const StandardMethodCodec().decodeMethodCall(message);
        sent.add(call.method);
        return const StandardMethodCodec().encodeSuccessEnvelope(null);
      });
    });

    tearDown(() {
      binding.defaultBinaryMessenger.setMockMessageHandler(_channelName, null);
    });

    Future<void> deliver(Object? envelope) async {
      await binding.defaultBinaryMessenger.handlePlatformMessage(
        _channelName,
        const StandardMethodCodec().encodeSuccessEnvelope(envelope),
        (_) {},
      );
      await Future<void>.delayed(Duration.zero);
    }

    test('原生层交来的事件经校验后到达；不合法的被丢弃', () async {
      final received = <DiscoveredDevice>[];
      final subscription = LanDiscovery().devices.listen(received.add);
      await Future<void>.delayed(Duration.zero);
      expect(sent, ['listen']);
      await deliver(_event());
      await deliver(_event(product: 'zcode'));
      await deliver(_event(id: _rog, hosts: const ['192.168.2.110']));
      expect(received.map((d) => d.deviceId), [_mac, _rog]);
      expect(received.last.endpoints.single.host, '192.168.2.110');
      await subscription.cancel();
      expect(sent.last, 'cancel');
    });

    test('通道报错不向上抛，之后的事件照常到达', () async {
      final errors = <Object>[];
      final received = <DiscoveredDevice>[];
      final subscription = LanDiscovery().devices.listen(
        received.add,
        onError: errors.add,
      );
      await Future<void>.delayed(Duration.zero);
      await binding.defaultBinaryMessenger.handlePlatformMessage(
        _channelName,
        const StandardMethodCodec().encodeErrorEnvelope(
          code: 'error',
          message: 'NSD not available',
        ),
        (_) {},
      );
      await Future<void>.delayed(Duration.zero);
      await deliver(_event());
      expect(errors, isEmpty, reason: '发现失败只记日志');
      expect(received, hasLength(1));
      await subscription.cancel();
    });

    test('没有原生实现（非 Android 环境）：不向上抛，流保持空闲', () async {
      binding.defaultBinaryMessenger.setMockMessageHandler(_channelName, null);
      final errors = <Object>[];
      var done = false;
      final subscription = LanDiscovery().devices.listen(
        (_) {},
        onError: errors.add,
        onDone: () => done = true,
      );
      await Future<void>.delayed(const Duration(milliseconds: 100));
      await subscription.cancel();
      expect(errors, isEmpty);
      expect(done, isFalse, reason: '没有原生实现时流不结束，只是收不到任何事件');
    });
  });
}
