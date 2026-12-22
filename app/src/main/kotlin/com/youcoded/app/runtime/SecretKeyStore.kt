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
    private const val REFUSED = "secret_key_refused"

    @Synchronized
    fun key(context: Context): String {
        val prefs = PairedDeviceStore.prefs(context)
        val encrypted = PairedDeviceStore.isEncrypted(prefs)
        val flags = context.applicationContext.getSharedPreferences(FLAGS, Context.MODE_PRIVATE)
        // A passing failure must not put a second key in use: stop once, so Try again can open the store.
        if (refusesStandIn(encrypted, flags.getBoolean(HAD_ENCRYPTED_KEY, false), flags.getBoolean(REFUSED, false))) {
            flags.edit().putBoolean(REFUSED, true).commit()
            error("The phone’s secure storage did not open, so saved API keys cannot be read.")
        }
        val hex = prefs.getString(PREF, null)?.takeIf { it.length == 64 }
            ?: ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
                .also { prefs.edit().putString(PREF, it).commit() }
        if (encrypted) flags.edit().putBoolean(HAD_ENCRYPTED_KEY, true).remove(REFUSED).apply()
        return hex
    }

    /** Only once: a store that stays broken must not lock the app for good, so the next start goes on with the
     *  stand-in (the encrypted key is left where it is). A phone whose keystore never worked is not stopped at all. */
    fun refusesStandIn(encrypted: Boolean, hadEncryptedKey: Boolean, refusedBefore: Boolean): Boolean =
        !encrypted && hadEncryptedKey && !refusedBefore
}
