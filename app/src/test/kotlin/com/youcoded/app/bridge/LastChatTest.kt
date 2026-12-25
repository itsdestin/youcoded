package com.youcoded.app.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

class LastChatTest {
    @get:Rule val dir = TemporaryFolder()

    @Test fun `keeps only the newest copy`() {
        LastChat.save(dir.root, "one"); LastChat.save(dir.root, "two é")
        assertEquals("two é", LastChat.read(dir.root))
        assertEquals(1, dir.root.list()!!.size)
    }

    @Test fun `forgetting removes it from the phone`() {
        LastChat.save(dir.root, "one"); LastChat.forget(dir.root)
        assertNull(LastChat.read(dir.root))
        assertEquals(0, dir.root.list()!!.size)
    }

    @Test fun `a save that fails leaves no older chat behind`() {
        LastChat.save(dir.root, "one")
        File(dir.root, "last-chat.new").mkdir() // the new copy cannot be written
        assertThrows(IOException::class.java) { LastChat.save(dir.root, "two") }
        assertNull(LastChat.read(dir.root))
    }
}
