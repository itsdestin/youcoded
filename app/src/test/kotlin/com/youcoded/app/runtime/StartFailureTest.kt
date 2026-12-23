package com.youcoded.app.runtime

import java.io.File
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the phone does when its assistant cannot start: a full phone, a lost secure store, the crash log. */
class StartFailureTest {
    private val roomy = 2L * 1024 * 1024 * 1024

    @Test fun `a full phone is named as that, however the error is wrapped`() {
        assertTrue(RuntimeInstaller.isOutOfSpace(IOException("write failed: ENOSPC (No space left on device)"), roomy))
        assertTrue(RuntimeInstaller.isOutOfSpace(IllegalStateException("unpack", IOException("No space left on device")), roomy))
        assertTrue(RuntimeInstaller.isOutOfSpace(IOException("Broken pipe"), 1024L))
        assertFalse(RuntimeInstaller.isOutOfSpace(IOException("Broken pipe"), roomy))
    }

    @Test fun `a new key is not made while the encrypted one is out of reach`() {
        assertTrue(SecretKeyStore.refusesStandIn(encrypted = false, hadEncryptedKey = true, refusedBefore = false))
        assertFalse(SecretKeyStore.refusesStandIn(encrypted = false, hadEncryptedKey = false, refusedBefore = false))
        assertFalse(SecretKeyStore.refusesStandIn(encrypted = true, hadEncryptedKey = true, refusedBefore = false))
    }

    @Test fun `a secure store that stays broken never locks the app out`() {
        assertFalse(SecretKeyStore.refusesStandIn(encrypted = false, hadEncryptedKey = true, refusedBefore = true))
    }

    @Test fun `a page that keeps dying stops being rebuilt`() {
        val limit = RebuildLimit()
        assertTrue(limit.allow(0))
        assertTrue(limit.allow(1_000))
        assertTrue(limit.allow(2_000))
        assertFalse(limit.allow(3_000))
        assertTrue(limit.allow(120_000)) // an occasional low-memory kill never adds up
    }

    @Test fun `the run before is kept, and a report carries its end`() {
        val dir = File.createTempFile("log", "").apply { delete(); mkdirs() }
        try {
            BackendLog.rotate(dir).writeText("first run died here\n")
            val second = BackendLog.rotate(dir)
            second.writeText("second run\n")
            assertEquals("first run died here\n", File(dir, BackendLog.PREVIOUS).readText())
            assertEquals(
                listOf("--- the run before ---", "first run died here", "--- this run ---", "second run"),
                BackendLog.report(listOf("first run died here"), listOf("second run")),
            )
            assertEquals(listOf("only"), BackendLog.report(emptyList(), listOf("only")))
        } finally { dir.deleteRecursively() }
    }
}
