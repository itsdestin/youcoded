package com.youcoded.app.ui

import java.net.NetworkInterface

/**
 * Is Tailscale on, read from network interfaces (the phone has no `tailscale` program). Carriers use
 * 100.64/10 too, so that range counts only on a VPN (tun*); Tailscale's IPv6 range counts anywhere.
 */
object TailscaleProbe {
    /** One address the phone holds: the connection's name ("tun0", "wlan0", "rmnet1") and the address as text. */
    data class Held(val connection: String, val address: String)

    fun looksOn(held: List<Held>): Boolean = held.any { h ->
        // "fe80::1%wlan0" → "fe80::1": Java appends the connection name to some IPv6 addresses.
        val address = h.address.substringBefore('%').lowercase()
        if (address.contains(':')) address.startsWith("fd7a:115c:a1e0:")
        else h.connection.startsWith("tun") && isCarrierGradeRange(address)
    }

    private fun isCarrierGradeRange(v4: String): Boolean {
        val parts = v4.split('.').map { it.toIntOrNull() ?: return false }
        return parts.size == 4 && parts[0] == 100 && parts[1] in 64..127
    }

    /** null: the phone would not say (the screen then shows no warning rather than a guess). */
    fun isOn(): Boolean? = runCatching {
        val held = mutableListOf<Held>()
        for (nic in NetworkInterface.getNetworkInterfaces() ?: return null) {
            if (!nic.isUp) continue
            for (a in nic.inetAddresses) held += Held(nic.name, a.hostAddress ?: continue)
        }
        looksOn(held)
    }.getOrNull()
}
