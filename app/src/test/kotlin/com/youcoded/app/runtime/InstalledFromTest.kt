package com.youcoded.app.runtime

import com.youcoded.app.ui.AppWebView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class InstalledFromTest {
    @Test fun `only Google Play counts as Play`() {
        assertTrue(InstalledFrom.isPlay("com.android.vending"))
        for (other in listOf(null, "", "com.google.android.packageinstaller", "com.sec.android.app.samsungapps")) assertFalse(InstalledFrom.isPlay(other))
    }

    @Test fun `the page is told only when Play installed the app`() {
        assertTrue(AppWebView.pageUrl(1, "t", true).endsWith("bridgePort=1&store=play"))
        assertEquals(false, AppWebView.pageUrl(1, "t", false).contains("store"))
    }
}
