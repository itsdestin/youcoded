package com.youcoded.app.bridge

import java.io.File
import java.util.UUID

/** What another app shared, already copied into our own storage. */
data class Shared(val text: String, val files: List<File>, val refused: List<String>) {
    val isEmpty get() = text.isEmpty() && files.isEmpty() && refused.isEmpty()
}

/**
 * The rules for Android's "Share" into YouCoded (ShareActivity). No Android classes, so it is unit-tested.
 * WHY so strict: any app on the phone can send this, so only content links are read, never one that points back
 * into YouCoded's own storage, and everything is size-limited.
 */
object ShareIntake {
    const val MAX_FILES = 20
    const val MAX_TOTAL_BYTES = 200L * 1024 * 1024
    const val MAX_TEXT_CHARS = 100_000

    const val UNREADABLE = "YouCoded could not read what was shared."
    const val BAD_LINK = "That app shared a file in a way YouCoded cannot accept, so it was not attached."

    /**
     * The links a SEND or SEND_MULTIPLE carries: the stream extra, else the clip data some apps use instead.
     * WHY not the clip data beside shared words: browsers put the share sheet's preview picture there, and a shared
     * link would arrive with an unwanted image attached.
     */
    fun <T> streams(multiple: Boolean, one: T?, many: List<T?>?, clip: List<T?>, hasText: Boolean): List<T> {
        val extra = if (multiple) many.orEmpty().filterNotNull() else listOfNotNull(one)
        return extra.ifEmpty { if (hasText) emptyList() else clip.filterNotNull() }.distinct()
    }

    /** The words to put in the message box. The subject only stands in when there is nothing else at all. */
    fun words(text: CharSequence?, subject: CharSequence?, hasStreams: Boolean): String {
        val body = text?.toString()?.trim().orEmpty()
        if (body.isNotEmpty() || hasStreams) return body
        return subject?.toString()?.trim().orEmpty()
    }

    /**
     * Whether a shared link may be opened at all. Content links only: a file:// path would let another app make
     * YouCoded read its own private files, and so would a content link to one of YouCoded's own providers.
     */
    fun acceptable(scheme: String?, authority: String?, ownPackage: String): Boolean {
        if (scheme != "content" || authority.isNullOrEmpty()) return false
        // "10@media" names another user's profile; the provider is the part after the @.
        val provider = authority.substringAfterLast('@')
        return provider.isNotEmpty() && provider != ownPackage && !provider.startsWith("$ownPackage.")
    }

    fun <T> collect(links: List<T>, words: String, accept: (T) -> Boolean, copy: (T) -> File): Shared {
        val refused = mutableListOf<String>()
        var text = words
        if (text.length > MAX_TEXT_CHARS) {
            text = ""
            refused += "The shared text is longer than ${"%,d".format(java.util.Locale.US, MAX_TEXT_CHARS)} characters, so it was not added."
        }
        if (links.size > MAX_FILES) refused += "Only the first $MAX_FILES files were attached."
        var total = 0L
        val files = mutableListOf<File>()
        val result = AttachmentStore.copyAll(links.take(MAX_FILES)) { link ->
            if (!accept(link)) throw AttachmentStore.Refused(BAD_LINK)
            val file = copy(link)
            if (total + file.length() > MAX_TOTAL_BYTES) {
                file.parentFile?.deleteRecursively()
                throw AttachmentStore.Refused("Together the shared files are larger than ${MAX_TOTAL_BYTES / (1024 * 1024)} MB, so ${file.name} was not attached.")
            }
            total += file.length()
            files += file
            file.path
        }
        refused += result.refused
        if (text.isEmpty() && files.isEmpty() && refused.isEmpty()) refused += UNREADABLE
        return Shared(text, files, refused.distinct())
    }
}

/**
 * Shared items waiting for the page, which may not be loaded yet. In memory: ShareActivity and MainActivity are one
 * process. Also remembers the handed-over files by an unguessable id, so a page connected to a computer can read
 * the bytes and upload them (the computer cannot open a path on the phone).
 */
object ShareInbox {
    private var pending: Shared? = null
    private val served = LinkedHashMap<String, File>()

    @Synchronized fun add(batch: Shared) {
        if (batch.isEmpty) return
        val before = pending
        pending = if (before == null) batch else Shared(
            listOf(before.text, batch.text).filter { it.isNotEmpty() }.joinToString("\n\n"),
            before.files + batch.files,
            (before.refused + batch.refused).distinct(),
        )
    }

    @Synchronized fun hasPending(): Boolean = pending != null

    /** Everything waiting, once; each file with the id it can be read by. */
    @Synchronized fun take(): Pair<Shared, List<String>>? {
        val item = pending ?: return null
        pending = null
        val ids = item.files.map { file -> UUID.randomUUID().toString().also { served[it] = file } }
        while (served.size > 100) served.remove(served.keys.first())
        return item to ids
    }

    @Synchronized fun fileFor(id: String): File? = served[id]?.takeIf { it.isFile }
}
