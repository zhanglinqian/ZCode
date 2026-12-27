import 'dart:convert';
import 'package:cryptography/cryptography.dart';
import 'chunks.dart';

const updatePublicKey = 'JtjtRkvFoW3rFQkvTy1f/0mmnQteEkUN3M3DfUc4hLg=';
const updateManifestUrl = String.fromEnvironment(
  'FENJUE_ANDROID_UPDATE_MANIFEST_URL',
  defaultValue: 'http://47.93.185.158/current/android-arm64/latest.json',
);

Uri updateSource(bool preview) {
  const previewUrl = String.fromEnvironment(
    'FENJUE_ANDROID_PREVIEW_MANIFEST_URL',
  );
  if (preview && previewUrl.isNotEmpty) return Uri.parse(previewUrl);
  final uri = Uri.parse(updateManifestUrl);
  final parts = uri.pathSegments.toList();
  final index = parts.length - 3;
  if (index >= 0 && {'current', 'current-preview'}.contains(parts[index])) {
    parts[index] = preview ? 'current-preview' : 'current';
    return uri.replace(pathSegments: parts);
  }
  if (preview) throw const FormatException('未配置预览更新地址');
  return uri;
}

enum UpdateChannel { stable, preview }

class UpdateManifest {
  final String version, packageName, sha256;
  final int versionCode, size;
  final Uri url;
  final List<ApkChunk> chunks;
  final UpdateChannel channel;
  const UpdateManifest(
    this.version,
    this.versionCode,
    this.packageName,
    this.size,
    this.sha256,
    this.url,
    this.chunks, {
    this.channel = UpdateChannel.stable,
  });
  static Future<UpdateManifest> verified(
    List<int> bytes,
    List<int> signature,
    Uri source, {
    List<int>? publicKey,
    UpdateChannel channel = UpdateChannel.stable,
  }) async {
    if (bytes.length > 8 * 1024 * 1024 ||
        signature.length != 64 ||
        !await Ed25519().verify(
          bytes,
          signature: Signature(
            signature,
            publicKey: SimplePublicKey(
              publicKey ?? base64Decode(updatePublicKey),
              type: KeyPairType.ed25519,
            ),
          ),
        )) {
      throw const FormatException('更新清单签名无效');
    }
    final m = jsonDecode(utf8.decode(bytes));
    const maxSize = 512 * 1024 * 1024;
    final hash = RegExp(r'^[a-f0-9]{64}$');
    if (m is! Map<String, dynamic> ||
        m['schemaVersion'] != 1 ||
        m['algorithm'] != 'gear32-v1' ||
        m['version'] is! String ||
        m['versionCode'] is! int ||
        m['versionCode'] <= 0 ||
        m['packageName'] is! String ||
        m['size'] is! int ||
        m['size'] <= 0 ||
        m['size'] > maxSize ||
        m['sha256'] is! String ||
        !hash.hasMatch(m['sha256']) ||
        m['url'] is! String ||
        m['chunks'] is! List) {
      throw const FormatException('更新清单格式无效');
    }
    final url = Uri.parse(m['url']);
    if (!['http', 'https'].contains(url.scheme) ||
        url.origin != source.origin ||
        url.userInfo.isNotEmpty ||
        url.hasFragment) {
      throw const FormatException('更新地址无效');
    }
    final chunks = <ApkChunk>[];
    var offset = 0;
    for (final c in m['chunks']) {
      if (c is! Map ||
          c['offset'] != offset ||
          c['size'] is! int ||
          c['size'] <= 0 ||
          c['size'] > 262144 ||
          c['sha256'] is! String ||
          !hash.hasMatch(c['sha256']) ||
          chunks.length >= 32768) {
        throw const FormatException('更新分块无效');
      }
      chunks.add(ApkChunk(offset, c['size'], c['sha256']));
      offset += c['size'] as int;
    }
    if (offset != m['size'] || chunks.isEmpty) {
      throw const FormatException('更新分块大小不匹配');
    }
    return UpdateManifest(
      m['version'],
      m['versionCode'],
      m['packageName'],
      m['size'],
      m['sha256'],
      url,
      List.unmodifiable(chunks),
      channel: channel,
    );
  }
}

UpdateManifest? selectUpdateManifest(
  Iterable<UpdateManifest> candidates,
  int installedVersionCode,
) {
  UpdateManifest? selected;
  for (final candidate in candidates) {
    if (candidate.versionCode <= installedVersionCode) continue;
    if (selected == null ||
        candidate.versionCode > selected.versionCode ||
        (candidate.versionCode == selected.versionCode &&
            candidate.channel == UpdateChannel.stable &&
            selected.channel == UpdateChannel.preview)) {
      selected = candidate;
    }
  }
  return selected;
}
