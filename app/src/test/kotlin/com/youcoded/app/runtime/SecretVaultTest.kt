package com.youcoded.app.runtime

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The phone's secret store rules (SecretVault.kt), run against a fake Keystore that can lose or refuse its key. */
class SecretVaultTest {
    /** A stand-in Keystore: "wraps" by XOR with a key that can be lost, replaced, or made unavailable. */
    private class FakeWrapper : KeyWrapper {
        var keyByte: Int? = null
        var unavailable = false
        var resets = 0
        override fun wrap(plain: ByteArray): ByteArray {
            if (unavailable) throw KeystoreUnavailable("down")
            val k = keyByte ?: (0x5a.also { keyByte = it })
            return byteArrayOf(1, k.toByte()) + ByteArray(plain.size) { (plain[it].toInt() xor k).toByte() }
        }
        override fun unwrap(blob: ByteArray): ByteArray {
            if (unavailable) throw KeystoreUnavailable("down")
            val k = keyByte ?: throw KeyGone("gone")
            if (blob[1].toInt() != k) throw KeyGone("different key")
            return ByteArray(blob.size - 2) { (blob[it + 2].toInt() xor k).toByte() }
        }
        override fun reset() { resets++; keyByte = null }
    }

    private fun dir() = Files.createTempDirectory("vault").toFile()
    private fun allBytes(d: File) = d.walkTopDown().filter { it.isFile }.joinToString("") { String(it.readBytes(), Charsets.ISO_8859_1) }

    @Test fun `first start makes a secret, says android_keystore, and the same secret comes back next time`() {
        val d = dir(); val w = FakeWrapper()
        val a = SecretVault(d, w).open()
        assertEquals("android_keystore", a.storeWord)
        assertEquals(64, a.keyHex!!.length)
        assertEquals(a, SecretVault(d, w).open())
    }

    @Test fun `nothing on disk holds the secret in plain form`() {
        val d = dir(); val w = FakeWrapper()
        val a = SecretVault(d, w).open()
        val onDisk = allBytes(d)
        assertFalse(onDisk.contains(a.keyHex!!))
        assertFalse(onDisk.contains(String(SecretVault.unhex(a.keyHex!!), Charsets.ISO_8859_1)))
        assertFalse(File(d, "secret.wrapped.tmp").exists())
    }

    @Test fun `an old preferences secret is moved in once and keeps its value`() {
        val old = "ab".repeat(32); var migrated = 0
        val d = dir(); val w = FakeWrapper()
        val a = SecretVault(d, w, legacy = { old }, onLegacyMigrated = { migrated++ }).open()
        assertEquals(old, a.keyHex); assertEquals("android_keystore", a.storeWord); assertEquals(1, migrated)
        assertEquals(old, SecretVault(d, w, legacy = { "cd".repeat(32) }).open().keyHex) // the stored one wins afterwards
    }

    @Test fun `a malformed old value is ignored rather than trusted`() {
        val a = SecretVault(dir(), FakeWrapper(), legacy = { "zz".repeat(32) }).open()
        assertNotEquals("zz".repeat(32), a.keyHex)
    }

    @Test fun `a lost Keystore key is reported as key_lost, loudly, and keeps being reported`() {
        val d = dir(); val w = FakeWrapper()
        val first = SecretVault(d, w).open()
        w.keyByte = null // the phone lost the key (invalidated / restored elsewhere)
        val lost = SecretVault(d, w).open()
        assertEquals("key_lost", lost.storeWord)
        assertNotEquals(first.keyHex, lost.keyHex) // older features get a fresh secret...
        assertEquals("key_lost", SecretVault(d, w).open().storeWord) // ...but the Mesh keeps hearing "lost" on every later start
        assertEquals(lost.keyHex, SecretVault(d, w).open().keyHex)
    }

    @Test fun `a replaced Keystore key (the blob no longer opens) is also a loss`() {
        val d = dir(); val w = FakeWrapper()
        SecretVault(d, w).open()
        w.keyByte = 0x11 // a different key now
        assertEquals("key_lost", SecretVault(d, w).open().storeWord)
        assertTrue(w.resets >= 1) // the unusable key was deleted before a new one was made
    }

    @Test fun `a damaged blob is a loss, not a crash and not a silent restart`() {
        val d = dir(); val w = FakeWrapper()
        SecretVault(d, w).open()
        File(d, "secret.wrapped").writeBytes(byteArrayOf(9, 9))
        // FakeWrapper reads blob[1]; a real wrapper rejects it as KeyGone. Use the same path via a wrapper that always says gone:
        val gone = object : KeyWrapper {
            override fun wrap(plain: ByteArray) = byteArrayOf(1, 1) + plain
            override fun unwrap(blob: ByteArray): ByteArray = throw KeyGone("damaged")
            override fun reset() {}
        }
        assertEquals("key_lost", SecretVault(d, gone).open().storeWord)
    }

    @Test fun `acknowledging the loss lets the Mesh word return to android_keystore`() {
        val d = dir(); val w = FakeWrapper()
        SecretVault(d, w).open(); w.keyByte = null
        val v = SecretVault(d, w)
        assertEquals("key_lost", v.open().storeWord)
        v.acknowledgeLoss()
        assertEquals("android_keystore", v.open().storeWord)
    }

    @Test fun `an unusable Keystore sends no key at all and writes nothing`() {
        val d = dir(); val w = FakeWrapper().apply { unavailable = true }
        val a = SecretVault(d, w).open()
        assertNull(a.keyHex); assertEquals("unavailable", a.storeWord)
        assertEquals("", allBytes(d)) // no plain fallback file
    }

    @Test fun `a transient Keystore failure on an existing secret does not look like a loss`() {
        val d = dir(); val w = FakeWrapper()
        val first = SecretVault(d, w).open()
        w.unavailable = true
        assertEquals("unavailable", SecretVault(d, w).open().storeWord)
        assertFalse(File(d, "secret.lost").exists())
        w.unavailable = false
        assertEquals(first, SecretVault(d, w).open())
    }
}
