package com.youcoded.app.runtime

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The phone's secret store rules (SecretVault.kt), run against a fake Keystore and a fake old store. */
class SecretVaultTest {
    /** A stand-in Keystore: "wraps" by XOR with a key that can be lost, replaced, made unavailable or crash with a runtime error. */
    private class FakeWrapper : KeyWrapper {
        var keyByte: Int? = null
        var unavailable = false
        var runtimeCrash = false // flaky hardware: a runtime exception, not a security one
        var resets = 0
        var wraps = 0
        override fun wrap(plain: ByteArray): ByteArray {
            if (unavailable) throw KeystoreUnavailable("down")
            if (runtimeCrash) throw IllegalStateException("flaky chip")
            wraps++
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

    /** A stand-in for the old preferences. [state] is what read() says; [value] is the secret while it is readable. */
    private class FakeLegacy(var value: String? = null) : LegacySecrets {
        var unreadable = false
        var removeOk = true
        var removed = 0
        var fallback: String? = "ee".repeat(32) // what the old app would hand over
        var fallbackCalls = 0
        override fun read(): LegacyRead = when {
            unreadable -> LegacyRead.Unreadable
            value != null -> LegacyRead.Present(value!!)
            else -> LegacyRead.Absent
        }
        override fun remove(): Boolean { removed++; if (removeOk) value = null; return removeOk }
        override fun fallbackKey(): String? { fallbackCalls++; return fallback }
    }

    private val OLD = "ab".repeat(32)
    private fun dir() = Files.createTempDirectory("vault").toFile()
    private fun allBytes(d: File) = d.walkTopDown().filter { it.isFile }.joinToString("") { String(it.readBytes(), Charsets.ISO_8859_1) }
    private fun files(d: File) = d.listFiles()!!.map { it.name }.sorted()

    // ---- fresh install / steady state
    @Test fun `fresh install mints, says android_keystore, and the same secret comes back`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy()
        val a = SecretVault(d, w, l).open()
        assertEquals("android_keystore", a.storeWord); assertEquals(64, a.keyHex!!.length)
        assertEquals(a, SecretVault(d, w, l).open())
    }

    @Test fun `nothing on disk holds the secret in plain form`() {
        val d = dir()
        val a = SecretVault(d, FakeWrapper(), FakeLegacy()).open()
        val onDisk = allBytes(d)
        assertFalse(onDisk.contains(a.keyHex!!))
        assertFalse(onDisk.contains(String(SecretVault.unhex(a.keyHex!!), Charsets.ISO_8859_1)))
    }

    // ---- B1: the old store must be positively empty before anything is minted
    @Test fun `old store unreadable on the first start mints nothing and writes nothing, then migrates when readable`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy(OLD).apply { unreadable = true }
        val a = SecretVault(d, w, l).open()
        assertEquals("basic_text", a.storeWord)
        assertEquals(l.fallback, a.keyHex) // exactly what the old app would have handed over
        assertEquals(emptyList<String>(), files(d)) // no blob, no marker
        assertEquals(0, w.wraps)
        // next start: readable now -> the OLD secret moves in, intact
        l.unreadable = false
        val b = SecretVault(d, w, l).open()
        assertEquals(OLD, b.keyHex); assertEquals("android_keystore", b.storeWord)
        assertNull(l.value) // old copy removed only after the blob was durable
    }

    @Test fun `unreadable old store with no fallback gives no key and still mints nothing`() {
        val d = dir(); val l = FakeLegacy(OLD).apply { unreadable = true; fallback = null }
        val a = SecretVault(d, FakeWrapper(), l).open()
        assertNull(a.keyHex); assertEquals("unavailable", a.storeWord)
        assertEquals(emptyList<String>(), files(d))
    }

