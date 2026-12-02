import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'verify_crypto.dart' show identity;
import 'package:fenjue_mobile/paired/session_crypto.dart';

Future<void> main() async {
  final local = await identity(3);
  final input = StreamIterator(
    stdin.transform(utf8.decoder).transform(const LineSplitter()),
  );
  await input.moveNext();
  final remote = jsonDecode(input.current) as Map<String, dynamic>;
  final pairSigningPayloads = (remote['pairSigningPayloads'] as List)
      .cast<String>();
  final pairSignatures = <String>[];
  for (final payload in pairSigningPayloads) {
    pairSignatures.add(await local.sign(payload));
  }
  final handshake = await DeviceHandshake.create(
    local,
    remote['deviceId'] as String,
    mobile: (remote['hello'] as Map)['protocolVersion'] == 2,
  );
  stdout.writeln(
    jsonEncode({
      'deviceId': local.deviceId,
      'publicKey': local.publicKey,
      'hello': handshake.hello,
      'pairSignatures': pairSignatures,
    }),
  );
  final session = await handshake.complete(
    remote['publicKey'] as String,
    remote['hello'] as Map<String, dynamic>,
  );
  await input.moveNext();
  final frame = jsonDecode(input.current) as Map<String, dynamic>;
  final plaintext = utf8.decode(await session.open(frame));
  if (plaintext != 'node→dart 配对探针') {
    throw StateError('Node plaintext mismatch');
  }
  stdout.writeln(jsonEncode(await session.seal(utf8.encode('dart→node 配对探针'))));
  await input.cancel();
}
