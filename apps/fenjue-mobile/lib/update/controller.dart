import 'dart:convert';
import 'dart:io';
import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'platform.dart';
import 'chunks.dart';
import 'manifest.dart';
import 'downloader.dart';

enum UpdatePhase { idle, checking, available, downloading, ready, error }

class _ChannelCheckResult {
  final UpdateManifest? manifest;
  final bool failed;
  const _ChannelCheckResult(this.manifest, {required this.failed});
}

class UpdateController extends ChangeNotifier {
  static const _channelKey = 'fenjue.mobile.receivePreviewUpdates';
  static const _storage = FlutterSecureStorage();
  bool? _preview;
  bool _saving = false;
  bool get preview => _preview == true;
  bool get canSwitch => _preview != null && !busy && !installing;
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
      _saving ||
      phase == UpdatePhase.checking ||
      phase == UpdatePhase.downloading;
  void emit() {
    if (!_disposed) notifyListeners();
  }

  Future<void> setPreview(bool value) async {
    if (!canSwitch || value == preview) return;
    _saving = true;
    emit();
    try {
      await _storage.write(key: _channelKey, value: value.toString());
    } catch (_) {
      _saving = false;
      message = '更新通道保存失败，请重试';
      emit();
      return;
    }
    _saving = false;
    if (_disposed) return;
    _preview = value;
    manifest = null;
    ready = null;
    stats = DownloadStats();
    phase = UpdatePhase.idle;
    await check();
  }

  Future<void> check() async {
    if (busy || phase == UpdatePhase.ready) return;
    phase = UpdatePhase.checking;
    message = '正在检查更新';
    emit();
    try {
      _preview ??= await _storage.read(key: _channelKey) == 'true';
      if (_disposed) return;
      installed = await platform.installed();
      final channels = preview
          ? [UpdateChannel.stable, UpdateChannel.preview]
          : [UpdateChannel.stable];
      final downloader = UpdateDownloader(_http);
      final results = await Future.wait(
        channels.map(
          (channel) => _checkChannel(channel, downloader, installed!),
        ),
      );
      if (_disposed) return;
      manifest = selectUpdateManifest(
        results.map((result) => result.manifest).whereType<UpdateManifest>(),
        installed!.versionCode,
      );
      if (manifest != null) {
        phase = UpdatePhase.available;
        message = '发现新版本 ${manifest!.version}';
      } else if (results.any((result) => result.failed)) {
        phase = UpdatePhase.error;
        message = '检查失败，请稍后重试（清单需通过签名校验）';
      } else {
        phase = UpdatePhase.idle;
        message = '已是最新版本';
      }
    } catch (_) {
      phase = UpdatePhase.error;
      message = _preview == null ? '读取更新通道失败，请重试' : '检查失败，请稍后重试（清单需通过签名校验）';
    }
    emit();
  }

  Future<_ChannelCheckResult> _checkChannel(
    UpdateChannel channel,
    UpdateDownloader downloader,
    InstalledApp current,
  ) async {
    try {
      final source = updateSource(channel == UpdateChannel.preview);
      final raw = await downloader.getManifest(source, 8 * 1024 * 1024);
      if (raw == null) return const _ChannelCheckResult(null, failed: false);
      // 签名按清单摘要寻址，发布切换时也不会读到新旧混合的一对文件。
      final sig = await downloader.get(
        source.resolve('signatures/${await digest(raw)}.sig'),
        256,
      );
      final update = await UpdateManifest.verified(
        raw,
        base64Decode(utf8.decode(sig).trim()),
        source,
        channel: channel,
      );
      if (update.packageName != current.packageName) {
        throw const FormatException('更新包身份不匹配');
      }
      return _ChannelCheckResult(update, failed: false);
    } catch (_) {
      return const _ChannelCheckResult(null, failed: true);
    }
  }

  Future<void> download() async {
    if (busy ||
        phase != UpdatePhase.available ||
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
    if (busy || phase != UpdatePhase.ready || ready == null || installing) {
      return;
    }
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
