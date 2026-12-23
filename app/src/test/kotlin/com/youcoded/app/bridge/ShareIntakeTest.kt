package com.youcoded.app.bridge

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ShareIntakeTest {
    @get:Rule val tmp = TemporaryFolder()

    private fun file(name: String, bytes: Long = 1): File {
        val f = File(tmp.newFolder(), name)
        java.io.RandomAccessFile(f, "rw").use { it.setLength(bytes) }
        return f
    }

    private fun collect(links: List<String>, words: String = "", copy: (String) -> File = { file(it) }) =
        ShareIntake.collect(links, words, accept = { it.startsWith("content:") }, copy = { copy(it.substringAfter(':')) })

    @Test fun `one file, several files, and the clip data fallback`() {
        assertEquals(listOf("a"), ShareIntake.streams(false, "a", null, listOf("z"), false))
        assertEquals(listOf("a", "b"), ShareIntake.streams(true, null, listOf("a", null, "b", "a"), emptyList(), false))
        assertEquals(listOf("c"), ShareIntake.streams(false, null, null, listOf(null, "c"), false))
        assertEquals(emptyList<String>(), ShareIntake.streams(true, null, null, emptyList(), false))
    }

    @Test fun `a shared link does not bring the share sheet's preview picture along`() {
        assertEquals(emptyList<String>(), ShareIntake.streams(false, null, null, listOf("content:thumb"), true))
        assertEquals(listOf("a"), ShareIntake.streams(false, "a", null, listOf("content:thumb"), true))
    }

    @Test fun `the subject only stands in when nothing else was shared`() {
        assertEquals("https://a.example", ShareIntake.words(" https://a.example ", "Title", false))
        assertEquals("Title", ShareIntake.words(null, "Title", false))
        assertEquals("", ShareIntake.words(null, "photo", true))
        assertEquals("", ShareIntake.words(null, null, false))
    }

    @Test fun `only another app's content links are read`() {
        val own = "com.youcoded.app"
        assertTrue(ShareIntake.acceptable("content", "media", own))
        assertTrue(ShareIntake.acceptable("content", "10@media", own))
        assertFalse(ShareIntake.acceptable("file", null, own))
        assertFalse(ShareIntake.acceptable("file", "media", own))
        assertFalse(ShareIntake.acceptable("content", null, own))
        assertFalse(ShareIntake.acceptable("content", "$own.mediafiles", own))
        assertFalse(ShareIntake.acceptable("content", "0@$own.mediafiles", own))
        assertFalse(ShareIntake.acceptable("content", own, own))
        assertFalse(ShareIntake.acceptable("http", "a.example", own))
    }

    @Test fun `a refused link is never opened and says why`() {
        val opened = mutableListOf<String>()
        val got = collect(listOf("file:/data/data/secret", "content:ok.txt")) { opened += it; file(it) }
        assertEquals(listOf("ok.txt"), opened)
        assertEquals(listOf("ok.txt"), got.files.map { it.name })
        assertEquals(listOf(ShareIntake.BAD_LINK), got.refused)
    }

    @Test fun `an unreadable file leaves the others and the words`() {
        val got = collect(listOf("content:bad", "content:good"), "look") {
            if (it == "bad") throw AttachmentStore.Refused("The phone could not open bad, so it was not attached.")
            file(it)
        }
        assertEquals("look", got.text)
        assertEquals(listOf("good"), got.files.map { it.name })
        assertEquals(listOf("The phone could not open bad, so it was not attached."), got.refused)
    }

    @Test fun `too much text, too many files and too many bytes are refused plainly`() {
        val long = collect(emptyList(), "x".repeat(ShareIntake.MAX_TEXT_CHARS + 1))
        assertEquals("", long.text)
        assertEquals(1, long.refused.size)
        assertTrue(long.refused[0].contains("100,000 characters"))

        val many = collect((1..ShareIntake.MAX_FILES + 3).map { "content:f$it" })
        assertEquals(ShareIntake.MAX_FILES, many.files.size)
        assertEquals(listOf("Only the first 20 files were attached."), many.refused)

        val made = mutableListOf<File>()
        val heavy = collect(listOf("content:a", "content:b", "content:c")) {
            file(it, if (it == "c") 1 else 150L * 1024 * 1024).also { f -> made += f }
        }
        assertEquals(listOf("a", "c"), heavy.files.map { it.name })
        assertFalse("the refused copy is deleted", made[1].exists())
        assertTrue(heavy.refused.single().endsWith("so b was not attached."))
    }

    @Test fun `a share with nothing in it says it could not be read`() {
        assertEquals(listOf(ShareIntake.UNREADABLE), collect(emptyList()).refused)
    }

    @Test fun `the inbox holds shares until the page takes them, once`() {
        ShareInbox.take()
        assertNull(ShareInbox.take())
        val a = file("a.txt")
        ShareInbox.add(Shared("one", listOf(a), emptyList()))
        ShareInbox.add(Shared("two", emptyList(), listOf("no")))
        assertTrue(ShareInbox.hasPending())
        val (item, ids) = ShareInbox.take()!!
        assertEquals("one\n\ntwo", item.text)
        assertEquals(listOf(a), item.files)
        assertEquals(listOf("no"), item.refused)
        assertEquals(a, ShareInbox.fileFor(ids.single()))
        assertNull(ShareInbox.fileFor("guess"))
        assertFalse(ShareInbox.hasPending())
        assertNull(ShareInbox.take())
    }
}
