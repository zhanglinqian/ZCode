package dev.fenjue.fenjue_mobile

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.os.ext.SdkExtensions
import io.flutter.plugin.common.EventChannel
import java.net.Inet4Address
import java.util.concurrent.Executors

/**
 * 手机端局域网发现（docs/paired-devices/README.md §7.1「手机端发现」）。
 *
 * 此前手机没有任何发现能力：地址只来自配对码和地址通告，两端都换网络后必须先经中继连一次才能拿到
 * 新地址。这里用系统 NsdManager 浏览电脑广播的 `_fenjue-paired._tcp`，把每条服务交给 Dart 写入候选表。
 * 发现结果只是候选，可用与否仍由 Dart 侧的握手证明。
 *
 * 只处理 product 为 fenjue、id 为 32 位十六进制的服务，其余不去解析；发现失败只记日志。
 * Dart 开始监听即发现，取消监听或应用退到后台由 Dart 停止。
 */
class LanDiscoveryChannel(context: Context) : EventChannel.StreamHandler {
    private val appContext = context.applicationContext
    private val nsd = appContext.getSystemService(Context.NSD_SERVICE) as NsdManager
    private val executor = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private var sink: EventChannel.EventSink? = null
    /** 每次启停加一；停止后迟到的回调据此丢弃。只在主线程读写。 */
    private var generation = 0
    private var multicastLock: WifiManager.MulticastLock? = null
    private val listeners = mutableListOf<NsdManager.DiscoveryListener>()
    private val callbacks = mutableListOf<NsdManager.ServiceInfoCallback>()
    /** 旧系统一次只能解析一个服务；失败的且是「已有解析在进行」时重试一次。 */
    private val resolveQueue = ArrayDeque<Pair<NsdServiceInfo, String>>()
    private var resolving = false

