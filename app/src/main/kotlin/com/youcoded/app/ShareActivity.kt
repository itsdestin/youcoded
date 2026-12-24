package com.youcoded.app

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.core.content.IntentCompat
import androidx.lifecycle.lifecycleScope
import com.youcoded.app.bridge.AttachmentStore
import com.youcoded.app.bridge.ShareInbox
import com.youcoded.app.bridge.ShareIntake
import com.youcoded.app.bridge.Shared
import com.youcoded.app.bridge.attachmentRoot
import com.youcoded.app.bridge.copyContentToAttachment
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * "Share → YouCoded" from any app. Invisible: copies what was shared while this window still holds Android's
 * permission to read it, leaves it in [ShareInbox] and opens the app. Nothing is ever sent.
 * WHY its own window and not an intent filter on MainActivity: a share would otherwise start a SECOND copy of the
 * whole app inside the sharing app.
 */
class ShareActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val source = intent
        // A recreation, or a reopen from Recents, must not add the same thing twice.
        if (savedInstanceState != null || source == null || source.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) {
            finish()
            return
        }
        lifecycleScope.launch {
            // A big video takes a moment and this window shows nothing, so say what is happening.
            val notice = launch { delay(700); Toast.makeText(applicationContext, "Adding to YouCoded…", Toast.LENGTH_SHORT).show() }
            // WHY the catch: another app controls these extras; a malformed one must say so, not crash.
            val shared = withContext(Dispatchers.IO) {
                runCatching { read(source) }.getOrElse { Shared("", emptyList(), listOf(ShareIntake.UNREADABLE)) }
            }
            notice.cancel()
            ShareInbox.add(shared)
            // CLEAR_TOP + SINGLE_TOP: the open app gets onNewIntent instead of a second window.
            startActivity(Intent(this@ShareActivity, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            finish()
        }
    }

    private fun read(source: Intent): Shared {
        val multiple = source.action == Intent.ACTION_SEND_MULTIPLE
        if (!multiple && source.action != Intent.ACTION_SEND) return Shared("", emptyList(), emptyList())
        val clip = source.clipData
        val links = ShareIntake.streams(
            multiple,
            if (multiple) null else IntentCompat.getParcelableExtra(source, Intent.EXTRA_STREAM, Uri::class.java),
            if (multiple) IntentCompat.getParcelableArrayListExtra(source, Intent.EXTRA_STREAM, Uri::class.java) else null,
            (0 until (clip?.itemCount ?: 0)).map { clip?.getItemAt(it)?.uri },
            hasText = !source.getCharSequenceExtra(Intent.EXTRA_TEXT).isNullOrBlank(),
        )
        val words = ShareIntake.words(
            source.getCharSequenceExtra(Intent.EXTRA_TEXT), source.getCharSequenceExtra(Intent.EXTRA_SUBJECT), links.isNotEmpty(),
        )
        AttachmentStore.sweep(attachmentRoot(this))
        return ShareIntake.collect(
            links, words,
            accept = { ShareIntake.acceptable(it.scheme, it.authority, packageName) },
            copy = { copyContentToAttachment(applicationContext, it) },
        )
    }
}
