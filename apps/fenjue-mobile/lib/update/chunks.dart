import 'dart:io';
import 'dart:typed_data';
import 'package:cryptography/cryptography.dart';

class ApkChunk {
  final int offset, size;
  final String sha256;
  const ApkChunk(this.offset, this.size, this.sha256);
  String get key => '$sha256:$size';
  Map<String, Object> toJson() => {
    'offset': offset,
    'size': size,
    'sha256': sha256,
  };
}

String hex(List<int> bytes) =>
    bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
Future<String> digest(List<int> bytes) async =>
    hex((await Sha256().hash(bytes)).bytes);
Future<String> fileDigest(File file) async {
  final sink = Sha256().newHashSink();
  await for (final bytes in file.openRead()) {
    sink.add(bytes);
  }
  sink.close();
  return hex((await sink.hash()).bytes);
}

Future<List<ApkChunk>> indexApk(File file) async {
  final table = <int>[];
  for (var i = 0; i < 256; i++) {
    final b = (await Sha256().hash('fenjue-apk-chunk-v1:$i'.codeUnits)).bytes;
    table.add(ByteData.sublistView(Uint8List.fromList(b)).getUint32(0));
  }
  final chunks = <ApkChunk>[];
  var gear = 0, offset = 0;
  final current = Uint8List(262144);
  var length = 0;
  await for (final bytes in file.openRead()) {
    for (final byte in bytes) {
      current[length++] = byte;
      gear = (gear * 2 + table[byte]) & 0xffffffff;
      if (length >= 16384 && ((gear & 0xffff) == 0 || length == 262144)) {
        final data = Uint8List.sublistView(current, 0, length);
        chunks.add(ApkChunk(offset, data.length, await digest(data)));
        offset += data.length;
        length = 0;
        gear = 0;
      }
    }
  }
  if (length > 0) {
    final data = Uint8List.sublistView(current, 0, length);
    chunks.add(ApkChunk(offset, data.length, await digest(data)));
  }
  return chunks;
}
