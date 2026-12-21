package com.youcoded.app.runtime

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ForegroundGateTest {
    @Test fun unchangedValueIsNotResent() {
        val g = ForegroundGate()
        assertTrue(g.shouldSend(true))
        assertFalse(g.shouldSend(true))
    }

    // A restarted backend starts out assuming off screen, so the current value must go out again.
    @Test fun resendsAfterReset() {
        val g = ForegroundGate()
        assertTrue(g.shouldSend(true))
        g.reset()
        assertTrue(g.shouldSend(true))
    }
}
