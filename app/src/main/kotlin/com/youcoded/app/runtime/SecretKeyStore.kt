package com.youcoded.app.runtime

import android.content.Context
import java.io.File
import java.security.SecureRandom

/**
 * What the backend is handed at each start: the secret that seals saved API keys and the Mesh device keys, plus the truthful
 * word for where it is kept (see [SecretVault] for the full contract with the backend).
 *
 * WHY (2026-12-04, Mesh phone secret store): the secret is now wrapped by a non-exportable Android Keystore key and kept only as
 * ciphertext in the no-backup folder. The OLD storage (encrypted preferences, or the plain fallback file when those could not be
 * built) is read directly here, never through the quiet fallback, so "no old secret" can never be confused with "could not read it".
 */
object SecretKeyStore {
    private const val PREF = "backend_secret_key"

    private fun isHex64(v: String?) = v != null && v.length == 64 && v.all { it in "0123456789abcdefABCDEF" }

    private class OldPrefs(val app: Context) : LegacySecrets {
        override fun read(): LegacyRead {
            val enc = try { PairedDeviceStore.encryptedOrThrow(app) } catch (_: Exception) { return LegacyRead.Unreadable }
            val inEnc = try { enc.getString(PREF, null) } catch (_: Exception) { return LegacyRead.Unreadable }
            if (isHex64(inEnc)) return LegacyRead.Present(inEnc!!)
            // Not in the encrypted file: the old app also kept it in the plain file on a phone where the encrypted one never built.
            val inPlain = try { PairedDeviceStore.plainFallback(app).getString(PREF, null) } catch (_: Exception) { return LegacyRead.Unreadable }
            return if (isHex64(inPlain)) LegacyRead.Present(inPlain!!) else LegacyRead.Absent
        }

        override fun remove(): Boolean = try {
            // commit(), not apply(): "removed" must mean durably removed before the marker that guards the migration is cleared.
            val a = PairedDeviceStore.encryptedOrThrow(app).edit().remove(PREF).commit()
            val b = PairedDeviceStore.plainFallback(app).edit().remove(PREF).commit()
            a && b
        } catch (_: Exception) { false }

        /** Exactly the pre-vault behaviour: get or create the secret in whichever store prefs() returns. */
        override fun fallbackKey(): String? = try {
            val prefs = PairedDeviceStore.prefs(app)
            prefs.getString(PREF, null)?.takeIf { it.length == 64 } ?: run {
                val hex = SecretVault.hex(ByteArray(32).also { SecureRandom().nextBytes(it) })
                prefs.edit().putString(PREF, hex).commit()
                hex
            }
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

    /** For the pair-again flow (backend mesh/key-loss.ts, via BackendService "acknowledgeKeyLoss"): forget the loss after the old Mesh key file has been removed. */
    @Synchronized
    fun acknowledgeLoss(context: Context) = vault(context).acknowledgeLoss()
}
