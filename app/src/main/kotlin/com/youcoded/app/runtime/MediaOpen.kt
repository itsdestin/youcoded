package com.youcoded.app.runtime

import java.io.File

/**
 * Which made file the phone may hand to its own viewer (card 267 task 11).
 *
 * WHY a check on the phone as well as in the backend: the backend already resolves the file from its own list of made files and never takes a
 * path from the page, but the sharing door (FileProvider) is the one place a file leaves the app's private folder, so it only ever opens a picture,
 * sound or video that sits in a folder the media tools write to (a project's "Generated Media", or Pictures/YouCoded for a chat with no project).
 * Pure Kotlin on purpose: unit-tested without a phone.
 */
object MediaOpen {
    sealed class Decision {
        data class Allowed(val file: File, val mime: String) : Decision()
        data class Refused(val why: String) : Decision()
    }

    private val TYPES = mapOf(
        "png" to "image/png", "jpg" to "image/jpeg", "jpeg" to "image/jpeg", "webp" to "image/webp", "gif" to "image/gif",
        "mp4" to "video/mp4", "webm" to "video/webm", "mov" to "video/quicktime",
        "mp3" to "audio/mpeg", "wav" to "audio/wav", "ogg" to "audio/ogg", "m4a" to "audio/mp4", "flac" to "audio/flac", "aac" to "audio/aac",
    )

    fun decide(path: String, home: File): Decision {
        // WHY canonical: it resolves "..", and a link that leads out of the media folder, before any rule below is judged.
        val file = try { File(path).canonicalFile } catch (e: Exception) { return Decision.Refused("no such file") }
        val root = try { home.canonicalFile } catch (e: Exception) { return Decision.Refused("no home") }
        if (!file.isFile) return Decision.Refused("not a file")
        if (!file.path.startsWith(root.path + File.separator)) return Decision.Refused("not in the app's files")
        val parent = file.parentFile ?: return Decision.Refused("no folder")
        val inMediaFolder = parent.name == "Generated Media" || parent == File(root, "Pictures/YouCoded")
        if (!inMediaFolder) return Decision.Refused("not a made file")
        val mime = TYPES[file.extension.lowercase()] ?: return Decision.Refused("not a picture, sound or video")
        return Decision.Allowed(file, mime)
    }
}
