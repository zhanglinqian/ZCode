import 'dart:developer' as developer;
import 'byte_stream.dart';
import 'encrypted_stream.dart';
import 'identity.dart';
import 'lan_candidates.dart';

/// 同网段优先，组内按最近排序逐个试局域网候选（docs/paired-devices/README.md §4「局域网地址是候选，不是事实」）。
///
/// 修复原因（2026-12-20）：此前只试记录里那一个 `lanEndpoint`——它是配对那一刻的地址，经中继
/// 配对的记录甚至没有，局域网地址一变就永远走中继。
///
/// 局域网总预算 [budget]，候选举尽或超预算返回 null（转中继），不拖延中继。
/// 每个候选用现行判据：1.5 秒内收到对端握手才算可用；TCP 连上不算（本地 VPN/TUN 会就地应答）。
/// 只有 TCP 不可达、握手超时与握手前断开才试下一个，已认证拒绝与验签失败不换路。
Future<EncryptedDeviceStream?> dialLanCandidates({
  required List<LanEndpoint> candidates,
  List<String> prefixes = const [],
  required DeviceIdentity identity,
  required String peerId,
  required String peerPublicKey,
  Duration budget = const Duration(seconds: 3),
  Future<LanByteStream> Function(String host, int port) connect =
      LanByteStream.connect,
}) async {
  final deadline = DateTime.now().add(budget);
  for (final candidate in prioritizeLanCandidates(candidates, prefixes)) {
    if (!DateTime.now().isBefore(deadline)) break;
    LanByteStream lanStream;
    try {
      lanStream = await connect(candidate.host, candidate.port);
    } catch (_) {
      /* TCP 不可达：试下一个候选。 */
      continue;
    }
    try {
      final channel = await EncryptedDeviceStream.connect(
        stream: lanStream,
        identity: identity,
        peerId: peerId,
        peerPublicKey: peerPublicKey,
        transport: 'lan',
        handshakeTimeout: const Duration(milliseconds: 1500),
      );
      developer.log('paired-device transport=lan endpoint=$candidate');
      return channel;
    } on HandshakeTimeout {
      /* 对端未在 1.5 秒内握手：试下一个候选。 */
    } on HandshakeConnectionClosed {
      /* 握手前断开：试下一个候选。 */
    }
  }
  return null;
}
