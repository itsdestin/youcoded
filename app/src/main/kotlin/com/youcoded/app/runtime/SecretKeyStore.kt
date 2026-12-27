package com.youcoded.app.runtime

import android.content.Context
import android.content.SharedPreferences
import java.io.File
import java.security.SecureRandom

/**
 * What the backend is handed at each start: the secret that seals saved API keys and the Mesh device keys, plus the word for
 * where it is kept (contract: [SecretVault]). One secret in use, ever: none is handed out or made while the one in use is out
 * of reach, or everything saved under it would be unreadable.
 *
 * The secret is wrapped by an Android Keystore key and kept in the no-backup folder. The older storage (encrypted preferences,
 * or a plain stand-in while those will not open) is read directly, so "no old secret" is never confused with "could not read it".
 */
object SecretKeyStore {
    private const val PREF = "backend_secret_key"
    private const val FLAGS = "backend_flags"
    private const val HAD_ENCRYPTED_KEY = "secret_key_encrypted"

    private fun isHex64(v: String?) = v != null && v.length == 64 && v.all { it in "0123456789abcdefABCDEF" }

    private class OldPrefs(val app: Context) : LegacySecrets {
        private fun flags() = app.getSharedPreferences(FLAGS, Context.MODE_PRIVATE)

        override fun read(): LegacyRead {
            val enc = try { PairedDeviceStore.encryptedOrThrow(app) } catch (_: Exception) { return LegacyRead.Unreadable }
            val inEnc = try { enc.getString(PREF, null) } catch (_: Exception) { return LegacyRead.Unreadable }
            if (isHex64(inEnc)) {
                flags().edit().putBoolean(HAD_ENCRYPTED_KEY, true).apply()
                return LegacyRead.Present(inEnc!!)
            }
            val inPlain = try { PairedDeviceStore.plainPrefs(app).getString(PREF, null) } catch (_: Exception) { return LegacyRead.Unreadable }
            return if (isHex64(inPlain)) LegacyRead.Present(inPlain!!) else LegacyRead.Absent
        }

        override fun remove(): Boolean = try {
            // commit(), not apply(): "removed" must be durable before the marker that guards the move is cleared.
            val a = PairedDeviceStore.encryptedOrThrow(app).edit().remove(PREF).commit()
            val b = PairedDeviceStore.plainPrefs(app).edit().remove(PREF).commit()
            a && b
        } catch (_: Exception) { false }

        /** Used while the Keystore or the old store is unusable: the secret kept in preferences, by [pick]'s rules. */
        override fun fallbackKey(): String? = try {
            val prefs = PairedDeviceStore.prefs(app)
            val encrypted = PairedDeviceStore.isEncrypted(prefs)
            val flags = flags()
            val hex = pick(
                secure = if (encrypted) Slot(prefs) else null,
                plain = Slot(PairedDeviceStore.plainPrefs(app)),
                // The file covers a phone updated from a version that did not set the flag.
                secureWorkedBefore = flags.getBoolean(HAD_ENCRYPTED_KEY, false) ||
                    File(app.applicationInfo.dataDir, "shared_prefs/${PairedDeviceStore.ENCRYPTED_PREFS}.xml").exists(),
                hadKey = flags.getBoolean(HAD_ENCRYPTED_KEY, false),
            ) { SecretVault.hex(ByteArray(32).also { SecureRandom().nextBytes(it) }) }
            if (encrypted) flags.edit().putBoolean(HAD_ENCRYPTED_KEY, true).apply()
            hex
        } catch (_: Exception) { null }
    }

    private fun vault(context: Context): SecretVault {
        val app = context.applicationContext
        return SecretVault(dir = File(app.noBackupFilesDir, "secret-vault"), wrapper = AndroidKeystoreWrapper(), legacy = OldPrefs(app))
    }

    /** Never throws; any failure comes back as a word the backend understands (see [SecretVault.open]). */
    @Synchronized
    fun open(context: Context): SecretVault.Opened = try {
        vault(context).open()
    } catch (_: Exception) {
        SecretVault.Opened(null, SecretVault.UNAVAILABLE)
    }

    /** For pairing again after a lost key (backend mesh/key-loss.ts): forgets the loss once the old Mesh key file is gone. */
    @Synchronized
    fun acknowledgeLoss(context: Context) = vault(context).acknowledgeLoss()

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
