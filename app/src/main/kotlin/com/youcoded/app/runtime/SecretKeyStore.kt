package com.youcoded.app.runtime

import android.content.Context
import java.security.SecureRandom

/**
 * The key the backend seals saved API keys with (desktop/src/main/headless/electron-headless.ts → safeStorage).
 *
 * WHY (2026-10-14, Android clean rebuild): on a computer Electron's safeStorage uses the OS keychain; on the
 * phone the key is 32 random bytes made once and kept in the app's encrypted preferences, whose own key lives
 * in the Android Keystore. The backend gets it in its environment at each start and never writes it down.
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
