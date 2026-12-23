package com.youcoded.app.ui

/**
 * Android asks for any frame, including previews and Pages: allow only the app's own origin, only the
 * microphone, only after the phone granted it. No Android, for tests.
 */
object MicPagePolicy {
    /** android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE, spelled out so this stays testable without Android. */
    const val AUDIO_CAPTURE = "android.webkit.resource.AUDIO_CAPTURE"

    fun allows(origin: String, resources: List<String>, osAllowed: Boolean): Boolean =
        osAllowed && resources.isNotEmpty() && resources.all { it == AUDIO_CAPTURE } &&
            origin.trimEnd('/') == AppWebView.PAGE_ORIGIN
}
