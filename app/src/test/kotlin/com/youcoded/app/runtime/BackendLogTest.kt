package com.youcoded.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.IOException
import java.io.StringReader
import java.io.StringWriter
import java.io.Writer

class BackendLogTest {
    private fun run(open: () -> Writer): List<String> {
        val seen = mutableListOf<String>()
        BackendLog.pump(StringReader("one\nYOUCODED_HEADLESS_READY\nthree\n").buffered(), open) { seen.add(it) }
        return seen
    }

    @Test fun writesEveryLine() {
        val out = StringWriter()
        run { out }
        assertEquals("one\nYOUCODED_HEADLESS_READY\nthree\n", out.toString())
    }

    // A full phone: the write and the close both fail. The output is still read to the end.
    @Test fun aLogThatCannotBeWrittenDoesNotStopTheReading() {
        val full = object : Writer() {
            override fun write(c: CharArray, off: Int, len: Int) = throw IOException("No space left on device")
            override fun flush() = throw IOException("No space left on device")
            override fun close() = throw IOException("No space left on device")
        }
        assertEquals(listOf("one", "YOUCODED_HEADLESS_READY", "three"), run { full })
        assertEquals(listOf("one", "YOUCODED_HEADLESS_READY", "three"), run { throw IOException("No space left on device") })
    }
}
