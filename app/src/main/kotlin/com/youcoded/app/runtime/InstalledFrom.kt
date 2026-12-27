package com.youcoded.app.runtime

import android.content.Context
import android.os.Build

/**
 * Which store installed this copy. One build serves Google Play and the website, so what Play forbids
 * (a donation link, updates from elsewhere) is switched off by where the copy came from.
 */
object InstalledFrom {
    private const val PLAY = "com.android.vending"

    fun isPlay(context: Context): Boolean = isPlay(runCatching {
        val pm = context.packageManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) pm.getInstallSourceInfo(context.packageName).installingPackageName
        else @Suppress("DEPRECATION") pm.getInstallerPackageName(context.packageName)
    }.getOrNull())

    fun isPlay(installer: String?): Boolean = installer == PLAY
}
