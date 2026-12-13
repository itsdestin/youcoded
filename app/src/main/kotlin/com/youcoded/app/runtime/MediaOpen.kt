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
        /** [message] is what the backend hands back as the reason; a file that is not a made one gets the general sentence, so this door says nothing about what else is on the phone. */
        data class Refused(val message: String) : Decision()
    }

    const val GENERAL_REFUSAL = "The phone can only open a picture, sound or video YouCoded made."

    private val TYPES = mapOf(
        "png" to "image/png", "jpg" to "image/jpeg", "jpeg" to "image/jpeg", "webp" to "image/webp", "gif" to "image/gif",
        "mp4" to "video/mp4", "webm" to "video/webm", "mov" to "video/quicktime",
        "mp3" to "audio/mpeg", "wav" to "audio/wav", "ogg" to "audio/ogg", "m4a" to "audio/mp4", "flac" to "audio/flac", "aac" to "audio/aac",
    )

    fun decide(path: String, home: File): Decision {
        // WHY canonical: it resolves "..", and a link that leads out of the media folder, before any rule below is judged.
        val file = try { File(path).canonicalFile } catch (e: Exception) { return Decision.Refused(GENERAL_REFUSAL) }
        val root = try { home.canonicalFile } catch (e: Exception) { return Decision.Refused(GENERAL_REFUSAL) }
        if (file.isDirectory) return Decision.Refused("The phone cannot show a folder.")
        if (!file.path.startsWith(root.path + File.separator)) return Decision.Refused(GENERAL_REFUSAL)
        val parent = file.parentFile ?: return Decision.Refused(GENERAL_REFUSAL)
        // WHY the projects folder (the app's real layout, home/YouCoded/Projects/<project>/…/Generated Media): a folder with that name anywhere else in home (.claude, a cloned repo) is not ours.
        val projects = File(root, "YouCoded/Projects").path + File.separator
        val inMediaFolder = (parent.name == "Generated Media" && parent.path.startsWith(projects)) || parent == File(root, "Pictures/YouCoded")
        if (!inMediaFolder) return Decision.Refused(GENERAL_REFUSAL)
        if (!file.isFile) return Decision.Refused("That file is no longer on the phone.")
        val mime = TYPES[file.extension.lowercase()] ?: return Decision.Refused("The phone has no viewer for that kind of file.")
        return Decision.Allowed(file, mime)
    }

    /**
     * A private copy for the viewer to read: cache/mediaopen/<random>.<ext>. WHY a copy (review 2026-12-13): the check above and the read by the viewer
     * are separate moments; a file swapped in between would be handed out unchecked. The viewer only ever gets this copy, and the provider shares only
     * that folder. Earlier copies are deleted on each call, so nothing lingers in the cache.
     */
    fun copyForViewer(allowed: Decision.Allowed, cacheDir: File, token: String): File {
        val dir = File(cacheDir, "mediaopen").apply { mkdirs() }
        dir.listFiles()?.forEach { it.delete() }
        val copy = File(dir, "$token.${allowed.file.extension.lowercase()}")
        allowed.file.copyTo(copy, overwrite = true)
        return copy
    }
}
