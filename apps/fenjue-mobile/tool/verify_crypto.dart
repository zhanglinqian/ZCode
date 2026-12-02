// 可重复的协议互操作探针；不依赖设备凭据或运行中的 App。
import 'dart:convert';
import 'dart:io';
import 'package:cryptography/cryptography.dart';
import 'package:fenjue_mobile/paired/identity.dart';
import 'package:fenjue_mobile/paired/session_crypto.dart';
import 'package:fenjue_mobile/paired/frame_codec.dart';

Future<DeviceIdentity> identity(int seed) async {
  final pair = await Ed25519().newKeyPairFromSeed(List.filled(32, seed));
  final public = await pair.extractPublicKey();
  final der = [48, 42, 48, 5, 6, 3, 43, 101, 112, 3, 33, 0, ...public.bytes];
  final digest = await Sha256().hash(der);
  final id = digest.bytes
      .take(16)
      .map((b) => b.toRadixString(16).padLeft(2, '0'))
      .join();
  return DeviceIdentity(id, base64Encode(der), pair);
}

Future<void> main() async {
  final a = await identity(1);
  final b = await identity(2);
  final ah = await DeviceHandshake.create(a, b.deviceId);
  final bh = await DeviceHandshake.create(b, a.deviceId);
  final as = await ah.complete(b.publicKey, bh.hello);
  final bs = await bh.complete(a.publicKey, ah.hello);
  final frame = await as.seal(utf8.encode('手机→桌面'));
  if (utf8.decode(await bs.open(frame)) != '手机→桌面') {
    throw StateError('roundtrip');
  }
  var rejected = false;
  try {
    await bs.open(frame);
  } catch (_) {
    rejected = true;
  }
  if (!rejected) throw StateError('replay accepted');
  final reverse = await bs.seal(utf8.encode('桌面→手机'));
  if (utf8.decode(await as.open(reverse)) != '桌面→手机') {
    throw StateError('reverse');
  }
  final bad = Map<String, Object>.from(bh.hello)
    ..['signature'] = base64Encode(List.filled(64, 0));
  rejected = false;
  try {
    await ah.complete(b.publicKey, bad);
  } catch (_) {
    rejected = true;
  }
  if (!rejected) throw StateError('forged signature accepted');
  final frames = <Object?>[];
  final decoder = FrameDecoder(frames.add);
  for (final byte in encodeFrame({'message': '分片'})) {
    decoder.push([byte]);
  }
  if ((frames.single as Map)['message'] != '分片') {
    throw StateError('fragmentation');
  }
  stdout.writeln(
    'PASS: bidirectional crypto, replay, forged signature, fragmented frames',
  );
}
