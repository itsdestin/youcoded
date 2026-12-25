package com.youcoded.app.runtime

/** Avoids resending an unchanged on/off-screen value; separate so it can be unit-tested. */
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
