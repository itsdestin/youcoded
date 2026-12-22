package com.youcoded.app.bridge

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pages sharing task 20: Android hands `window.YouCodedHost` to every frame, so a walled document (served from the wall's own
 * loopback port) can SEE the object. It must not be able to USE it: only the app's own page knows this run's token.
 */
class HostJsBridgeTokenTest {
    @Test fun `the run's own token is accepted`() = assertTrue(HostJsBridge.tokenAccepted("tok-123", "tok-123"))

    @Test fun `a frame that does not know the token is refused, whatever it sends`() {
        for (guess in listOf("", " ", "tok-12", "tok-1234", "TOK-123", "null", "undefined", "tok-123 ")) {
            assertFalse("must be refused: '$guess'", HostJsBridge.tokenAccepted("tok-123", guess))
        }
        assertFalse(HostJsBridge.tokenAccepted("tok-123", null))
    }

    @Test fun `before the backend has given a token, nothing is accepted, not even an empty one`() {
        assertFalse(HostJsBridge.tokenAccepted("", ""))
        assertFalse(HostJsBridge.tokenAccepted("", "anything"))
    }
}
