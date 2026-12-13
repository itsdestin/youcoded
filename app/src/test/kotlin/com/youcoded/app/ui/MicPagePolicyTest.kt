package com.youcoded.app.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pins who may use the phone's microphone inside the WebView (card 267 task 10, recordings). */
class MicPagePolicyTest {
    private val page = AppWebView.PAGE_ORIGIN
    private val audio = listOf(MicPagePolicy.AUDIO_CAPTURE)

    @Test fun `the app's own page may record once the phone has allowed it`() {
        assertTrue(MicPagePolicy.allows(page, audio, osAllowed = true))
        assertTrue(MicPagePolicy.allows("$page/", audio, osAllowed = true))
    }

    @Test fun `nothing records before the phone has allowed it`() {
        assertFalse(MicPagePolicy.allows(page, audio, osAllowed = false))
    }

    @Test fun `any other page, such as a previewed HTML file or a web page, is refused`() {
        assertFalse(MicPagePolicy.allows("https://example.com", audio, osAllowed = true))
        assertFalse(MicPagePolicy.allows("$page.evil.com", audio, osAllowed = true))
        assertFalse(MicPagePolicy.allows("", audio, osAllowed = true))
        // A sandboxed preview or Page frame has no origin of its own (review 2026-12-13): it arrives as "null" and is refused.
        assertFalse(MicPagePolicy.allows("null", audio, osAllowed = true))
        assertFalse(MicPagePolicy.allows("http://127.0.0.1:9950", audio, osAllowed = true))
    }

    @Test fun `a request for anything besides the microphone, such as the camera, is refused`() {
        assertFalse(MicPagePolicy.allows(page, listOf(MicPagePolicy.AUDIO_CAPTURE, "android.webkit.resource.VIDEO_CAPTURE"), osAllowed = true))
        assertFalse(MicPagePolicy.allows(page, emptyList(), osAllowed = true))
    }
}
