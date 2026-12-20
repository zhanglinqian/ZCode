package dev.fenjue.fenjue_mobile

import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors

class MainActivity : FlutterActivity() {
    private val updateIo = Executors.newSingleThreadExecutor()
    // 手机端局域网发现（docs/paired-devices/README.md §7.1「手机端发现」）：Dart 开始监听即发现。
    private val lanDiscovery by lazy { LanDiscoveryChannel(applicationContext) }
    private val signatureFlags: Int get() = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        EventChannel(flutterEngine.dartExecutor.binaryMessenger, "dev.fenjue.mobile/lan_discovery").setStreamHandler(lanDiscovery)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "dev.fenjue.mobile/updates").setMethodCallHandler { call, result ->
            updateIo.execute {
                try {
                    when (call.method) {
                        "installed" -> {
                            val info = packageManager.getPackageInfo(packageName, signatureFlags)
                            val value = mapOf("versionName" to info.versionName, "versionCode" to code(info), "packageName" to packageName, "apkPath" to applicationInfo.sourceDir, "cachePath" to File(cacheDir, "updates").absolutePath)
                            runOnUiThread { result.success(value) }
                        }
                        "install" -> {
                            val path = call.argument<String>("path") ?: error("Missing update path")
                            val directory = File(cacheDir, "updates").canonicalFile
                            val apk = File(path).canonicalFile
                            // 只允许安装私有更新缓存中经过核对的同包名、同证书新版本，不接受任意文件分享。
                            require(apk.parentFile == directory && apk.name.matches(Regex("update-[0-9]+\\.apk")) && apk.isFile) { "Invalid update path" }
                            val archive = packageManager.getPackageArchiveInfo(apk.path, signatureFlags) ?: error("Invalid APK")
                            val installed = packageManager.getPackageInfo(packageName, signatureFlags)
                            require(archive.packageName == packageName && code(archive) > code(installed)) { "Update identity/version mismatch" }
                            require(certificates(archive) == certificates(installed)) { "Update signer mismatch" }
                            runOnUiThread {
                                try {
                                    if (Build.VERSION.SDK_INT >= 26 && !packageManager.canRequestPackageInstalls()) {
                                        startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
                                        result.success("permissionRequired")
                                    } else {
                                        val uri = FileProvider.getUriForFile(this, "$packageName.updates", apk)
                                        startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION).apply { clipData = ClipData.newRawUri("update", uri) })
                                        result.success("installerOpened")
                                    }
                                } catch (e: Exception) { result.error("update.install", e.message, null) }
                            }
                        }
                        else -> runOnUiThread { result.notImplemented() }
                    }
                } catch (e: Exception) { runOnUiThread { result.error("update.invalid", e.message, null) } }
            }
        }
    }
    private fun code(info: PackageInfo): Long = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
    private fun certificates(info: PackageInfo): List<String> {
        val signatures = if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures
        require(!signatures.isNullOrEmpty()) { "APK has no signing certificate" }
        return signatures.map { MessageDigest.getInstance("SHA-256").digest(it.toByteArray()).joinToString("") { b -> "%02x".format(b.toInt() and 255) } }.sorted()
    }
    override fun onDestroy() { lanDiscovery.close(); updateIo.shutdown(); super.onDestroy() }
}
