package com.youcoded.app.runtime

import java.io.File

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

    /** What a startup report carries: the end of the run before, then the end of this one. */
    fun report(previous: List<String>, current: List<String>): List<String> {
        val earlier = previous.takeLast(15).let { if (it.isEmpty()) it else listOf("--- the run before ---") + it + "--- this run ---" }
        return earlier + current.takeLast(40)
    }
}
