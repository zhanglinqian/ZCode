import 'dart:io';
import 'package:flutter/services.dart';

/// 进程是只读资产服务的唯一所有者；页面只持有自己的桥与目标连接。
class LocalWebAssets {
  static const _port = 52347;
  static Future<HttpServer>? _server;

  static Future<Uri> originFor(String deviceId) async {
    if (!RegExp(r'^[0-9a-f]{32}$').hasMatch(deviceId)) {
      throw const FormatException('Invalid asset device scope');
    }
    final flight = _server ??= _start();
    try {
      await flight;
    } catch (_) {
      if (identical(_server, flight)) _server = null;
      rethrow;
    }
    // 随机端口会使重开页面的localStorage换作用域；固定端口与设备子域同时保留草稿并隔离目标。
    return Uri(scheme: 'http', host: '$deviceId.localhost', port: _port);
  }

  static Future<HttpServer> _start() async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, _port);
    server.listen(_serve);
    return server;
  }

  static Future<void> _serve(HttpRequest request) async {
    try {
      if (request.method != 'GET' && request.method != 'HEAD') {
        request.response.statusCode = HttpStatus.methodNotAllowed;
      } else {
        final path = request.uri.path == '/'
            ? 'index.html'
            : request.uri.path.substring(1);
        if (path.contains('..') || path.contains('\\')) {
          throw const FormatException();
        }
        final data = await rootBundle.load('assets/web/$path');
        final type = path.endsWith('.js')
            ? 'application/javascript'
            : path.endsWith('.css')
            ? 'text/css'
            : path.endsWith('.html')
            ? 'text/html'
            : 'application/octet-stream';
        request.response.headers.set(
          HttpHeaders.contentTypeHeader,
          '$type; charset=utf-8',
        );
        if (request.method == 'GET') {
          request.response.add(
            data.buffer.asUint8List(data.offsetInBytes, data.lengthInBytes),
          );
        }
      }
    } catch (_) {
      if (!request.response.headers.chunkedTransferEncoding) {
        request.response.statusCode = HttpStatus.notFound;
      }
    } finally {
      try {
        await request.response.close();
      } on IOException {
        // 页面退出会取消未完成的静态请求，不影响进程资产服务或其他页面。
      }
    }
  }
}
