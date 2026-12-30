package dev.fenjue.fenjue_mobile

import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.MimeTypeMap
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors

class MainActivity : FlutterActivity() {
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    private fun stopNetworkWatch() {
        val callback = networkCallback ?: return
        networkCallback = null
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(callback)
    }

    private val networkEvents = object : EventChannel.StreamHandler {
        override fun onListen(arguments: Any?, events: EventChannel.EventSink) {
            if (Build.VERSION.SDK_INT < 24) return
            stopNetworkWatch()
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    // 页面退出后的迟到事件不能触发新会话心跳。
                    runOnUiThread { if (networkCallback === this) events.success(null) }
                }
            }
            getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(callback)
            networkCallback = callback
        }

        override fun onCancel(arguments: Any?) = stopNetworkWatch()
    }

    private val updateIo = Executors.newSingleThreadExecutor()
    private var pendingFileSelectorResult: MethodChannel.Result? = null
    private var fileSelectorAllowsMultiple = false
    private companion object {
        const val FILE_SELECTOR_REQUEST_CODE = 7701
    }

    // 手机端局域网发现（docs/paired-devices/README.md §7.1「手机端发现」）：Dart 开始监听即发现。
    private val lanDiscovery by lazy { LanDiscoveryChannel(applicationContext) }
    private val signatureFlags: Int get() = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        EventChannel(flutterEngine.dartExecutor.binaryMessenger, "dev.fenjue.mobile/default_network").setStreamHandler(networkEvents)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "dev.fenjue.mobile/lan_networks").setMethodCallHandler { call, result ->
            if (call.method != "prefixes") {
                result.notImplemented()
            } else {
                val manager = getSystemService(ConnectivityManager::class.java)
                result.success(manager?.let(::lanPrefixes).orEmpty())
            }
        }
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "dev.fenjue.mobile/session_keepalive").setMethodCallHandler { call, result ->
            try {
                when (call.method) {
                    "start" -> {
                        ContextCompat.startForegroundService(
                            this,
                            Intent(this, SessionKeepAliveService::class.java),
                        )
                        result.success(null)
                    }
                    "stop" -> {
                        stopService(Intent(this, SessionKeepAliveService::class.java))
                        result.success(null)
                    }
                    else -> result.notImplemented()
                }
            } catch (error: RuntimeException) {
                result.error("session_keepalive.failed", error.message, null)
            }
        }
        EventChannel(flutterEngine.dartExecutor.binaryMessenger, "dev.fenjue.mobile/lan_discovery").setStreamHandler(lanDiscovery)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "dev.fenjue.mobile/file_selector").setMethodCallHandler { call, result ->
            if (call.method != "open") {
                result.notImplemented()
                return@setMethodCallHandler
            }
            if (pendingFileSelectorResult != null) {
                result.error("file_selector_busy", "A file selection is already active", null)
                return@setMethodCallHandler
            }
            val arguments = call.arguments as? Map<*, *> ?: emptyMap<Any, Any>()
            val rawAcceptTypes = (arguments["acceptTypes"] as? List<*>)
                .orEmpty()
                .filterIsInstance<String>()
                .flatMap { it.split(',') }
                .map(String::trim)
                .filter(String::isNotEmpty)
            val acceptTypes = rawAcceptTypes.mapNotNull(::resolveFileSelectorMimeType).distinct()
            if (rawAcceptTypes.isNotEmpty() && acceptTypes.isEmpty()) {
                result.error("file_selector_type_unsupported", "No supported file type was requested", null)
                return@setMethodCallHandler
            }
            val allowMultiple = arguments["allowMultiple"] == true
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = when {
                    acceptTypes.isEmpty() -> "*/*"
                    acceptTypes.size == 1 -> acceptTypes.single()
                    else -> "*/*"
                }
                if (acceptTypes.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, acceptTypes.toTypedArray())
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple)
            }
            pendingFileSelectorResult = result
            fileSelectorAllowsMultiple = allowMultiple
            try {
                // ACTION_OPEN_DOCUMENT 由系统授予临时 content URI 读取权，不需要应用申请全盘存储权限。
                startActivityForResult(intent, FILE_SELECTOR_REQUEST_CODE)
            } catch (error: Exception) {
                pendingFileSelectorResult = null
                fileSelectorAllowsMultiple = false
                result.error("file_selector_open_failed", error.message, null)
            }
        }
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
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != FILE_SELECTOR_REQUEST_CODE) return
        val pending = pendingFileSelectorResult ?: return
        pendingFileSelectorResult = null
        val allowMultiple = fileSelectorAllowsMultiple
        fileSelectorAllowsMultiple = false
        if (resultCode != RESULT_OK || data == null) {
            pending.success(emptyList<String>())
            return
        }

        val selected = linkedSetOf<Uri>()
        data.clipData?.let { clipData ->
            for (index in 0 until clipData.itemCount) {
                selected += clipData.getItemAt(index).uri
            }
        }
        data.data?.let(selected::add)
        if (selected.any { it.scheme != "content" }) {
            pending.error("file_selector_invalid_uri", "The system picker returned an unsupported URI", null)
            return
        }
        val result = if (allowMultiple) selected.toList() else selected.take(1)
        pending.success(result.map(Uri::toString))
    }

    override fun onDestroy() {
        pendingFileSelectorResult?.success(emptyList<String>())
        pendingFileSelectorResult = null
        fileSelectorAllowsMultiple = false
        stopNetworkWatch()
        lanDiscovery.close()
        updateIo.shutdown()
        super.onDestroy()
    }

    private fun resolveFileSelectorMimeType(value: String): String? {
        val normalized = value.trim().lowercase()
        if (normalized.isEmpty()) return null
        val mimeParts = normalized.split('/')
        val validMimeType = mimeParts.size == 2 &&
            mimeParts.all { it == "*" || it.matches(Regex("[a-z0-9!#$&^_.+-]+")) } &&
            (mimeParts[0] != "*" || mimeParts[1] == "*")
        if (validMimeType) return normalized
        val extension = normalized.removePrefix("*.").removePrefix(".")
        if (!extension.matches(Regex("[a-z0-9]+"))) return null
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)
    }

    private fun code(info: PackageInfo): Long = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
    private fun certificates(info: PackageInfo): List<String> {
        val signatures = if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures
        require(!signatures.isNullOrEmpty()) { "APK has no signing certificate" }
        return signatures.map { MessageDigest.getInstance("SHA-256").digest(it.toByteArray()).joinToString("") { b -> "%02x".format(b.toInt() and 255) } }.sorted()
    }
}
