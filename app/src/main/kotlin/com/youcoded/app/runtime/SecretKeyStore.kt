package com.youcoded.app.runtime

import android.content.Context
import java.security.SecureRandom

/**
 * The key for saved API keys (headless safeStorage): 32 random bytes in encrypted preferences, passed
 * to the backend in its environment and never written by it.
 */
object SecretKeyStore {
    private const val PREF = "backend_secret_key"

    @Synchronized
    fun key(context: Context): String {
        val prefs = PairedDeviceStore.prefs(context)
        prefs.getString(PREF, null)?.takeIf { it.length == 64 }?.let { return it }
        val bytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val hex = bytes.joinToString("") { "%02x".format(it) }
        prefs.edit().putString(PREF, hex).commit()
        return hex
    }
}
