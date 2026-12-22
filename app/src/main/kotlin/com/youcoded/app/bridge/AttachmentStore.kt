package com.youcoded.app.bridge

import java.io.File
import java.io.InputStream

/**
 * Private copies of picked files. Expired after seven days, size-limited, and every failure returns a
 * sentence to show. No Android classes, so it is unit-tested.
 */
object AttachmentStore {
    /** Larger than anything the assistant can usefully read; small enough that a few picks cannot fill a phone. */
    const val MAX_BYTES = 100L * 1024 * 1024
    // WHY seven days, not one (Destin, 2026-11-10): coming back to a chat two days later, "the file I sent" was gone.
    const val MAX_AGE_MS = 7L * 24 * 60 * 60 * 1000

    /** Longest file name kept, in UTF-8 bytes (filesystems limit bytes, not letters; 255 is the usual ceiling). */
    const val MAX_NAME_BYTES = 200

    /**
     * Keep letters of every script; replace only separators, control and direction characters, and what
     * FAT/Windows refuse.
     */
    fun safeName(raw: String?): String {
        val fallback = "attachment"
        var name = java.text.Normalizer.normalize(raw ?: "", java.text.Normalizer.Form.NFC)
        name = name.substringAfterLast('/').substringAfterLast('\\') // no folders
        val sb = StringBuilder()
        var i = 0
        while (i < name.length) {
            val cp = name.codePointAt(i); i += Character.charCount(cp)
            val type = Character.getType(cp)
            val bad = cp < 0x20 || cp == 0x7F || "\\/:*?\"<>|".indexOf(cp.toChar()) >= 0 && cp < 0x80 ||
                type == Character.CONTROL.toInt() || type == Character.FORMAT.toInt() || type == Character.SURROGATE.toInt() ||
                type == Character.UNASSIGNED.toInt() || type == Character.LINE_SEPARATOR.toInt() || type == Character.PARAGRAPH_SEPARATOR.toInt()
            sb.appendCodePoint(if (bad) '_'.code else cp)
        }
        // A leading dot would make a hidden file or ".." traversal; trailing dots/spaces are refused by Windows/FAT.
        name = sb.toString().trimStart('.', ' ').trimEnd('.', ' ')
        if (name.isEmpty() || name.all { it == '_' }) return fallback
        // Cap by bytes, shortening the part before the extension so ".pdf" survives.
        if (name.toByteArray(Charsets.UTF_8).size > MAX_NAME_BYTES) {
            val dot = name.lastIndexOf('.')
            var ext = if (dot > 0 && name.length - dot <= 16) name.substring(dot) else ""
            if (ext.toByteArray(Charsets.UTF_8).size > 40) ext = ""
            var stem = name.substring(0, name.length - ext.length)
            val budget = MAX_NAME_BYTES - ext.toByteArray(Charsets.UTF_8).size
            while (stem.isNotEmpty() && stem.toByteArray(Charsets.UTF_8).size > budget) {
                stem = stem.substring(0, stem.offsetByCodePoints(stem.length, -1)) // never split a letter in half
            }
            name = (stem.trimEnd('.', ' ') + ext).ifEmpty { fallback }
        }
        return name
    }

    /** A picked file that was not attached, with the sentence to show. */
    class Refused(message: String) : Exception(message)

    /** What [copyAll] gives back: the copies made, and a sentence for every file left out. */
    class PickResult(val paths: List<String>, val refused: List<String>)

    /**
     * Catch everything: a provider can throw anything (SecurityException), which would crash the app and
     * leave the page without a reply.
     */
    fun <T> copyAll(items: List<T>, copy: (T) -> String): PickResult {
        val paths = mutableListOf<String>()
        val refused = mutableListOf<String>()
        for (item in items) {
            try { paths += copy(item) }
            catch (e: Refused) { refused += e.message ?: "A file could not be attached." }
            // WHY: a cancelled coroutine must still be able to stop.
            catch (e: kotlinx.coroutines.CancellationException) { throw e }
            catch (e: Exception) { refused += "The phone could not copy a file, so it was not attached." }
        }
        return PickResult(paths, refused)
    }

    /** Remove every pick folder last written more than seven days ago. Never throws: clean-up must not block a pick. */
    fun sweep(root: File, now: Long = System.currentTimeMillis()) {
        runCatching {
            root.listFiles()?.forEach { pick ->
                // The newest file inside decides, so a folder still being written is never removed.
                val newest = (pick.listFiles()?.maxOfOrNull { it.lastModified() } ?: 0L).coerceAtLeast(pick.lastModified())
                if (now - newest > MAX_AGE_MS) pick.deleteRecursively()
            }
        }
    }

    /** Counts while copying (size is often unknown); throws Refused past maxBytes and leaves nothing behind. */
    fun save(root: File, name: String, input: InputStream, maxBytes: Long = MAX_BYTES, now: Long = System.currentTimeMillis()): File {
        root.mkdirs()
        // Each pick gets its own folder, so the path's last part is the real file name and two picks of
        // "image.jpg" cannot overwrite each other (2026-11-01 phone test).
        var folder = File(root, "$now")
        var n = 0
        while (!folder.mkdirs()) {
            if (++n > 1000) throw Refused("The phone could not make room for $name.")
            folder = File(root, "$now-$n")
        }
        val out = File(folder, name)
        try {
            input.use { i ->
                out.outputStream().use { o ->
                    val buffer = ByteArray(64 * 1024)
                    var total = 0L
                    while (true) {
                        val read = i.read(buffer)
                        if (read < 0) break
                        total += read
                        if (total > maxBytes) throw Refused("$name is larger than ${maxBytes / (1024 * 1024)} MB, so it was not attached.")
                        o.write(buffer, 0, read)
                    }
                }
            }
            return out
        } catch (e: Exception) {
            folder.deleteRecursively()
            throw e
        }
    }
}
