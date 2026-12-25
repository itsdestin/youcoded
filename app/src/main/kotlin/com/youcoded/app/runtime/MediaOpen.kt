package com.youcoded.app.runtime

import java.io.File

/**
 * Which made file may go to the phone's viewer. Checked here too because FileProvider is the one way
 * out of the private folder: only media in the folders the media tools write to. No Android, for tests.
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

    fun decide(path: String, home: File, userData: File): Decision {
        // WHY canonical: it resolves "..", and a link that leads out of the media folder, before any rule below is judged.
        val file = try { File(path).canonicalFile } catch (e: Exception) { return Decision.Refused(GENERAL_REFUSAL) }
        val root = try { home.canonicalFile } catch (e: Exception) { return Decision.Refused(GENERAL_REFUSAL) }
        if (file.isDirectory) return Decision.Refused("The phone cannot show a folder.")
        // WHY "No folder": a new chat on the phone starts there, outside home, and saves what it makes beside itself.
        val noFolderMedia = try { File(userData, "${NoFolder.DIR_NAME}/Generated Media").canonicalFile } catch (e: Exception) { return Decision.Refused(GENERAL_REFUSAL) }
        val inHome = file.path.startsWith(root.path + File.separator)
        if (!inHome && file.parentFile != noFolderMedia) return Decision.Refused(GENERAL_REFUSAL)
        val parent = file.parentFile ?: return Decision.Refused(GENERAL_REFUSAL)
        // WHY the projects folder (the app's real layout, home/YouCoded/Projects/<project>/…/Generated Media): a folder with that name anywhere else in home (.claude, a cloned repo) is not ours.
        val projects = File(root, "YouCoded/Projects").path + File.separator
        val inMediaFolder = parent == noFolderMedia || (parent.name == "Generated Media" && parent.path.startsWith(projects)) || parent == File(root, "Pictures/YouCoded")
        if (!inMediaFolder) return Decision.Refused(GENERAL_REFUSAL)
        if (!file.isFile) return Decision.Refused("That file is no longer on the phone.")
        val mime = TYPES[file.extension.lowercase()] ?: return Decision.Refused("The phone has no viewer for that kind of file.")
        return Decision.Allowed(file, mime)
    }

    /** The viewer gets a fresh copy, so a file swapped after the check is never shared; old copies are deleted. */
    fun copyForViewer(allowed: Decision.Allowed, cacheDir: File, token: String): File {
        val dir = File(cacheDir, "mediaopen").apply { mkdirs() }
        dir.listFiles()?.forEach { it.delete() }
        val copy = File(dir, "$token.${allowed.file.extension.lowercase()}")
        allowed.file.copyTo(copy, overwrite = true)
        return copy
    }
}
