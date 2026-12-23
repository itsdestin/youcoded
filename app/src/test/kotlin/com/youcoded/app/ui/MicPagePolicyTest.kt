package com.youcoded.app.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Who may use the microphone inside the WebView. */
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
        // A sandboxed frame's origin arrives as "null" and is refused.
        assertFalse(MicPagePolicy.allows("null", audio, osAllowed = true))
        assertFalse(MicPagePolicy.allows("http://127.0.0.1:9950", audio, osAllowed = true))
    }

    @Test fun `a request for anything besides the microphone, such as the camera, is refused`() {
        assertFalse(MicPagePolicy.allows(page, listOf(MicPagePolicy.AUDIO_CAPTURE, "android.webkit.resource.VIDEO_CAPTURE"), osAllowed = true))
        assertFalse(MicPagePolicy.allows(page, emptyList(), osAllowed = true))
    }
}
