// 真实 HTTP Range 探针，不读取生产身份或签名私钥。
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';
import 'package:cryptography/cryptography.dart';
import 'package:fenjue_mobile/update/protocol.dart';

void require(bool value, String reason) {
  if (!value) throw StateError(reason);
}

Future<void> main() async {
  UpdateManifest candidate(int code, UpdateChannel channel) => UpdateManifest(
    '0.1.$code',
    code,
    'dev.fenjue.fenjue_mobile',
    1,
    '0' * 64,
    Uri.parse('http://127.0.0.1/update.apk'),
    const [],
    channel: channel,
  );
  final stable = candidate(10, UpdateChannel.stable);
  final preview = candidate(11, UpdateChannel.preview);
  require(
    selectUpdateManifest([stable, preview], 9)?.channel ==
        UpdateChannel.preview,
    'higher preview candidate was not selected',
  );
  require(
    selectUpdateManifest([
          preview,
          candidate(11, UpdateChannel.stable),
        ], 9)?.channel ==
        UpdateChannel.stable,
    'stable did not win an equal-version tie',
  );
  require(
    selectUpdateManifest([stable, preview], 11) == null,
    'candidate at installed version was not rejected',
  );
  stdout.writeln('dual-channel selection verified');

  final root = await Directory.systemTemp.createTemp('fenjue-update-probe-');
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  final client = HttpClient();
  try {
    final random = Random(412);
    final base = Uint8List.fromList(
      List.generate(3 * 1024 * 1024, (_) => random.nextInt(256)),
    );
    final target = Uint8List.fromList([...List.filled(127, 42), ...base]);
    final old = await File('${root.path}/old.apk').writeAsBytes(base);
    final next = await File('${root.path}/next.apk').writeAsBytes(target);
    final chunks = await indexApk(next);
    var mode = 'range', fullRequests = 0;
    server.listen((request) async {
      final range = request.headers.value(HttpHeaders.rangeHeader);
      if (range != null && mode != 'ignore') {
        final bounds = range.substring(6).split('-').map(int.parse).toList();
        request.response.statusCode = 206;
        request.response.headers.set(
          HttpHeaders.contentRangeHeader,
          'bytes ${bounds[0]}-${bounds[1]}/${target.length}',
        );
        final data = target.sublist(bounds[0], bounds[1] + 1);
        if (mode == 'badChunk') data[0] ^= 1;
        request.response.add(data);
      } else {
        fullRequests++;
        final data = Uint8List.fromList(target);
        if (mode == 'badFull') data[0] ^= 1;
        request.response.add(data);
      }
      await request.response.close();
    });
    final url = Uri.parse('http://127.0.0.1:${server.port}/update.apk');
    final raw = utf8.encode(
      jsonEncode({
        'schemaVersion': 1,
        'algorithm': 'gear32-v1',
        'version': '0.1.5',
        'versionCode': 9,
        'packageName': 'dev.fenjue.fenjue_mobile',
        'size': target.length,
        'sha256': await fileDigest(next),
        'url': '$url',
        'chunks': chunks.map((c) => c.toJson()).toList(),
      }),
    );
    final pair = await Ed25519().newKeyPair();
    final pub = (await pair.extractPublicKey()).bytes;
    final signature = await Ed25519().sign(raw, keyPair: pair);
    final manifest = await UpdateManifest.verified(
      raw,
      signature.bytes,
      url,
      publicKey: pub,
    );
    var rejected = false;
    try {
      await UpdateManifest.verified(
        [...raw, 32],
        signature.bytes,
        url,
        publicKey: pub,
      );
    } catch (_) {
      rejected = true;
    }
    require(rejected, 'tampered signature accepted');
    final stats = DownloadStats();
    final file = await UpdateDownloader(client).download(
      manifest,
      old.path,
      Directory('${root.path}/delta'),
      stats,
      () {},
    );
    require(
      await fileDigest(file) == manifest.sha256 &&
          !stats.fullFallback &&
          stats.reused > base.length * .8 &&
          stats.downloaded < target.length * .2 &&
          fullRequests == 0,
      'delta failed',
    );
    stdout.writeln(
      'delta reused=${stats.reused} downloaded=${stats.downloaded} total=${target.length}',
    );
    for (final scenario in ['ignore', 'badChunk', 'missing', 'badFull']) {
      mode = scenario;
      final fallback = DownloadStats();
      var failed = false;
      try {
        final output = await UpdateDownloader(client).download(
          manifest,
          scenario == 'missing' || scenario == 'badFull'
              ? '${root.path}/absent'
              : old.path,
          Directory('${root.path}/$scenario'),
          fallback,
          () {},
        );
        require(await fileDigest(output) == manifest.sha256, 'wrong bytes');
      } catch (_) {
        failed = true;
      }
      require(
        scenario == 'badFull'
            ? failed &&
                  !await File('${root.path}/$scenario/update-9.apk').exists()
            : !failed && fallback.fullFallback,
        'fallback failed: $scenario',
      );
      stdout.writeln('$scenario verified');
    }
  } finally {
    client.close(force: true);
    await server.close(force: true);
    await root.delete(recursive: true);
  }
}
