package com.youcoded.app.runtime

import android.content.ActivityNotFoundException
import org.junit.Assert.assertEquals
import org.junit.Test

class SystemScreenTest {
    @Test fun aMissingScreenIsAnsweredNotThrown() {
        var answered = 0
        openSystemScreen({ throw ActivityNotFoundException() }) { answered++ }
        assertEquals(1, answered)
    }

    @Test fun aScreenThatOpensAnswersByItself() {
        var opened = 0
        var answered = 0
        openSystemScreen({ opened++ }) { answered++ }
        assertEquals(1, opened)
        assertEquals(0, answered)
    }
}
