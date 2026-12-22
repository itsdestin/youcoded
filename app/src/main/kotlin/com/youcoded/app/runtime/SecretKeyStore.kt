package com.youcoded.app.runtime

import android.content.Context
import java.security.SecureRandom

/**
 * The key for saved API keys (headless safeStorage): 32 random bytes in encrypted preferences, passed
 * to the backend in its environment and never written by it.
 */
object SecretKeyStore {
    private const val PREF = "backend_secret_key"
    private const val FLAGS = "backend_flags"
    private const val HAD_ENCRYPTED_KEY = "secret_key_encrypted"

    @Synchronized
    fun key(context: Context): String {
        val prefs = PairedDeviceStore.prefs(context)
        val encrypted = PairedDeviceStore.isEncrypted(prefs)
        val flags = context.applicationContext.getSharedPreferences(FLAGS, Context.MODE_PRIVATE)
        // A new key here would make every saved API key unreadable, and lose any entered during this run.
        check(!refusesStandIn(encrypted, flags.getBoolean(HAD_ENCRYPTED_KEY, false))) {
            "The phone’s secure storage did not open, so saved API keys cannot be read."
        }
        val hex = prefs.getString(PREF, null)?.takeIf { it.length == 64 }
            ?: ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
                .also { prefs.edit().putString(PREF, it).commit() }
        if (encrypted) flags.edit().putBoolean(HAD_ENCRYPTED_KEY, true).apply()
        return hex
    }

    /** The stand-in store does not hold a key that was made in the encrypted one. A phone whose keystore never worked
     *  keeps using the stand-in. */
    fun refusesStandIn(encrypted: Boolean, hadEncryptedKey: Boolean): Boolean = !encrypted && hadEncryptedKey
}
