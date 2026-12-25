package com.youcoded.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** One key in use, ever: a second one would make everything saved under the first unreadable. */
class SecretKeyStoreTest {
    private class Fake(var value: String? = null) : SecretKeyStore.Store {
        override fun read() = value
        override fun write(hex: String): Boolean { value = hex; return true }
        override fun clear() { value = null }
    }

    @Test fun `no key is handed out or made while the encrypted one is out of reach`() {
        val secure = Fake()
        val plain = Fake()
        assertEquals("first", SecretKeyStore.pick(secure, plain, false, false) { "first" })
        repeat(2) { assertNull(SecretKeyStore.pick(null, plain, true, true) { "second" }) }
        assertNull(plain.value)
        assertEquals("first", SecretKeyStore.pick(secure, plain, true, true) { "second" })
    }

    @Test fun `a stand-in made before the store ever opened moves into it`() {
        val plain = Fake()
        assertEquals("early", SecretKeyStore.pick(null, plain, false, false) { "early" })
        assertEquals("early", SecretKeyStore.pick(null, plain, false, false) { "other" })
        val secure = Fake()
        assertEquals("early", SecretKeyStore.pick(secure, plain, false, false) { "other" })
        assertEquals("early", secure.value)
        assertNull(plain.value)
    }

    @Test fun `an update on a phone whose store is shut today makes no new key`() {
        val plain = Fake()
        assertNull(SecretKeyStore.pick(null, plain, true, false) { "new" })
        assertNull(plain.value)
        // A store that broke for good under the released app has run on its stand-in since.
        assertEquals("stand-in", SecretKeyStore.pick(null, Fake("stand-in"), true, false) { "new" })
    }
}
