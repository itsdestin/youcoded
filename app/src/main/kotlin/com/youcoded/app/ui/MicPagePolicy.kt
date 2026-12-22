package com.youcoded.app.ui

/**
 * Who may use the phone's microphone inside the WebView (card 267 task 10, recordings).
 *
 * WHY a rule and not "allow audio": Android hands the WebView's permission requests to every frame, including a previewed HTML file or a Page in an iframe.
 * Only the app's own page (PAGE_ORIGIN), asking for the microphone and nothing else, and only after the phone itself has allowed the app to record
 * (the page asks the app for that first: recording:ensure-mic), may record. Pure Kotlin, no android.* — unit tested (MicPagePolicyTest).
 */
object MicPagePolicy {
    /** android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE, spelled out so this stays testable without Android. */
    const val AUDIO_CAPTURE = "android.webkit.resource.AUDIO_CAPTURE"

    fun allows(origin: String, resources: List<String>, osAllowed: Boolean): Boolean =
        osAllowed && resources.isNotEmpty() && resources.all { it == AUDIO_CAPTURE } &&
            origin.trimEnd('/') == AppWebView.PAGE_ORIGIN
}
