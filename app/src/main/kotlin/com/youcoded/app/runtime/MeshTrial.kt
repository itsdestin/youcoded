package com.youcoded.app.runtime

import android.content.ContentValues
import android.content.Context
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import com.youcoded.app.BuildConfig
import java.io.File

/**
 * A Mesh trial build of the dev app (app/build.gradle.kts, -PmeshTrialFile): the Mesh is on from the first start,
 * its relay is the one built in, and the app's logs are left in Downloads so it can be sent without a cable.
 * In every other build [BuildConfig.MESH_TRIAL_RELAY] is empty and nothing here does anything.
 */
object MeshTrial {
    const val LOG_NAME = "youcoded-mesh-test-log.txt"

    fun environment(userData: File, relay: String = BuildConfig.MESH_TRIAL_RELAY): Map<String, String> {
        if (relay.isEmpty()) return emptyMap()
        userData.mkdirs()
        File(userData, "mesh-switch.json").writeText("{\"enabled\": true}")
        return mapOf("YOUCODED_MESH_TRIAL_RELAY" to relay)
    }

    /** Writes the same Downloads file again each time, so there is only ever one to send. */
    fun saveLog(context: Context, filesDir: File, relay: String = BuildConfig.MESH_TRIAL_RELAY) {
        if (relay.isEmpty() || Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        kotlin.concurrent.thread {
            runCatching {
                val userData = File(filesDir, "userdata")
                val files = listOf(File(userData, BackendLog.PREVIOUS), File(userData, BackendLog.CURRENT),
                    File(filesDir, "home/.claude/desktop.log")).filter { it.isFile }
                val resolver = context.contentResolver
                val downloads = MediaStore.Downloads.EXTERNAL_CONTENT_URI
                val have = resolver.query(downloads, arrayOf(MediaStore.MediaColumns._ID),
                    "${MediaStore.MediaColumns.DISPLAY_NAME}=?", arrayOf(LOG_NAME), null)?.use { c ->
                    if (c.moveToFirst()) android.content.ContentUris.withAppendedId(downloads, c.getLong(0)) else null
                }
                val at = have ?: resolver.insert(downloads, ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, LOG_NAME)
                    put(MediaStore.MediaColumns.MIME_TYPE, "text/plain")
                    put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                }) ?: return@thread
                resolver.openOutputStream(at, "wt")?.use { out -> for (f in files) f.inputStream().use { it.copyTo(out) } }
            }.onFailure { android.util.Log.w("MeshTrial", "couldn't save the log", it) }
        }
    }
}
