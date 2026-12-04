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
 *  - storeWord "basic_text": the Keystore could not be used (or the old secret could not be read to move it), so the backend is
 *    handed what the pre-vault app would have handed it (the old preferences secret, unchanged storage) and the Mesh refuses to
 *    start on this phone. Saved API keys keep working exactly as before. NOTHING is committed to the vault in this state, so the
 *    next start retries the move.
 *  - storeWord "unavailable": nothing usable at all (e.g. the vault holds the secret but the Keystore is down right now). No key is
 *    sent and NOTHING is minted: a fresh secret would make every saved API key unreadable for good.
 *
 * NEVER-LOSE RULES (reviewed 2026-12-04, findings A1/B1): a new secret is minted only when it is positively established that no old
 * secret exists (the old store was read fine and held none: a fresh install), or after a real Keystore-key loss. Every failure
 * (any exception, not only security ones) maps to one of the states above; nothing here may stop the backend from starting.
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

/** What the pre-vault app kept. [read] must say Unreadable (not Absent) whenever it cannot be SURE. */
sealed class LegacyRead {
    data class Present(val hex: String) : LegacyRead()
    /** The old store was read fine and holds no secret: a fresh install. The ONLY state that allows minting. */
    object Absent : LegacyRead()
    /** The old store could not be built or read right now. Mint nothing, commit nothing, retry next start. */
    object Unreadable : LegacyRead()
}
interface LegacySecrets {
    fun read(): LegacyRead
    /** Removes the old copies. True only when every copy is verifiably gone. */
    fun remove(): Boolean
    /** Exactly what the pre-vault app would hand the backend (get or create in its own store); null when even that fails. */
    fun fallbackKey(): String?
}
object NoLegacy : LegacySecrets {
    override fun read(): LegacyRead = LegacyRead.Absent
    override fun remove() = true
    override fun fallbackKey(): String? = null
}

class SecretVault(
    private val dir: File,
    private val wrapper: KeyWrapper,
    private val legacy: LegacySecrets = NoLegacy,
) {
    data class Opened(val keyHex: String?, val storeWord: String)

    private val blobFile get() = File(dir, "secret.wrapped")
    private val lostMarker get() = File(dir, "secret.lost")
    /** Present from before the blob is written until the old copies are verifiably removed (crash-safe migration). */
    private val pendingMarker get() = File(dir, "legacy.pending")

    /** Never throws: any failure becomes a word the backend understands. */
    @Synchronized
    fun open(): Opened = try {
        openInner()
    } catch (e: Exception) {
        android.util.Log.w("SecretVault", "vault unusable: ${e.javaClass.simpleName}") // class only: a message could echo bytes
        Opened(null, UNAVAILABLE)
    }

    private fun openInner(): Opened {
        dir.mkdirs()
        if (blobFile.exists()) {
            // A Keystore failure here is thrown on purpose: the old copy may be gone, so inventing a secret would lose every saved key.
            val plain = try { wrapper.unwrap(blobFile.readBytes()) } catch (_: KeyGone) { null }
            if (plain != null && plain.size == 32) {
                if (pendingMarker.exists()) finishMigration(hex(plain)) // an earlier run was cut off before the old copies were removed
                return Opened(hex(plain), if (lostMarker.exists()) KEY_LOST else KEYSTORE)
            }
            // The blob cannot be opened. If the old secret is STILL readable nothing is lost: re-wrap it.
            val old = legacy.read()
            if (old is LegacyRead.Present) return commit(old.hex, migrate = true)
            markLost() // recorded BEFORE anything is replaced, so a crash between the steps still leaves "lost" on record
            return Opened(replaceSecret(mint()), KEY_LOST)
        }
        if (lostMarker.exists()) return Opened(replaceSecret(mint()), KEY_LOST)
        return when (val old = legacy.read()) {
            is LegacyRead.Present -> commit(old.hex, migrate = true)
            is LegacyRead.Unreadable -> fallback() // cannot tell whether an old secret exists: do NOT mint into the vault
            is LegacyRead.Absent -> commit(hex(mint()), migrate = false)
        }
    }

    /** Wrap and store [secretHex]; on ANY failure change nothing further and hand the backend what the old app would have. */
    private fun commit(secretHex: String, migrate: Boolean): Opened {
        try {
            if (migrate) FileOutputStream(pendingMarker).use { it.write(1); it.fd.sync() } // before the blob, so a crash cannot strand the old copy
            replaceSecret(unhex(secretHex))
        } catch (e: Exception) {
            android.util.Log.w("SecretVault", "could not store in the Keystore: ${e.javaClass.simpleName}")
            if (migrate) pendingMarker.delete() // nothing was committed; the old copy is untouched
            return if (migrate) Opened(secretHex, BASIC_TEXT) else fallback()
        }
        if (migrate) finishMigration(secretHex)
        return Opened(secretHex, if (lostMarker.exists()) KEY_LOST else KEYSTORE)
    }

    /** Remove the old copies ONLY once the vault holds the same secret; keep the marker until that is proven so a later start retries. */
    private fun finishMigration(secretHex: String) {
        val done = when (val old = legacy.read()) {
            is LegacyRead.Present -> if (old.hex.equals(secretHex, true)) legacy.remove() else true // a DIFFERENT old value is never deleted
            is LegacyRead.Absent -> true
            is LegacyRead.Unreadable -> false
        }
        if (done) pendingMarker.delete()
    }

    private fun fallback(): Opened {
        val k = try { legacy.fallbackKey() } catch (_: Exception) { null }
        return if (k != null) Opened(k, BASIC_TEXT) else Opened(null, UNAVAILABLE)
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
        const val BASIC_TEXT = "basic_text"
        const val UNAVAILABLE = "unavailable"
        fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }
        fun unhex(s: String) = ByteArray(32) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
    }
}
