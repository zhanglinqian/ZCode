import 'dart:io';
import 'dart:typed_data';
import 'chunks.dart';
import 'manifest.dart';

class DownloadStats {
  int reused = 0, downloaded = 0;
  bool fullFallback = false;
}

class UpdateDownloader {
  final HttpClient client;
  UpdateDownloader(this.client);
  Future<Uint8List> get(
    Uri url,
    int limit, {
    int? start,
    int? end,
    int? total,
  }) async {
    final request = await client
        .getUrl(url)
        .timeout(const Duration(seconds: 15));
    request.followRedirects = false;
    request.headers.set(HttpHeaders.acceptEncodingHeader, 'identity');
    if (start != null) {
      request.headers.set(HttpHeaders.rangeHeader, 'bytes=$start-$end');
    }
    final response = await request.close().timeout(const Duration(seconds: 30));
    if (response.statusCode != (start == null ? 200 : 206) ||
        (start != null &&
            response.headers.value(HttpHeaders.contentRangeHeader) !=
                'bytes $start-$end/$total')) {
      await response.listen((_) {}).cancel();
      throw const HttpException('服务器不支持本次更新下载');
    }
    return _readResponse(response, limit);
  }

  Future<Uint8List?> getManifest(Uri url, int limit) async {
    final request = await client
        .getUrl(url)
        .timeout(const Duration(seconds: 15));
    request.followRedirects = false;
    request.headers.set(HttpHeaders.acceptEncodingHeader, 'identity');
    final response = await request.close().timeout(const Duration(seconds: 30));
    if (response.statusCode == 404) {
      await response.listen((_) {}).cancel();
      return null;
    }
    if (response.statusCode != 200) {
      await response.listen((_) {}).cancel();
      throw const HttpException('服务器暂时无法提供更新清单');
    }
    return _readResponse(response, limit);
  }

  Future<Uint8List> _readResponse(Stream<List<int>> response, int limit) async {
    final output = BytesBuilder(copy: false);
    await for (final bytes in response.timeout(const Duration(seconds: 30))) {
      if (output.length + bytes.length > limit) {
        throw const HttpException('下载超过声明大小');
      }
      output.add(bytes);
    }
    return output.takeBytes();
  }

  Future<File> download(
    UpdateManifest manifest,
    String installedPath,
    Directory cache,
    DownloadStats stats,
    void Function() progress,
  ) async {
    await cache.create(recursive: true);
    final partial = File('${cache.path}/update-${manifest.versionCode}.part');
    final ready = File('${cache.path}/update-${manifest.versionCode}.apk');
    if (await ready.exists() && await fileDigest(ready) == manifest.sha256) {
      return ready;
    }
    try {
      try {
        final oldFile = File(installedPath);
        final oldChunks = await indexApk(oldFile);
        final index = {for (final c in oldChunks) c.key: c};
        if (!manifest.chunks.any((c) => index.containsKey(c.key))) {
          throw const FormatException('没有可复用分块');
        }
        final old = await oldFile.open();
        final output = await partial.open(mode: FileMode.write);
        try {
          var i = 0;
          while (i < manifest.chunks.length) {
            final c = manifest.chunks[i],
                previous = index[manifest.chunks[i].key];
            if (previous != null) {
              await old.setPosition(previous.offset);
              final data = await old.read(c.size);
              if (data.length != c.size || await digest(data) != c.sha256) {
                throw const FormatException('原包分块已变化');
              }
              await output.writeFrom(data);
              stats.reused += data.length;
              i++;
            } else {
              var last = i, bytes = c.size;
              while (last + 1 < manifest.chunks.length &&
                  !index.containsKey(manifest.chunks[last + 1].key) &&
                  bytes + manifest.chunks[last + 1].size <= 4 * 1024 * 1024) {
                bytes += manifest.chunks[++last].size;
              }
              final data = await get(
                manifest.url,
                bytes,
                start: c.offset,
                end: c.offset + bytes - 1,
                total: manifest.size,
              );
              stats.downloaded += data.length;
              if (data.length != bytes) throw const FormatException('下载分块不完整');
              var pos = 0;
              for (var n = i; n <= last; n++) {
                final part = manifest.chunks[n];
                if (await digest(
                      Uint8List.sublistView(data, pos, pos + part.size),
                    ) !=
                    part.sha256) {
                  throw const FormatException('下载分块校验失败');
                }
                pos += part.size;
              }
              await output.writeFrom(data);
              i = last + 1;
            }
            progress();
          }
          await output.flush();
        } finally {
          await old.close();
          await output.close();
        }
        if (await fileDigest(partial) != manifest.sha256) {
          throw const FormatException('增量重建校验失败');
        }
      } catch (_) {
        // 原包不可复用或Range失效时只回退一次；整包仍须通过相同的最终摘要校验。
        stats.fullFallback = true;
        stats.reused = 0;
        // 整包使用流式落盘，避免大 APK 占满手机内存。
        final request = await client
            .getUrl(manifest.url)
            .timeout(const Duration(seconds: 15));
        request.followRedirects = false;
        request.headers.set(HttpHeaders.acceptEncodingHeader, 'identity');
        final response = await request.close().timeout(
          const Duration(seconds: 30),
        );
        if (response.statusCode != 200) {
          await response.listen((_) {}).cancel();
          throw const HttpException('整包下载失败');
        }
        final output = await partial.open(mode: FileMode.write);
        var received = 0;
        try {
          await for (final data in response.timeout(
            const Duration(seconds: 30),
          )) {
            received += data.length;
            if (received > manifest.size) {
              throw const FormatException('整包超过声明大小');
            }
            await output.writeFrom(data);
            stats.downloaded += data.length;
            progress();
          }
          await output.flush();
        } finally {
          await output.close();
        }
        if (received != manifest.size ||
            await fileDigest(partial) != manifest.sha256) {
          throw const FormatException('整包校验失败');
        }
        progress();
      }
      if (await ready.exists()) await ready.delete();
      return await partial.rename(ready.path);
    } catch (_) {
      if (await partial.exists()) await partial.delete();
      rethrow;
    }
  }
}
