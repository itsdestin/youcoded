package com.youcoded.app.runtime

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SetupStateTest {
    private fun home(vararg files: Pair<String, String>): File {
        val home = Files.createTempDirectory("setup").toFile()
        val dir = File(home, ".claude/toolkit-state").apply { mkdirs() }
        files.forEach { (name, text) -> File(dir, name).writeText(text) }
        return home
    }

    @Test fun `a new install has not finished setup`() = assertFalse(SetupState.finished(Files.createTempDirectory("none").toFile()))
    @Test fun `setup part way through is not finished`() = assertFalse(SetupState.finished(home("first-run-state.json" to """{"currentStep":"AUTHENTICATE"}""")))
    @Test fun `a completed setup is finished`() = assertTrue(SetupState.finished(home("first-run-state.json" to """{"currentStep":"COMPLETE"}""")))
    @Test fun `asked to sign in again on a working install is still finished`() =
        assertTrue(SetupState.finished(home("first-run-state.json" to """{"currentStep":"AUTHENTICATE"}""", "config.json" to """{"setup_completed":true}""")))
    @Test fun `damaged records read as not finished, never a crash`() =
        assertFalse(SetupState.finished(home("first-run-state.json" to "{", "config.json" to "nope")))
}
