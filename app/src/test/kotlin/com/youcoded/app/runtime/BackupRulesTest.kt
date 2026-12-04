package com.youcoded.app.runtime

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pins that nothing the app keeps (including the Mesh keys) is backed up or transferred to another phone. */
class BackupRulesTest {
    private fun res(name: String) = File("src/main/res/xml/$name").readText()
    private val domains = listOf("root", "file", "database", "sharedpref", "external")

    @Test fun `the manifest turns backup off and points at both rule files`() {
        val m = File("src/main/AndroidManifest.xml").readText()
        assertTrue(m.contains("android:allowBackup=\"false\""))
        assertTrue(m.contains("@xml/backup_rules")); assertTrue(m.contains("@xml/data_extraction_rules"))
    }

    @Test fun `both rule files exclude every storage area and include nothing`() {
        for (f in listOf("backup_rules.xml", "data_extraction_rules.xml")) {
            val x = res(f)
            assertTrue("$f must not include anything", !x.contains("<include"))
            val want = if (f == "backup_rules.xml") 1 else 2
            for (d in domains) assertEquals("$f excludes $d", want, Regex("<exclude domain=\"$d\" path=\"\\.\"").findAll(x).count())
        }
    }
}