    override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
        sink = events
        generation += 1
        val gen = generation
        Log.i(TAG, "discovery start sdk=${Build.VERSION.SDK_INT} ext=${tiramisuExtension()}")
        // 系统扩展 < 7 时前台应用也要自己持有组播锁才能收到组播；之后由系统处理。
        if (tiramisuExtension() < 7) acquireMulticastLock()
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) { Log.i(TAG, "discovery started $serviceType") }
            override fun onDiscoveryStopped(serviceType: String) { Log.i(TAG, "discovery stopped $serviceType") }
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) { Log.i(TAG, "discovery start failed error=$errorCode") }
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) { Log.i(TAG, "discovery stop failed error=$errorCode") }
            // 服务下线不通知 Dart：候选保留，是否可用仍由握手判定。
            override fun onServiceLost(serviceInfo: NsdServiceInfo) = Unit
            override fun onServiceFound(serviceInfo: NsdServiceInfo) { main.post {
                if (generation != gen) return@post
                val id = serviceInfo.txt("id")
                if (id == null || !DEVICE_ID.matches(id) || serviceInfo.txt("product") != PRODUCT) return@post
                Log.i(TAG, "service found id=${id.take(8)} name=${serviceInfo.serviceName}")
                resolve(serviceInfo, id, gen)
            } }
        }
        listeners += listener
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                // 限定 Wi-Fi/以太网：系统跟踪网络变化，也不把发现请求送进 VPN 通道。
                val request = NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET).build()
                nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, request, executor, listener)
            } else {
                nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
            }
        } catch (e: Exception) { Log.i(TAG, "discoverServices failed", e) }
    }

    override fun onCancel(arguments: Any?) {
        generation += 1
        main.removeCallbacksAndMessages(null)
        listeners.forEach { try { nsd.stopServiceDiscovery(it) } catch (e: IllegalArgumentException) {} }
        callbacks.forEach { try { nsd.unregisterServiceInfoCallback(it) } catch (e: IllegalArgumentException) {} }
        listeners.clear()
        callbacks.clear()
        resolveQueue.clear()
        resolving = false
        multicastLock?.let { if (it.isHeld) it.release() }
        multicastLock = null
        sink = null
        Log.i(TAG, "discovery stop")
    }

    fun close() { if (sink != null) onCancel(null); executor.shutdown() }

    private fun resolve(serviceInfo: NsdServiceInfo, id: String, gen: Int) {
        // 系统扩展 >= 7：持续订阅，地址变化会再次通知。
        if (tiramisuExtension() >= 7) {
            val callback = object : NsdManager.ServiceInfoCallback {
                override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) { Log.i(TAG, "resolve failed id=${id.take(8)} error=$errorCode") }
                override fun onServiceInfoCallbackUnregistered() = Unit
                override fun onServiceLost() { main.post {
                    if (generation == gen) { callbacks.remove(this); try { nsd.unregisterServiceInfoCallback(this) } catch (e: IllegalArgumentException) {} } }
                }
                override fun onServiceUpdated(service: NsdServiceInfo) { main.post { if (generation == gen) emit(service, id) } }
            }
            callbacks += callback
            try { nsd.registerServiceInfoCallback(serviceInfo, executor, callback) } catch (e: Exception) { Log.i(TAG, "registerServiceInfoCallback failed", e) }
            return
        }
        resolveQueue.addLast(serviceInfo to id)
        resolveNext(gen)
    }

    private fun resolveNext(gen: Int) {
        if (resolving || resolveQueue.isEmpty()) return
        val (serviceInfo, id) = resolveQueue.removeFirst()
        resolving = true
        var retried = false
        val listener = object : NsdManager.ResolveListener {
            override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) { main.post {
                if (generation != gen) return@post
                // 旧系统同时只允许一个解析在进行；稍后重试一次。
                if (errorCode == NsdManager.FAILURE_ALREADY_ACTIVE && !retried) {
                    retried = true
                    resolving = false
                    resolveQueue.addFirst(serviceInfo to id)
                    main.postDelayed({ if (generation == gen) resolveNext(gen) }, 1000)
                } else {
                    Log.i(TAG, "resolve failed id=${id.take(8)} error=$errorCode")
                    resolving = false
                    resolveNext(gen)
                } }
            }
            override fun onServiceResolved(serviceInfo: NsdServiceInfo) { main.post {
                if (generation == gen) emit(serviceInfo, id)
                resolving = false
                resolveNext(gen)
            } }
        }
        try { nsd.resolveService(serviceInfo, listener) } catch (e: IllegalArgumentException) {
            // 解析已经开始后 stopServiceDiscovery 之前抛出：视为失败继续下一条。
            resolving = false
            resolveNext(gen)
        }
    }

    /** 只把 IPv4 地址交给 Dart；手机侧的候选表只收 IPv4 字面量。 */
    private fun emit(serviceInfo: NsdServiceInfo, id: String) {
        val hosts = if (Build.VERSION.SDK_INT >= 34) serviceInfo.hostAddresses else listOfNotNull(serviceInfo.host)
        val ipv4 = hosts.filterIsInstance<Inet4Address>().map { it.hostAddress!! }.distinct()
        if (ipv4.isEmpty() || serviceInfo.port <= 0) return
        Log.i(TAG, "service resolved id=${id.take(8)} port=${serviceInfo.port} hosts=$ipv4")
        sink?.success(mapOf("id" to id, "name" to serviceInfo.serviceName, "product" to PRODUCT, "port" to serviceInfo.port, "hosts" to ipv4))
    }

    private fun acquireMulticastLock() {
        try {
            val wifi = appContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            multicastLock = wifi.createMulticastLock("fenjue-lan-discovery").apply { setReferenceCounted(false); acquire() }
        } catch (e: Exception) { Log.i(TAG, "multicast lock unavailable", e) }
    }

    private fun tiramisuExtension(): Int = SdkExtensions.getExtensionVersion(Build.VERSION_CODES.TIRAMISU)

    companion object {
        private const val TAG = "FenJueLan"
        private const val SERVICE_TYPE = "_fenjue-paired._tcp"
        private const val PRODUCT = "fenjue"
        private val DEVICE_ID = Regex("^[0-9a-f]{32}$")
        private fun NsdServiceInfo.txt(key: String): String? = attributes?.get(key)?.toString(Charsets.UTF_8)
    }
}
