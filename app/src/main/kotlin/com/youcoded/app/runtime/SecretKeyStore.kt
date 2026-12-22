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
        val secure = PairedDeviceStore.isEncrypted(prefs)
        existingKey(
            secure, if (secure) prefs.getString(PREF, null) else null,
            PairedDeviceStore.plainPrefs(context).getString(PREF, null),
            PairedDeviceStore.hasEncryptedStore(context),
        )?.let { found ->
            if (secure) prefs.edit().putString(PREF, found).commit()
            return found
        }
        val bytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val hex = bytes.joinToString("") { "%02x".format(it) }
        prefs.edit().putString(PREF, hex).commit()
        return hex
    }

    /**
     * The saved key to use, or null to make one. Throws rather than replace a key that cannot be read right
     * now: a new one would leave every saved API key unreadable. A phone whose secure storage never worked
     * keeps its unencrypted key.
     */
    fun existingKey(secureUp: Boolean, secureKey: String?, plainKey: String?, secureStoreExists: Boolean): String? {
        check(secureUp || !secureStoreExists) { "The phone's secure storage could not be opened, so your saved keys can't be unlocked." }
        return secureKey?.takeIf { it.length == 64 } ?: plainKey?.takeIf { it.length == 64 }
    }
}
