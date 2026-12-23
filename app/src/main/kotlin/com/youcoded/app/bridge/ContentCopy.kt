package com.youcoded.app.bridge

import android.content.Context
import android.net.Uri
import java.io.File

/** Where picked and shared files are copied to: the backend can open these; it cannot open content:// links. */
fun attachmentRoot(context: Context): File = File(context.filesDir, "tmp/attachments")

/**
 * Copies a content:// link to a file the backend can open. Throws [AttachmentStore.Refused] with a sentence to
 * show: returning nothing would look like a cancel.
 */
fun copyContentToAttachment(context: Context, uri: Uri): File {
    val resolver = context.contentResolver
    // WHY runCatching: the lookup throws when the file's app withdrew access; falling back to the link's own name
    // lets the "could not open/copy <name>" sentences below name the file instead of crashing.
    val displayName = runCatching {
        resolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
        }
    }.getOrNull() ?: uri.lastPathSegment ?: "attachment"
    // AttachmentStore.safeName keeps non-Latin letters and drops unsafe characters.
    val name = AttachmentStore.safeName(displayName)
    val input = runCatching { resolver.openInputStream(uri) }.getOrNull()
        ?: throw AttachmentStore.Refused("The phone could not open $name, so it was not attached.")
    return try {
        AttachmentStore.save(attachmentRoot(context), name, input)
    } catch (e: AttachmentStore.Refused) {
        throw e
    } catch (e: Exception) {
        // The cause is unknown here (storage full, the file's app withdrew access…), so the sentence does not guess.
        throw AttachmentStore.Refused("The phone could not copy $name, so it was not attached.")
    }
}
