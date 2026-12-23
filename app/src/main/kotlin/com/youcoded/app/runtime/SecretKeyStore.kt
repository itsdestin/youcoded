package com.youcoded.app.runtime

import android.content.Context
import android.content.SharedPreferences
import java.io.File
import java.security.SecureRandom

/**
 * The key for saved API keys (headless safeStorage): 32 random bytes in encrypted preferences, passed
 * to the backend and never written by it. Null while the key in use is out of reach: a second key would
 * make everything saved under the first unreadable.
 */
object SecretKeyStore {
    private const val PREF = "backend_secret_key"
    private const val FLAGS = "backend_flags"
    private const val HAD_ENCRYPTED_KEY = "secret_key_encrypted"

    @Synchronized
    fun key(context: Context): String? {
        val app = context.applicationContext
        val prefs = PairedDeviceStore.prefs(app)
        val encrypted = PairedDeviceStore.isEncrypted(prefs)
        val flags = app.getSharedPreferences(FLAGS, Context.MODE_PRIVATE)
        val hex = pick(
            secure = if (encrypted) Slot(prefs) else null,
            plain = Slot(PairedDeviceStore.plainPrefs(app)),
            // The file covers a phone updated from a version that did not set the flag.
            secureWorkedBefore = flags.getBoolean(HAD_ENCRYPTED_KEY, false) ||
                File(app.applicationInfo.dataDir, "shared_prefs/${PairedDeviceStore.ENCRYPTED_PREFS}.xml").exists(),
            hadKey = flags.getBoolean(HAD_ENCRYPTED_KEY, false),
        ) { ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) } }
        if (encrypted) flags.edit().putBoolean(HAD_ENCRYPTED_KEY, true).apply()
        return hex
    }

    /** Where a key can be kept. */
    interface Store {
        fun read(): String?
        fun write(hex: String): Boolean
        fun clear()
    }

    private class Slot(private val prefs: SharedPreferences) : Store {
        override fun read(): String? = prefs.getString(PREF, null)?.takeIf { it.length == 64 }
        override fun write(hex: String): Boolean = prefs.edit().putString(PREF, hex).commit()
        override fun clear() { prefs.edit().remove(PREF).commit() }
    }

    /**
     * [secure] is null while the encrypted store will not open. [plain] holds the stand-in of a phone whose
     * store has not worked: it moves into [secure] the first time that opens, so what it sealed stays readable.
     */
    fun pick(secure: Store?, plain: Store, secureWorkedBefore: Boolean, hadKey: Boolean, newKey: () -> String): String? {
        if (secure != null) {
            secure.read()?.let { return it }
            val standIn = plain.read()
            val hex = standIn ?: newKey()
            if (secure.write(hex) && standIn != null) plain.clear()
            return hex
        }
        if (hadKey) return null
        plain.read()?.let { return it }
        if (secureWorkedBefore) return null
        return newKey().also { plain.write(it) }
    }
}
