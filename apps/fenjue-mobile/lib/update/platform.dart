import 'package:flutter/services.dart';

class InstalledApp {
  final String versionName, packageName, apkPath, cachePath;
  final int versionCode;
  InstalledApp(Map<dynamic, dynamic> value)
    : versionName = value['versionName'] as String,
      packageName = value['packageName'] as String,
      apkPath = value['apkPath'] as String,
      cachePath = value['cachePath'] as String,
      versionCode = value['versionCode'] as int;
}

class UpdatePlatform {
  static const channel = MethodChannel('dev.fenjue.mobile/updates');
  Future<InstalledApp> installed() async =>
      InstalledApp((await channel.invokeMapMethod('installed'))!);
  Future<String> install(String path) async =>
      (await channel.invokeMethod<String>('install', {'path': path}))!;
}
