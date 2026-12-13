package com.youcoded.app.runtime

/**
 * Remembers the last on/off-screen value sent to the backend so an unchanged value is not resent.
 * WHY a separate class: BackendService cannot be unit-tested, and the "forget on restart" rule needs a test.
 */
class ForegroundGate {
    private var last: Boolean? = null

    /** True when [v] differs from what the backend was last told (and records it). */
    fun shouldSend(v: Boolean): Boolean {
        if (last == v) return false
        last = v
        return true
    }

    /** WHY: a freshly started backend assumes the app is off screen, so forget what the old one was told. */
    fun reset() { last = null }
}
