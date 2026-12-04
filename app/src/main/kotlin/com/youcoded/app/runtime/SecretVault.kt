package com.youcoded.app.runtime

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.SecureRandom

/**
 * The phone's secret store for the backend (design 5.1 "Keys", section 8). Holds ONE 32-byte secret, wrapped (encrypted) by a
 * non-exportable Android Keystore key, and tells the backend truthfully what happened.
 *
 * THE CONTRACT with the TypeScript side (desktop/src/main/mesh/keystore.ts, headless/electron-headless.ts):
 *  - [Opened.keyHex] goes to the backend on stdin as "key" (64 hex chars), [Opened.storeWord] as "keyStore".
 *  - storeWord "android_keystore": the Keystore key really wrapped/unwrapped the secret. The only word that lets the Mesh run.
 *  - storeWord "key_lost": the Keystore key that wrapped the secret is gone or invalidated (new lock screen policy, restore onto
 *    another phone, corrupted blob). The Mesh then refuses with "key-lost" and the device must say it needs to pair again. It must
 *    NEVER quietly start a new identity. A fresh secret is still handed over so older features (saved API keys) keep working as
 *    they always did; the Mesh keeps reporting "key_lost" (a marker file) until [acknowledgeLoss] is called by the pair-again flow.
 *  - storeWord "unavailable": the Keystore could not be used at all right now. No key is sent (the backend then has no secret
 *    store and the Mesh refuses). Nothing is ever written in plain text as a fallback.
 *
 * WHY an interface for the Keystore ([KeyWrapper]): so the rules above are unit-tested with a fake that can lose its key.
 * Only the wrapped (encrypted) blob touches disk, in the no-backup folder, so a restore can never carry it to another phone.
 */
interface KeyWrapper {
    /** Encrypts [plain] with the Keystore key, creating the key on first use. */
    fun wrap(plain: ByteArray): ByteArray
    /** Decrypts. Throws [KeyGone] when the key is missing/invalidated or the blob does not open; [KeystoreUnavailable] on a transient failure. */
    fun unwrap(blob: ByteArray): ByteArray
    /** Deletes the Keystore key (used before a replacement is made after a loss). */
    fun reset()
}
class KeyGone(message: String) : Exception(message)
class KeystoreUnavailable(message: String, cause: Throwable? = null) : Exception(message, cause)

class SecretVault(
    private val dir: File,
    private val wrapper: KeyWrapper,
    /** The pre-vault key from the old encrypted preferences, if any, so saved API keys survive the upgrade. Returns 64 hex chars or null. */
    private val legacy: () -> String? = { null },
    private val onLegacyMigrated: () -> Unit = {},
) {
    data class Opened(val keyHex: String?, val storeWord: String)

    private val blobFile get() = File(dir, "secret.wrapped")
    private val lostMarker get() = File(dir, "secret.lost")

    @Synchronized
    fun open(): Opened {
        try {
            dir.mkdirs()
            if (blobFile.exists()) {
                val plain = try { wrapper.unwrap(blobFile.readBytes()) } catch (_: KeyGone) { null }
                if (plain != null && plain.size == 32) return Opened(hex(plain), if (lostMarker.exists()) KEY_LOST else KEYSTORE)
                // The blob exists but cannot be opened: the Keystore key is gone. Record it BEFORE replacing anything, so a crash
                // between the two steps still leaves "lost" on record.
                markLost()
                return Opened(replaceSecret(mint()), KEY_LOST)
            }
            if (lostMarker.exists()) return Opened(replaceSecret(mint()), KEY_LOST)
            val first = legacy()?.takeIf { it.length == 64 && it.all { c -> c in "0123456789abcdefABCDEF" } }?.let { unhex(it) }
            val hexKey = replaceSecret(first ?: mint())
            if (first != null) onLegacyMigrated()
            return Opened(hexKey, KEYSTORE)
        } catch (e: KeystoreUnavailable) {
            return Opened(null, UNAVAILABLE)
        }
    }

    /** For the future pair-again flow, after it has removed the old Mesh key file: clears the "lost" record so the Mesh may start again. */
    @Synchronized
    fun acknowledgeLoss() { lostMarker.delete() }

    private fun mint(): ByteArray = ByteArray(32).also { SecureRandom().nextBytes(it) }

    private fun replaceSecret(secret: ByteArray): String {
        // A wrapper whose key was invalidated would refuse to wrap, so drop it first when a blob already existed.
        if (blobFile.exists()) wrapper.reset()
        val blob = wrapper.wrap(secret)
        val tmp = File(dir, "secret.wrapped.tmp")
        FileOutputStream(tmp).use { it.write(blob); it.fd.sync() } // durable before it replaces the old blob
        Files.move(tmp.toPath(), blobFile.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        return hex(secret)
    }

    private fun markLost() {
        FileOutputStream(lostMarker).use { it.write(1); it.fd.sync() }
    }

    companion object {
        const val KEYSTORE = "android_keystore"
        const val KEY_LOST = "key_lost"
        const val UNAVAILABLE = "unavailable"
        fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }
        fun unhex(s: String) = ByteArray(32) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
    }
}
