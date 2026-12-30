package dev.fenjue.fenjue_mobile

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import java.net.Inet4Address

// VPN 可能是默认网络。每次拨号读取底层 Wi-Fi/以太网的实际前缀，不把隧道当作本地网段。
@Suppress("DEPRECATION") // 只取一次快照，不持有跨会话的网络监听器。
internal fun lanPrefixes(manager: ConnectivityManager): List<String> =
    manager.allNetworks.flatMap { network ->
        val caps = manager.getNetworkCapabilities(network) ?: return@flatMap emptyList()
        if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN) ||
            !(caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))
        ) return@flatMap emptyList()
        manager.getLinkProperties(network)?.linkAddresses.orEmpty()
            .filter { it.address is Inet4Address && it.prefixLength in 1..32 }
            .map { "${it.address.hostAddress}/${it.prefixLength}" }
    }.distinct()
