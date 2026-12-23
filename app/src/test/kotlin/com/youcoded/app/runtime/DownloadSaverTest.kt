package com.youcoded.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DownloadSaverTest {
    @get:Rule val temp = TemporaryFolder()

    @Test fun `only the app's own download link is read`() {
        val token = "a".repeat(43)
        assertTrue(DownloadSaver.isOwnLink("http://localhost:9901/download/$token/My%20file.pdf"))
        for (bad in listOf(
            "http://evil.example:9901/download/$token/a", "http://localhost.evil.example:1/download/$token/a",
            "http://localhost:9901/other", "file:///data/a", "http://localhost:9901/download/short/a",
            "http://localhost:9901/download/$token/a/../b",
        )) assertFalse(bad, DownloadSaver.isOwnLink(bad))
    }

    @Test fun `a taken name gets a number and the old file is untouched`() {
        val folder = temp.root
        DownloadSaver.newFile(folder, "report.pdf").writeText("first")
        assertEquals("report (1).pdf", DownloadSaver.newFile(folder, "report.pdf").name)
        assertEquals("report (2).pdf", DownloadSaver.newFile(folder, "report.pdf").name)
        assertEquals("first", folder.resolve("report.pdf").readText())
        DownloadSaver.newFile(folder, "Makefile")
        assertEquals("Makefile (1)", DownloadSaver.newFile(folder, "Makefile").name)
    }
}
