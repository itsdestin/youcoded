package com.youcoded.app.runtime

import android.content.ActivityNotFoundException

/** Open one of Android's own screens. A phone may lack it, and the throw would close the app. */
fun openSystemScreen(open: () -> Unit, missing: () -> Unit) {
    try { open() } catch (e: ActivityNotFoundException) { missing() }
}
