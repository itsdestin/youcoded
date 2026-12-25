package com.youcoded.app.ui

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import com.youcoded.app.BuildConfig
import com.youcoded.app.bridge.HostJsBridge
import com.youcoded.app.bridge.LastChat
import com.youcoded.app.bridge.ShareInbox
import com.youcoded.app.runtime.PairedDeviceStore
import java.io.File

/**
 * The shared page, served from https://appassets.androidplatform.net (not file://), talking to the
 * backend on localhost with this run's token. Links, downloads and theme-asset:// go through
 * WebViewUrlRouter.
 */
object AppWebView {
    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    fun create(
        context: Context,
        host: HostJsBridge,
        homeDir: File,
        pickFiles: (ValueCallback<Array<Uri>>) -> Unit,
        withStorageAccess: (() -> Unit) -> Unit,
        onRendererGone: (WebView) -> Boolean,
    ): WebView {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        return WebView(context).apply {
            layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            setBackgroundColor(Color.TRANSPARENT)
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                // File access is OFF: the page is served over https, so no script in it can read private files.
                allowFileAccess = false
                allowContentAccess = false
                @Suppress("DEPRECATION")
                allowFileAccessFromFileURLs = false
                @Suppress("DEPRECATION")
                allowUniversalAccessFromFileURLs = false
                // Allows ws:// from the https page to a Tailscale computer. shouldInterceptRequest, the page's CSP and
                // the page itself refuse other plain connections.
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                useWideViewPort = true
                loadWithOverviewMode = true
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
                mediaPlaybackRequiresUserGesture = false
            }
            setLayerType(android.view.View.LAYER_TYPE_HARDWARE, null)
            addJavascriptInterface(host, "YouCodedHost")

            val urlRouter = WebViewUrlRouter(object : WebViewUrlRouter.Actions {
                override fun download(url: String, fileName: String) = withStorageAccess { start(url, fileName) }
                private fun start(url: String, fileName: String) {
                    try {
                        val request = android.app.DownloadManager.Request(Uri.parse(url))
                            .setTitle(fileName)
                            .setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                            .setDestinationInExternalPublicDir(android.os.Environment.DIRECTORY_DOWNLOADS, fileName)
                        android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(fileName.substringAfterLast('.', "").lowercase())
                            ?.let { request.setMimeType(it) }
                        (context.getSystemService(Context.DOWNLOAD_SERVICE) as android.app.DownloadManager).enqueue(request)
                    } catch (e: Exception) {
                        android.widget.Toast.makeText(context, "Couldn’t start the download.", android.widget.Toast.LENGTH_LONG).show()
                    }
                }
                override fun openExternally(url: String) {
                    runCatching { context.startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, Uri.parse(url))) }
                }
            }, isPairedHost = { h, port -> PairedDeviceStore.isPaired(context, h, port) }, devServersInApp = BuildConfig.DEBUG, wallPort = { backendPort?.let { it + WALL_PORT_OFFSET } })
            setDownloadListener { url, _, _, _, _ -> urlRouter.onDownloadRequested(url) }

            val themesDir = File(homeDir, ".claude/wecoded-themes")
            // WHY only web/ (not the whole assets folder): the app's assets also hold the bundled programs; the page needs just its own files.
            val assetLoader = WebViewAssetLoader.Builder()
                .setDomain(PAGE_HOST)
                .addPathHandler("/assets/", PageAssetsHandler(WebViewAssetLoader.AssetsPathHandler(context)))
                .addPathHandler("/last-chat/") { lastChat(context, host) }
                .addPathHandler("/shared/") { id -> sharedFile(id) }
                .build()
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) { LegacyStorageMigration.onPageLoaded(context) }

                // Android kills the whole app, the running assistant with it, unless this says it was handled.
                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    android.util.Log.w("AppWebView", "the page's process is gone (crashed=${detail.didCrash()}); building a new page")
                    return onRendererGone(view)
                }

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    return urlRouter.onNavigation(request.url.toString(), request.isForMainFrame, request.hasGesture())
                }

                override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
                    val uri = request?.url ?: return null
                    if (uri.scheme == "theme-asset") return themeAsset(themesDir, uri)
                    assetLoader.shouldInterceptRequest(uri)?.let { return it }
                    // Refuse plain http except to this phone and Tailscale; Android's network config cannot name a range.
                    if (!CleartextPolicy.isAllowed(uri.scheme, uri.host)) {
                        return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", null, "Blocked".byteInputStream())
                    }
                    return null
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                    android.util.Log.d("AppWebView", "${m.messageLevel()}: ${m.message()} [${m.sourceId()}:${m.lineNumber()}]")
                    return true
                }
                // The page's getUserMedia; MicPagePolicy decides.
                override fun onPermissionRequest(request: PermissionRequest) {
                    val osAllowed = context.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED
                    if (MicPagePolicy.allows(request.origin.toString(), request.resources.toList(), osAllowed)) request.grant(request.resources) else request.deny()
                }
                override fun onShowFileChooser(view: WebView?, callback: ValueCallback<Array<Uri>>, params: FileChooserParams?): Boolean {
                    pickFiles(callback)
                    return true
                }
            }
        }
    }

    /** The backend's port, set by MainActivity before the page loads (null before). The wall listens on this plus [WALL_PORT_OFFSET]. */
    @Volatile var backendPort: Int? = null

    /** MUST equal WALL_PORT_OFFSET in desktop/src/main/wall/wall-http-server.ts (a desktop test reads this file and pins it). */
    const val WALL_PORT_OFFSET = 1000

    /** The private name the page is served from. Must match ANDROID_PAGE_ORIGIN in renderer/android-page.ts and WebViewUrlPolicy.PAGE_ORIGIN. */
    const val PAGE_HOST = "appassets.androidplatform.net"
    const val PAGE_ORIGIN = "https://$PAGE_HOST"

    /** [setup]: nobody has finished setup on this phone, so the page draws setup without waiting for the backend. */
    fun pageUrl(port: Int, token: String, setup: Boolean): String =
        "$PAGE_ORIGIN/assets/web/index.html?bridgeToken=$token&bridgePort=$port" + if (setup) "&setup=1" else ""

    /** Serves only paths under web/ (no ".."), and gives the file types the page's scripts and workers need their correct names. */
    private class PageAssetsHandler(private val inner: WebViewAssetLoader.PathHandler) : WebViewAssetLoader.PathHandler {
        override fun handle(path: String): WebResourceResponse? {
            if (!path.startsWith("web/") || path.contains("..") || path.contains('\\')) return null
            val response = inner.handle(path) ?: return null
            val type = when (path.substringBefore('?').substringAfterLast('.', "").lowercase()) {
                "js", "mjs" -> "text/javascript"; "css" -> "text/css"; "html" -> "text/html"; "json" -> "application/json"
                "wasm" -> "application/wasm"; "svg" -> "image/svg+xml"; "woff2" -> "font/woff2"; "woff" -> "font/woff"; "ttf" -> "font/ttf"
                else -> null
            }
            if (type != null) response.mimeType = type
            return response
        }
    }

    /** The saved copy of the last chat (index.html asks for it while it loads), or 404. */
    private fun lastChat(context: Context, host: HostJsBridge): WebResourceResponse {
        val copy = if (host.hasPendingSession()) null else LastChat.read(context)
        val headers = mapOf("Cache-Control" to "no-store")
        return if (copy == null) WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers, "".byteInputStream())
        else WebResourceResponse("text/html", "utf-8", 200, "OK", headers, copy.byteInputStream())
    }

    /** A file another app shared, for a page connected to a computer to upload. Only ids the app just handed out. */
    private fun sharedFile(id: String): WebResourceResponse {
        val file = ShareInbox.fileFor(id)
        val stream = file?.let { runCatching { it.inputStream() }.getOrNull() }
            ?: return WebResourceResponse("text/plain", "utf-8", 404, "Not Found", null, "Not Found".byteInputStream())
        val type = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase())
        return WebResourceResponse(type ?: "application/octet-stream", null, stream)
    }

    private fun themeAsset(themesDir: File, uri: Uri): WebResourceResponse {
        fun text(code: Int, reason: String) = WebResourceResponse("text/plain", "utf-8", code, reason, null, reason.byteInputStream())
        val slug = uri.host ?: return text(404, "Not Found")
        val rel = uri.path?.trimStart('/') ?: return text(404, "Not Found")
        val file = File(themesDir, "$slug/$rel")
        if (!file.canonicalPath.startsWith(themesDir.canonicalPath + File.separator)) return text(403, "Forbidden")
        if (!file.isFile) return text(404, "Not Found")
        val mime = when (file.extension.lowercase()) {
            "jpg", "jpeg" -> "image/jpeg"; "png" -> "image/png"; "webp" -> "image/webp"; "svg" -> "image/svg+xml"
            "css" -> "text/css"; "json" -> "application/json"; "gif" -> "image/gif"; else -> "application/octet-stream"
        }
        return runCatching { WebResourceResponse(mime, null, file.inputStream()) }.getOrElse { text(500, "Internal Error") }
    }
}
