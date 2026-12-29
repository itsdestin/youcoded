package com.youcoded.app.runtime

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import java.net.Inet4Address
import org.json.JSONArray
import org.json.JSONObject

/** The addresses the phone has on a local network, for the same-wifi path between the person's own devices. */
object LocalNetworks {
    @Suppress("DEPRECATION") // allNetworks: the replacement is a callback, and this is a one-off question
    fun of(cm: ConnectivityManager): JSONArray {
        val out = JSONArray()
        for (network in cm.allNetworks) {
            val caps = cm.getNetworkCapabilities(network) ?: continue
            // WHY by Android's own word for each network, not by interface names (which differ by maker): only wifi and cable count, never
            // mobile data or a VPN. The phone's own hotspot is not one of these networks either.
            val link = cm.getLinkProperties(network) ?: continue
            // The one VPN that counts is Tailscale, known by its own IPv6 range (desktop mesh/direct/discovery.ts).
            val tailscale = link.linkAddresses.any { it.address.hostAddress?.startsWith("fd7a:115c:a1e0:") == true }
            if (!tailscale) {
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue
                if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) && !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) continue
            }
            for (a in link.linkAddresses) {
                out.put(
                    JSONObject().put("name", link.interfaceName ?: "wlan0").put("address", a.address.hostAddress?.substringBefore('%') ?: continue)
                        .put("family", if (a.address is Inet4Address) 4 else 6).put("prefix", a.prefixLength),
                )
            }
        }
        return out
    }
}
