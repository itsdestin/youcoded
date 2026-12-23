package com.youcoded.app.runtime

/** How often a dead page may be rebuilt: three times in a minute, or a page that dies on every load loops forever. */
class RebuildLimit {
    private val recent = ArrayDeque<Long>()

    fun allow(nowMs: Long): Boolean {
        while (recent.isNotEmpty() && nowMs - recent.first() > 60_000) recent.removeFirst()
        if (recent.size >= 3) return false
        recent.addLast(nowMs)
        return true
    }
}
