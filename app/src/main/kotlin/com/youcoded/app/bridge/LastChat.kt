package com.youcoded.app.bridge

import android.content.Context
import java.io.File

/**
 * The one private copy of the chat last on screen, which the page draws at the next opening before the backend is up
 * (desktop renderer/saved-chat/). In the app's own files, never backed up; other apps cannot read it.
 */
object LastChat {
    private fun file(dir: File) = File(dir, "last-chat.html")

    fun save(context: Context, html: String) = save(context.noBackupFilesDir, html)
    fun read(context: Context): String? = read(context.noBackupFilesDir)
    fun forget(context: Context) = forget(context.noBackupFilesDir)

    /** Whole or not at all: the app may be stopped mid-write, and half a page would draw as one. */
    @Synchronized
    fun save(dir: File, html: String) {
        val next = File(dir, "last-chat.new")
        try {
            next.writeText(html)
            if (!next.renameTo(file(dir))) throw java.io.IOException("could not keep the last chat")
        } catch (e: java.io.IOException) {
            // An older copy must not stay behind: it could be a chat closed since.
            next.delete(); file(dir).delete()
            throw e
        }
    }

    @Synchronized
    fun read(dir: File): String? = file(dir).takeIf { it.isFile }?.let { f -> runCatching { f.readText() }.getOrNull() }

    @Synchronized
    fun forget(dir: File) { file(dir).delete() }
}