    @Test fun `an old secret is moved in once and keeps its value`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy(OLD)
        val a = SecretVault(d, w, l).open()
        assertEquals(OLD, a.keyHex); assertEquals("android_keystore", a.storeWord)
        assertNull(l.value)
        assertFalse(File(d, "legacy.pending").exists())
        l.value = "cd".repeat(32) // something new appearing in the old store later must not replace the vault's secret
        assertEquals(OLD, SecretVault(d, w, l).open().keyHex)
    }

    // ---- A1: Keystore failures keep today's behaviour for existing users
    @Test fun `Keystore down with an old secret hands over the old secret as basic_text and leaves the old copy alone`() {
        val d = dir(); val w = FakeWrapper().apply { unavailable = true }; val l = FakeLegacy(OLD)
        val a = SecretVault(d, w, l).open()
        assertEquals(OLD, a.keyHex); assertEquals("basic_text", a.storeWord)
        assertEquals(OLD, l.value); assertEquals(0, l.removed)
        assertEquals(emptyList<String>(), files(d))
        w.unavailable = false // later the Keystore works: migrate then
        assertEquals("android_keystore", SecretVault(d, w, l).open().storeWord)
        assertNull(l.value)
    }

    @Test fun `a runtime crash in the Keystore (flaky chip) never escapes and acts like Keystore down`() {
        val d = dir(); val w = FakeWrapper().apply { runtimeCrash = true }; val l = FakeLegacy(OLD)
        val a = SecretVault(d, w, l).open()
        assertEquals("basic_text", a.storeWord); assertEquals(OLD, a.keyHex); assertEquals(OLD, l.value)
    }

    @Test fun `Keystore down on a fresh install falls back to the old way of making the secret`() {
        val d = dir(); val w = FakeWrapper().apply { unavailable = true }; val l = FakeLegacy()
        val a = SecretVault(d, w, l).open()
        assertEquals("basic_text", a.storeWord); assertEquals(l.fallback, a.keyHex); assertEquals(1, l.fallbackCalls)
        assertEquals(emptyList<String>(), files(d))
    }

    @Test fun `vault holds the secret but the Keystore is down now gives no key and mints nothing`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy()
        val first = SecretVault(d, w, l).open()
        w.unavailable = true
        val a = SecretVault(d, w, l).open()
        assertNull(a.keyHex); assertEquals("unavailable", a.storeWord)
        assertFalse(File(d, "secret.lost").exists())
        w.unavailable = false
        assertEquals(first, SecretVault(d, w, l).open()) // nothing was lost
    }

    @Test fun `a disk error never escapes open`() {
        val d = dir(); d.deleteRecursively(); File(d.path).writeText("not a folder") // the vault folder cannot be created
        val a = SecretVault(d, FakeWrapper(), FakeLegacy().apply { fallback = null }).open()
        assertEquals("unavailable", a.storeWord); assertNull(a.keyHex)
        // with the old way of making the secret still working, the phone just behaves as before
        assertEquals("basic_text", SecretVault(d, FakeWrapper(), FakeLegacy()).open().storeWord)
    }

    // ---- every crash point of the migration
    @Test fun `crash before the blob is written leaves the old copy and a retry migrates`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy(OLD)
        // simulate: marker written, blob never made (the run died there)
        d.mkdirs(); File(d, "legacy.pending").writeText("1"); File(d, "secret.wrapped.tmp").writeBytes(byteArrayOf(1, 2))
        val a = SecretVault(d, w, l).open()
        assertEquals(OLD, a.keyHex); assertEquals("android_keystore", a.storeWord)
        assertNull(l.value); assertFalse(File(d, "legacy.pending").exists())
    }

    @Test fun `crash after the blob but before the old copy is removed removes it on the next start, never minting`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy(OLD).apply { removeOk = false }
        val a = SecretVault(d, w, l).open() // removal fails: stands in for a crash right after the blob move
        assertEquals(OLD, a.keyHex)
        assertEquals(OLD, l.value); assertTrue(File(d, "legacy.pending").exists()) // both copies exist, marker kept
        l.removeOk = true
        val b = SecretVault(d, w, l).open()
        assertEquals(OLD, b.keyHex); assertNull(l.value); assertFalse(File(d, "legacy.pending").exists())
    }

    @Test fun `old copy half removed (one place gone) is finished later and the secret is never lost`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy(OLD).apply { removeOk = false }
        SecretVault(d, w, l).open()
        l.value = null // a later partial removal got it the rest of the way
        val b = SecretVault(d, w, l).open()
        assertEquals(OLD, b.keyHex) // the blob is the surviving copy
        assertFalse(File(d, "legacy.pending").exists())
    }

    @Test fun `old store unreadable while cleaning up keeps the marker and retries`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy(OLD).apply { removeOk = false }
        SecretVault(d, w, l).open()
        l.unreadable = true
        assertEquals(OLD, SecretVault(d, w, l).open().keyHex)
        assertTrue(File(d, "legacy.pending").exists())
        l.unreadable = false; l.removeOk = true
        SecretVault(d, w, l).open()
        assertNull(l.value)
    }

    @Test fun `a different old value is never deleted by the cleanup`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy(OLD).apply { removeOk = false }
        SecretVault(d, w, l).open()
        l.value = "cd".repeat(32)
        SecretVault(d, w, l).open()
        assertEquals("cd".repeat(32), l.value)
    }

    // ---- Keystore key loss
    @Test fun `a lost Keystore key is reported as key_lost and keeps being reported`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy()
        val first = SecretVault(d, w, l).open()
        w.keyByte = null
        val lost = SecretVault(d, w, l).open()
        assertEquals("key_lost", lost.storeWord); assertNotEquals(first.keyHex, lost.keyHex)
        assertEquals("key_lost", SecretVault(d, w, l).open().storeWord)
        assertEquals(lost.keyHex, SecretVault(d, w, l).open().keyHex)
    }

    @Test fun `a replaced Keystore key is also a loss and the unusable key is deleted`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy()
        SecretVault(d, w, l).open(); w.keyByte = 0x11
        assertEquals("key_lost", SecretVault(d, w, l).open().storeWord)
        assertTrue(w.resets >= 1)
    }

    @Test fun `if the blob cannot open but the old secret is still readable nothing is lost`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy(OLD).apply { removeOk = false }
        SecretVault(d, w, l).open() // both copies exist
        w.keyByte = null
        val a = SecretVault(d, w, l).open()
        assertEquals(OLD, a.keyHex); assertEquals("android_keystore", a.storeWord)
    }

    @Test fun `acknowledging the loss lets the word return to android_keystore`() {
        val d = dir(); val w = FakeWrapper(); val l = FakeLegacy()
        SecretVault(d, w, l).open(); w.keyByte = null
        val v = SecretVault(d, w, l)
        assertEquals("key_lost", v.open().storeWord)
        v.acknowledgeLoss()
        assertEquals("android_keystore", v.open().storeWord)
    }
}
