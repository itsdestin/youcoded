package com.youcoded.app.runtime

import java.io.IOException
import org.junit.Assert.assertTrue
import org.junit.Test

class HostSocketServerTest {
    // WHY: a broken pipe on a client thread must not escape (it would crash the app).
    @Test fun guardClientSwallowsIoFailures() {
        var ran = false
        HostSocketServer.guardClient { ran = true; throw IOException("Broken pipe") }
        assertTrue(ran)
    }
}
