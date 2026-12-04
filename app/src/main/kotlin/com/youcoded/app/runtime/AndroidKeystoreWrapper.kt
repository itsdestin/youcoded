package com.youcoded.app.runtime

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import java.security.KeyStore
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The real [KeyWrapper]: an AES-256-GCM key that lives in the Android Keystore and can never be exported. Hardware-backed (the
 * phone's secure chip) when the phone has one: StrongBox is tried first, then the normal trusted environment.
 * Blob layout: version(1) | ivLength(1) | iv | ciphertext+tag.
 */
class AndroidKeystoreWrapper(private val alias: String = "youcoded_secret_wrap_v1") : KeyWrapper {
    private fun store(): KeyStore = try {
        KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    } catch (e: Exception) { throw KeystoreUnavailable("Keystore could not be opened", e) }

    private fun existing(): SecretKey? = try {
        store().getKey(alias, null) as? SecretKey
    } catch (e: KeystoreUnavailable) { throw e
    } catch (e: UnrecoverableKeyException) { null // the entry exists but can no longer be used: treated as gone
    } catch (e: Exception) { throw KeystoreUnavailable("Keystore key could not be read", e) } // WHY every Exception: flaky hardware throws runtime exceptions (ProviderException), which must never stop the app from starting

    private fun create(): SecretKey {
        fun spec(strongBox: Boolean) = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .apply { if (strongBox) setIsStrongBoxBacked(true) }
            .build()
        val gen = { sb: Boolean -> KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(spec(sb)) }.generateKey() }
        return try {
            // WHY any failure of the secure-chip attempt (not only "no chip"): flaky chips throw other runtime errors; the normal Keystore still never exports the key
            try { gen(true) } catch (_: StrongBoxUnavailableException) { gen(false) } catch (_: Exception) { gen(false) }
        } catch (e: Exception) { throw KeystoreUnavailable("Keystore key could not be created", e) }
    }

    override fun wrap(plain: ByteArray): ByteArray {
        val key = existing() ?: create()
        try {
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key) } // the Keystore picks a fresh random IV
            val ct = c.doFinal(plain)
            return byteArrayOf(1, c.iv.size.toByte()) + c.iv + ct
        } catch (e: Exception) { throw KeystoreUnavailable("Keystore could not wrap the secret", e) }
    }

    override fun unwrap(blob: ByteArray): ByteArray {
        if (blob.size < 3 || blob[0].toInt() != 1) throw KeyGone("blob is not a wrapped secret")
        val ivLen = blob[1].toInt()
        if (ivLen != 12 || blob.size < 2 + ivLen + 16) throw KeyGone("blob is damaged")
        val key = existing() ?: throw KeyGone("the Keystore key is gone")
        return try {
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, blob, 2, ivLen)) }
            c.doFinal(blob, 2 + ivLen, blob.size - 2 - ivLen)
        } catch (e: KeyPermanentlyInvalidatedException) { throw KeyGone("the Keystore key was invalidated")
        } catch (e: AEADBadTagException) { throw KeyGone("the blob does not open with this key") // a different key, or damage
        } catch (e: Exception) { throw KeystoreUnavailable("Keystore could not unwrap the secret", e) }
    }

    override fun reset() { try { store().deleteEntry(alias) } catch (e: Exception) { throw KeystoreUnavailable("Keystore key could not be deleted", e) } }
}
