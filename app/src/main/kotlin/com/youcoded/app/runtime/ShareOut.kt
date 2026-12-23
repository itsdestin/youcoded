package com.youcoded.app.runtime

import java.io.File

/**
 * Which of the phone's files may leave through Android's share sheet: an ordinary file in the Projects folder or in
 * the "No folder" folder new chats start in. The app's own settings, sign-ins and key files never do. No Android, for tests.
 */
object ShareOut {
    sealed class Decision {
        data class Allowed(val file: File) : Decision()
        data class Refused(val message: String) : Decision()
    }

    const val OUTSIDE = "Only files in your Projects folder or a “No folder” chat can be shared."
    const val PRIVATE = "It is a hidden or key file, which stays on the phone."
    private val KEY_EXTENSIONS = setOf("pem", "key", "p12", "pfx", "keystore", "jks")
    private val KEY_NAMES = setOf("id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "credentials.json")

    fun decide(path: String, home: File, userData: File): Decision {
        // WHY canonical: ".." and links are resolved before any rule is judged.
        val file = try { File(path).canonicalFile } catch (e: Exception) { return Decision.Refused(OUTSIDE) }
        // WHY "No folder" too: a new chat on the phone starts there (desktop/src/main/no-folder.ts), outside home.
        val roots = try {
            listOf(File(home, "YouCoded/Projects"), File(userData, NoFolder.DIR_NAME)).map { it.canonicalPath + File.separator }
        } catch (e: Exception) { return Decision.Refused(OUTSIDE) }
        val root = roots.firstOrNull { file.path.startsWith(it) } ?: return Decision.Refused(OUTSIDE)
        val inside = file.path.removePrefix(root).lowercase().split(File.separatorChar)
        if (inside.any { it.startsWith(".") } || file.extension.lowercase() in KEY_EXTENSIONS || file.name.lowercase() in KEY_NAMES) return Decision.Refused(PRIVATE)
        if (!file.isFile) return Decision.Refused("That file is no longer on the phone.")
        return Decision.Allowed(file)
    }

    /** The receiving app gets a copy under the file's own name; the previous share's copy is deleted. */
    fun copy(file: File, cacheDir: File, token: String): File {
        val dir = File(cacheDir, "shareout")
        dir.deleteRecursively()
        val copy = File(File(dir, token).apply { mkdirs() }, file.name)
        file.copyTo(copy)
        return copy
    }
}
