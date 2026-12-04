package com.youcoded.app.runtime

import android.content.Context
import java.io.File

/**
 * What the backend is handed at each start: the secret that seals saved API keys and the Mesh device keys, plus the truthful
 * word for where it is kept (see [SecretVault] for the full contract with the backend).
 *
 * WHY (2026-12-04, Mesh phone secret store): the secret used to sit in encrypted preferences whose own key could silently fall
 * back to a plain preferences file. It is now wrapped by a non-exportable Android Keystore key, kept only as ciphertext in the
 * no-backup folder, and an upgrade moves the old value in once so saved API keys keep working.
 */
object SecretKeyStore {
    private const val PREF = "backend_secret_key"
    private const val LEGACY_PREFS = "remote_devices" // the plain fallback file PairedDeviceStore.prefs() can return

    private fun vault(context: Context): SecretVault {
        val app = context.applicationContext
        return SecretVault(
            dir = File(app.noBackupFilesDir, "secret-vault"),
            wrapper = AndroidKeystoreWrapper(),
            legacy = { try { PairedDeviceStore.prefs(app).getString(PREF, null) } catch (_: Exception) { null } },
            // WHY removed from BOTH places: the value must not remain readable in preferences once the Keystore holds it.
            onLegacyMigrated = {
                try { PairedDeviceStore.prefs(app).edit().remove(PREF).commit() } catch (_: Exception) {}
                try { app.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE).edit().remove(PREF).commit() } catch (_: Exception) {}
            },
        )
    }

    @Synchronized
    fun open(context: Context): SecretVault.Opened = vault(context).open()

    /** For the pair-again flow (not built yet): forget the loss after the old Mesh key file has been removed. */
    @Synchronized
    fun acknowledgeLoss(context: Context) = vault(context).acknowledgeLoss()
}
