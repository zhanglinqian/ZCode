import 'dart:convert';
import 'dart:io';
import 'package:flutter/foundation.dart';
import 'platform.dart';
import 'chunks.dart';
import 'manifest.dart';
import 'downloader.dart';

enum UpdatePhase { idle, checking, available, downloading, ready, error }

class UpdateController extends ChangeNotifier {
  final UpdatePlatform platform;
  final HttpClient _http = HttpClient()
    ..connectionTimeout = const Duration(seconds: 15);
  InstalledApp? installed;
  UpdateManifest? manifest;
  File? ready;
  DownloadStats stats = DownloadStats();
  UpdatePhase phase = UpdatePhase.idle;
  String message = '检查应用更新';
  bool _disposed = false;
  bool installing = false;
  UpdateController({UpdatePlatform? platform})
    : platform = platform ?? UpdatePlatform();
  bool get busy =>
      phase == UpdatePhase.checking || phase == UpdatePhase.downloading;
  void emit() {
    if (!_disposed) notifyListeners();
  }

  Future<void> check() async {
    if (busy || phase == UpdatePhase.ready) return;
    phase = UpdatePhase.checking;
    message = '正在检查更新';
    emit();
    try {
      installed = await platform.installed();
      final source = Uri.parse(updateManifestUrl);
      final downloader = UpdateDownloader(_http);
      final raw = await downloader.get(source, 8 * 1024 * 1024);
      // 签名按清单摘要寻址，发布切换时也不会读到新旧混合的一对文件。
      final sig = await downloader.get(
        source.resolve('signatures/${await digest(raw)}.sig'),
        256,
      );
      final update = await UpdateManifest.verified(
        raw,
        base64Decode(utf8.decode(sig).trim()),
        source,
      );
      if (update.packageName != installed!.packageName) {
        throw const FormatException('更新包身份不匹配');
      }
      manifest = update;
      phase = update.versionCode > installed!.versionCode
          ? UpdatePhase.available
          : UpdatePhase.idle;
      message = phase == UpdatePhase.available
          ? '发现新版本 ${update.version}'
          : '已是最新版本';
    } catch (_) {
      phase = UpdatePhase.error;
      message = '检查失败，请稍后重试（清单需通过签名校验）';
    }
    emit();
  }

  Future<void> download() async {
    if (phase != UpdatePhase.available ||
        manifest == null ||
        installed == null) {
      return;
    }
    phase = UpdatePhase.downloading;
    message = '正在分析已安装版本';
    stats = DownloadStats();
    emit();
    try {
      ready = await UpdateDownloader(_http).download(
        manifest!,
        installed!.apkPath,
        Directory(installed!.cachePath),
        stats,
        () {
          message = stats.fullFallback ? '正在下载完整更新包' : '正在下载增量更新';
          emit();
        },
      );
      phase = UpdatePhase.ready;
      message = '更新已校验，可安装';
    } catch (_) {
      phase = UpdatePhase.error;
      message = '更新下载失败，原应用未改动，请重试';
    }
    emit();
  }

  Future<void> install() async {
    if (phase != UpdatePhase.ready || ready == null || installing) return;
    installing = true;
    emit();
    try {
      final result = await platform.install(ready!.path);
      message = result == 'permissionRequired'
          ? '请允许焚诀安装更新，返回后点击继续安装'
          : '请在系统弹窗中确认更新';
    } catch (_) {
      message = '无法安装：请检查更新包版本、签名及系统安装权限';
    } finally {
      installing = false;
    }
    emit();
  }

  @override
  void dispose() {
    _disposed = true;
    _http.close(force: true);
    super.dispose();
  }
}
