package com.youcoded.app.runtime

import java.io.File
import org.json.JSONObject

/**
 * Whether setup was finished, read from the backend's own two records (desktop first-run.ts isFirstRun) before the backend
 * is up: it decides only which screen to draw first, and the backend's answer replaces it.
 */
object SetupState {
    fun finished(home: File): Boolean {
        val dir = File(home, ".claude/toolkit-state")
        fun read(name: String) = runCatching { JSONObject(File(dir, name).readText()) }.getOrNull()
        return read("first-run-state.json")?.optString("currentStep") == "COMPLETE" || read("config.json")?.optBoolean("setup_completed") == true
    }
}
