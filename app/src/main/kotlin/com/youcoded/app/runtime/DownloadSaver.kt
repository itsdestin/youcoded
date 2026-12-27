package com.youcoded.app.runtime

import android.content.ContentValues
import android.content.Context
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import com.youcoded.app.ui.WebViewUrlPolicy
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * The Download button in the app on its own: copy what the backend's one-time link serves into the phone's Downloads.
 * WHY a link and not a path: the backend decides which files may leave (private ones never); this class can read nothing by itself.
 */
object DownloadSaver {
    private val OWN_LINK = Regex("^http://localhost:\\d{1,5}/download/[A-Za-z0-9_-]{43}(/[^/?#]*)?$")

    fun isOwnLink(url: String): Boolean = OWN_LINK.matches(url)

    /** Creates a new file, adding " (1)", " (2)"… to a name that is taken: nothing is ever written over. */
    fun newFile(folder: File, name: String): File {
        val dot = name.lastIndexOf('.')
        val stem = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        for (n in 0..999) {
            val file = File(folder, if (n == 0) name else "$stem ($n)$ext")
            if (file.createNewFile()) return file
        }
        throw IOException("too many files of that name")
    }

    /** Returns the name the file was saved under. A failed copy leaves nothing behind. */
    fun save(context: Context, url: String): String {
        require(isOwnLink(url)) { "not this app's own link" }
        val name = WebViewUrlPolicy.downloadFileName(url)
        val link = URL(url).openConnection() as HttpURLConnection
        try {
            link.connectTimeout = 10_000
            link.readTimeout = 60_000
            if (link.responseCode != 200) throw IOException("the file was not sent")
            val size = link.contentLengthLong
            // streamed a few kilobytes at a time, whatever the file's size
            val copy = { out: OutputStream ->
                val written = link.inputStream.use { it.copyTo(out) }
                if (size >= 0 && written != size) throw IOException("the file arrived incomplete")
            }
            val type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
                ?: "application/octet-stream"
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) viaMediaStore(context, name, type, copy) else intoFolder(context, name, copy)
        } finally {
            link.disconnect()
        }
    }

    // Android 10+: no permission, and the system numbers a taken name itself.
    private fun viaMediaStore(context: Context, name: String, type: String, copy: (OutputStream) -> Unit): String {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.MIME_TYPE, type)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val item: Uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: throw IOException("no place in Downloads")
        try {
            (resolver.openOutputStream(item) ?: throw IOException("could not write")).use(copy)
            resolver.update(item, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        } catch (e: Exception) {
            resolver.delete(item, null, null)
            throw e
        }
        return resolver.query(item, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
        } ?: name
    }

    // Android 9: a plain file, which needs the storage permission.
    private fun intoFolder(context: Context, name: String, copy: (OutputStream) -> Unit): String {
        @Suppress("DEPRECATION")
        val folder = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        folder.mkdirs()
        val file = newFile(folder, name)
        try {
            file.outputStream().use(copy)
        } catch (e: Exception) {
            file.delete()
            throw e
        }
        MediaScannerConnection.scanFile(context, arrayOf(file.path), null, null)
        return file.name
    }
}
