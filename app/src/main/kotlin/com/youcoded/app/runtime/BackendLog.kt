package com.youcoded.app.runtime

import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.Writer

/**
 * The backend's log, one file per run with the run before it kept: an automatic restart used to overwrite the only
 * record of why the last one died.
 */
object BackendLog {
    const val CURRENT = "backend.log"
    const val PREVIOUS = "backend.log.1"

    /** Move the last run's log aside and return the file the new run writes. */
    fun rotate(dir: File): File {
        dir.mkdirs()
        val current = File(dir, CURRENT)
        if (current.length() > 0) current.renameTo(File(dir, PREVIOUS))
        return current
    }

    /**
     * Drain the backend's output into its log until it exits. A log that cannot be written (a full phone) is given
     * up on; the reading goes on, because a stopped reader blocks the running assistant.
     */
    fun pump(output: BufferedReader, openLog: () -> Writer, onLine: (String) -> Unit) {
        var log: Writer? = null
        try {
            log = openLog()
        } catch (e: IOException) {
            // Run without a log.
        }
        while (true) {
            val line = output.readLine() ?: break
            try {
                log?.apply { write(line); write("\n"); flush() }
            } catch (e: IOException) {
                runCatching { log?.close() }
                log = null
            }
            onLine(line)
        }
        runCatching { log?.close() }
    }

    /** What a startup report carries: the end of the run before, then the end of this one. */
    fun report(previous: List<String>, current: List<String>): List<String> {
        val earlier = previous.takeLast(15).let { if (it.isEmpty()) it else listOf("--- the run before ---") + it + "--- this run ---" }
        return earlier + current.takeLast(40)
    }
}
