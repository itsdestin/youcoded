package com.youcoded.app.runtime

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import com.youcoded.app.MainActivity

/**
 * Getting back after web sign-in: open it as a Custom Tab (same task, so Android lets us return), then
 * bring the app forward, with a "Back to YouCoded" notification if Android refuses.
 */
object SignInReturn {
    private const val CHANNEL_ID = "sign_in_return"
    private const val NOTIFICATION_ID = 4101

    /**
     * Sign-in pages kept in the app. java.net.URI so JVM tests run; the youcoded.ai start link has no
     * "oauth" or redirect_uri, hence its own entry.
     */
    fun isSignInLink(url: String): Boolean {
        val u = runCatching { java.net.URI(url) }.getOrNull() ?: return false
        val host = (u.host ?: "").lowercase()
        val path = u.path ?: ""
        val query = u.rawQuery ?: ""
        val known = listOf("claude.ai", "claude.com", "anthropic.com", "openai.com", "chatgpt.com")
        if (known.any { host == it || host.endsWith(".$it") } &&
            (query.split("&").any { it.startsWith("redirect_uri=") } || path.contains("oauth"))) return true
        // OpenRouter's sign-in page (callback_url comes back to the phone's own loopback address).
        if ((host == "openrouter.ai" || host.endsWith(".openrouter.ai")) && path.startsWith("/auth")) return true
        // GitHub's "enter your code" page, used by the GitHub connect (Destin, final review Q-12).
        if (host == "github.com" && path.startsWith("/login/device")) return true
        return host == "api.youcoded.ai" && path.startsWith("/auth/")
    }

    /** Show [url] as a Custom Tab on top of [activity]. Works with no extra library: the "session" extra is what marks an
     *  ACTION_VIEW as a Custom Tab request (Chrome and other browsers fall back to a normal page if they don't support it). */
    fun openInTab(activity: android.app.Activity, url: String) {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
        val extras = Bundle().apply { putBinder("android.support.customtabs.extra.SESSION", null) }
        intent.putExtras(extras)
        activity.startActivity(intent)
    }

    fun bringBack(context: Context) {
        val back = Intent(context, MainActivity::class.java).addFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
        )
        runCatching { context.startActivity(back) }
        Handler(Looper.getMainLooper()).postDelayed({
            if (MainActivity.visible) return@postDelayed
            val nm = context.getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(NotificationChannel(CHANNEL_ID, "Sign-in finished", NotificationManager.IMPORTANCE_HIGH))
            val open = PendingIntent.getActivity(context, 0, back, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            nm.notify(NOTIFICATION_ID, Notification.Builder(context, CHANNEL_ID)
                // WHY not "Signed in" (review, 2026-11-10): this also shows after a sign-in that failed.
                .setContentTitle("Back to YouCoded")
                .setContentText("Tap to go back to YouCoded.")
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentIntent(open).setAutoCancel(true).build())
        }, 1500)
    }
}
