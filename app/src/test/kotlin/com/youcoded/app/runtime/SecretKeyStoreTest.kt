package com.youcoded.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class SecretKeyStoreTest {
    private val a = "a".repeat(64)
    private val b = "b".repeat(64)

    @Test
    fun `a readable secure store wins, then a key saved while it was down`() {
        assertEquals(a, SecretKeyStore.existingKey(true, a, b, true))
        assertEquals(b, SecretKeyStore.existingKey(true, null, b, true))
        assertNull(SecretKeyStore.existingKey(true, "short", null, false))
    }

    @Test
    fun `a secure store that exists but will not open never gets a replacement key`() {
        assertThrows(IllegalStateException::class.java) { SecretKeyStore.existingKey(false, null, b, true) }
        assertThrows(IllegalStateException::class.java) { SecretKeyStore.existingKey(false, null, null, true) }
    }

    @Test
    fun `a phone whose secure storage never worked carries on`() {
        assertEquals(b, SecretKeyStore.existingKey(false, null, b, false))
        assertNull(SecretKeyStore.existingKey(false, null, null, false))
    }
}
