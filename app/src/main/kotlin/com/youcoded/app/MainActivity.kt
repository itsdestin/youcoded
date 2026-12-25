package com.youcoded.app

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.ValueCallback
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.imeAnimationTarget
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.TextButton
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.snapshotFlow
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.fadeOut
import androidx.compose.animation.core.tween
import kotlinx.coroutines.delay
import androidx.compose.ui.platform.LocalDensity
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.map
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.youcoded.app.bridge.HostJsBridge
import com.youcoded.app.runtime.BackendLog
import com.youcoded.app.runtime.BackendService
import com.youcoded.app.runtime.RuntimeInstaller
import com.youcoded.app.runtime.openSystemScreen
import com.youcoded.app.ui.AppWebView
import com.youcoded.app.ui.BrandLoadingScreen
import com.youcoded.app.ui.LegacyStorageMigration
import com.youcoded.app.ui.QrScannerOverlay
import com.youcoded.app.ui.theme.AppTheme

/**
 * The one screen: a starting view, then the shared page. The backend does the work; this hosts the
 * page and what needs a screen (QR, mic prompt, file picker, back). The WebView survives configuration
 * changes; a backend restart reloads it with the new token.
 */
class MainActivity : ComponentActivity(), HostJsBridge.Ui {

    private var webView: WebView? = null
    private var loadedToken: String? = null
    /** The page has drawn something real (see Page). Until then the brand loading screen covers it. */
    private val pageReady = mutableStateOf(false)
    /** Raised when the page's process dies: Compose then builds a new WebView and loads it again. */
    private val pageGeneration = mutableIntStateOf(0)
    private lateinit var host: HostJsBridge
    private val showQr = mutableStateOf<((String?) -> Unit)?>(null)
    private var pendingMic: ((Boolean?) -> Unit)? = null
    private var pendingFiles: ValueCallback<Array<Uri>>? = null

    private val backCallback = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() { host.pressBack() }
    }

    private val micPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        pendingMic?.invoke(granted); pendingMic = null
    }
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }
    private var pendingDownload: (() -> Unit)? = null
    private val storagePermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ ->
        // Refused: the download then fails and says so.
        pendingDownload?.invoke(); pendingDownload = null
    }
    private var pendingHostPick: ((List<Uri>) -> Unit)? = null
    // The paperclip's picker (HostJsBridge "android:pick-files"): separate from the WebView's own file chooser below.
    private val hostFilePicker = registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        pendingHostPick?.invoke(uris); pendingHostPick = null
    }
    // "Save as document" (HostJsBridge "android:save-text-file"): the system's own save box, so no storage permission.
    private var pendingSave: Pair<String, (Boolean, String?) -> Unit>? = null
    private val documentSaver = registerForActivityResult(ActivityResultContracts.CreateDocument("text/markdown")) { uri ->
        val (text, done) = pendingSave ?: return@registerForActivityResult
        pendingSave = null
        if (uri == null) { done(false, null); return@registerForActivityResult }
        // Off the main thread: the chosen place may be a cloud drive.
        kotlin.concurrent.thread {
            val error = runCatching {
                val out = contentResolver.openOutputStream(uri, "wt") ?: error("that place would not open")
                out.use { it.write(text.toByteArray(Charsets.UTF_8)) }
            }.exceptionOrNull()
            done(error == null, error?.let { it.message ?: it.javaClass.simpleName })
        }
    }
    private val filePicker = registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        pendingFiles?.onReceiveValue(uris.toTypedArray()); pendingFiles = null
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        onBackPressedDispatcher.addCallback(this, backCallback)
        host = HostJsBridge(applicationContext, this)
        current = this
        openSessionFrom(intent)
        BackendService.start(applicationContext)
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        setContent {
            AppTheme {
                Surface(modifier = Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    val state by BackendService.state.collectAsStateWithLifecycle()
                    val s0 = state
                    // The assistant restarting under a loaded page reloads it: cover it and say so, rather than blink.
                    LaunchedEffect(s0 is BackendService.State.Starting) {
                        if (s0 is BackendService.State.Starting && loadedToken != null) pageReady.value = false
                    }
                    // The page loads UNDER the loading screen, which fades only on pageReady, so no half-drawn frames show.
                    val covered = !pageReady.value && s0 !is BackendService.State.Failed
                    if (!(s0 is BackendService.State.Starting && loadedToken == null)) Box(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
                        // One call for Ready and Starting: a call in each would swap the page's holder on every restart.
                        when (val s = state) {
                            is BackendService.State.Failed -> Failed(s.message, s.outOfSpace)
                            else -> key(pageGeneration.intValue) { Page(s as? BackendService.State.Ready) }
                        }
                        showQr.value?.let { done ->
                            QrScannerOverlay(
                                onScanned = { url -> showQr.value = null; done(url) },
                                onDismiss = { showQr.value = null; done(null) },
                            )
                        }
                    }
                    // Outside the padded box: the brand screen fills the whole display, behind the status and navigation bars.
                    AnimatedVisibility(visible = covered, enter = EnterTransition.None, exit = fadeOut(tween(180))) {
                        Starting(if (s0 is BackendService.State.Starting) s0.message else "Starting the assistant…")
                    }
                }
            }
        }
    }

    // A "needs you" tap arrives in onNewIntent when the app is open (single-top), else in onCreate.
    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        openSessionFrom(intent)
        nudgeShared()
    }

    /** ShareActivity brought the app forward with something waiting: tell an already-loaded page. */
    private fun nudgeShared() {
        if (com.youcoded.app.bridge.ShareInbox.hasPending()) host.shareArrived()
    }

    private fun openSessionFrom(intent: android.content.Intent?) {
        intent?.getStringExtra(com.youcoded.app.runtime.StatusNotifier.EXTRA_SESSION_ID)?.takeIf { it.isNotBlank() }?.let {
            host.openSession(it)
            // Handled: a later rotation or recreate must not replay it.
            intent.removeExtra(com.youcoded.app.runtime.StatusNotifier.EXTRA_SESSION_ID)
        }
    }

    /** The page. Kept while the backend restarts (it reconnects by itself); reloaded when the token changes. */
    @Composable
    private fun Page(ready: BackendService.State.Ready?) {
        AndroidView(modifier = Modifier.fillMaxSize(), factory = {
            // After the failure screen the kept page still sits in its old holder, and Android refuses a second parent.
            webView?.also { (it.parent as? android.view.ViewGroup)?.removeView(it) }
                ?: AppWebView.create(this, host, RuntimeInstaller(applicationContext).home, { cb ->
                    pendingFiles?.onReceiveValue(null)
                    pendingFiles = cb
                    openSystemScreen({ filePicker.launch("*/*") }) {
                        pendingFiles?.onReceiveValue(null); pendingFiles = null
                        sayNoFilePicker()
                    }
                }, ::withStorageAccess, ::replaceDeadPage).also { webView = it }
        })
        // No imePadding: resizing the WebView on every keyboard frame is very slow. The page keeps its size
        // and is told the keyboard height (hooks/useVisualViewport.ts), measured above the navigation bar.
        val density = LocalDensity.current
        // Send the keyboard's FINAL height once, as it starts to slide; the page glides there itself.
        // Per-frame updates stutter.
        @OptIn(ExperimentalLayoutApi::class)
        val ime = WindowInsets.imeAnimationTarget
        val nav = WindowInsets.navigationBars
        // The page's own bottom edge is what the message box sits on, so the keyboard's top is measured from it (the
        // navigation bar inset alone said the same on a Z Flip7, but the page's edge is the one that matters).
        val imeNow = WindowInsets.ime
        val gapPx = {
            val wv = webView
            if (wv != null && wv.isLaidOut) {
                val loc = IntArray(2).also { wv.getLocationInWindow(it) }
                wv.rootView.height - (loc[1] + wv.height)
            } else nav.getBottom(density)
        }
        LaunchedEffect(Unit) {
            snapshotFlow { ime.getBottom(density) }
                .distinctUntilChanged()
                .collect { target ->
                    val dp = (target - gapPx()).coerceAtLeast(0) / density.density
                    webView?.evaluateJavascript("window.__ycImeOffset&&window.__ycImeOffset($dp)", null)
                }
        }
        // Also send the RESTING keyboard height: Samsung announces a height and corrects it after the slide,
        // and the page must not overshoot.
        LaunchedEffect(Unit) {
            snapshotFlow { imeNow.getBottom(density) to ime.getBottom(density) }
                .filter { (now, target) -> now == target }
                .map { it.first }
                .distinctUntilChanged()
                .collect { rest ->
                    val dp = (rest - gapPx()).coerceAtLeast(0) / density.density
                    webView?.evaluateJavascript("window.__ycImeOffset&&window.__ycImeOffset($dp,true)", null)
                }
        }
        // Ask the page whether it is ready (it sets window.__ycBootReady once the app or a sign-in/trouble screen is up,
        // App.tsx / remote-gate.tsx). Polled, not a bridge message: it is one boolean read every 150 ms only while the
        // loading screen shows. Twenty seconds at most, so a page that never says so is never hidden for good.
        LaunchedEffect(ready?.token) {
            if (ready == null || pageReady.value) return@LaunchedEffect
            val started = System.currentTimeMillis()
            while (!pageReady.value) {
                delay(150)
                // The address check: after a restart the old page is still there, already "ready", until the new one loads.
                webView?.evaluateJavascript("!!window.__ycBootReady && location.search.includes('bridgeToken=${ready.token}')") { if (it == "true") pageReady.value = true }
                if (System.currentTimeMillis() - started > 20_000) pageReady.value = true
            }
        }
        LaunchedEffect(ready?.token) {
            if (ready != null && ready.token != loadedToken) {
                loadedToken = ready.token
                host.expectedToken = ready.token
                AppWebView.backendPort = ready.port // WHY: the wall's loopback address is exempt from the router only on this exact port (task 20)
                val view = webView
                if (view != null) {
                    // Saved look settings are per address: copy them from the old file:// page first. Always opens the
                    // page, even if the copy fails.
                    LegacyStorageMigration.prepare(applicationContext, view) { view.loadUrl(AppWebView.pageUrl(ready.port, ready.token)) }
                }
            }
        }
    }

    /** Android 9 (API 28) needs the storage permission to save into Downloads; later versions need none. */
    private fun withStorageAccess(then: () -> Unit) {
        if (Build.VERSION.SDK_INT > 28 || checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED) { then(); return }
        pendingDownload = then
        storagePermission.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
    }

    /** The page's process was killed (low memory) or crashed. The assistant runs on; only the page is rebuilt. */
    private fun replaceDeadPage(dead: WebView): Boolean {
        // Unhandled means Android closes the app, which beats rebuilding a page that dies on every load.
        if (!pageRebuilds.allow(android.os.SystemClock.elapsedRealtime())) return false
        (dead.parent as? android.view.ViewGroup)?.removeView(dead)
        dead.destroy()
        if (webView !== dead) return true
        webView = null
        loadedToken = null
        pageReady.value = false
        pageGeneration.intValue++
        return true
    }

    private val pageRebuilds = com.youcoded.app.runtime.RebuildLimit()

    /** The brand loading screen (ui/BrandLoading.kt). Dark status-bar icons while it shows, so they read on the lavender;
     *  the page sets its own once it loads, so the previous setting is put back when this screen goes. */
    @Composable
    private fun Starting(message: String) {
        val view = LocalView.current
        DisposableEffect(Unit) {
            val bars = WindowCompat.getInsetsController(window, view)
            val wasLight = bars.isAppearanceLightStatusBars to bars.isAppearanceLightNavigationBars
            bars.isAppearanceLightStatusBars = true
            bars.isAppearanceLightNavigationBars = true
            onDispose { bars.isAppearanceLightStatusBars = wasLight.first; bars.isAppearanceLightNavigationBars = wasLight.second }
        }
        BrandLoadingScreen(message)
    }

    /** Start failure: a plain sentence claiming no cause, details folded, Try again and Report bug. */
    @Composable
    private fun Failed(detail: String, outOfSpace: Boolean) {
        val retrying = remember { mutableStateOf(false) }
        val showDetails = remember { mutableStateOf(false) }
        // Report bug shows what the report holds, with the log lines optional, before anything public opens.
        val reporting = remember { mutableStateOf(false) }
        val includeLog = remember { mutableStateOf(true) }
        val logLines = remember(detail) { startupLogLines(detail) }
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(32.dp),
            verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text("YouCoded couldn’t start its assistant", style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
            Spacer(Modifier.height(12.dp))
            Text(
                if (outOfSpace) "Your phone is out of storage space. Free some space, then try again. Your chats and files are safe."
                else "Something went wrong while starting up. Your chats and files are safe. Trying again often fixes it; if it keeps happening, send us a report.",
                style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(16.dp))
            TextButton(onClick = { showDetails.value = !showDetails.value }) { Text(if (showDetails.value) "Hide details" else "Show details") }
            if (showDetails.value) {
                Text(detail, style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.Start)
            }
            Spacer(Modifier.height(16.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedButton(onClick = { reporting.value = !reporting.value }) { Text("Report bug") }
                Button(enabled = !retrying.value, onClick = { retrying.value = true; BackendService.start(applicationContext, restart = true) }) {
                    // WHY "Try again": every retry button in YouCoded reads exactly this (error-notices-1#EN-Q1).
                    Text(if (retrying.value) "Trying again…" else "Try again")
                }
            }
            if (reporting.value) {
                Spacer(Modifier.height(16.dp))
                Text(
                    "A report opens a public page on GitHub in your browser, where you can edit it before sending. It holds this app’s version, your Android version and your phone’s model.",
                    style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Start,
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = includeLog.value, onCheckedChange = { includeLog.value = it })
                    Text("Include the app’s log, shown below. It can contain folder and file names.", style = MaterialTheme.typography.bodyMedium)
                }
                if (includeLog.value) {
                    Text(logLines.joinToString("\n"), style = MaterialTheme.typography.bodySmall, textAlign = TextAlign.Start)
                    Spacer(Modifier.height(8.dp))
                }
                Button(onClick = { reportStartupBug(if (includeLog.value) logLines else emptyList()) }) { Text("Open report") }
            }
        }
    }

    /** The end of the backend's log, cut to what fits in a link (GitHub rejects very long ones): what a report would carry. */
    private fun startupLogLines(detail: String): List<String> {
        val dir = RuntimeInstaller(applicationContext).userData
        fun tail(name: String) = runCatching { java.io.File(dir, name).readLines() }.getOrDefault(emptyList())
        var lines = BackendLog.report(tail(BackendLog.PREVIOUS), tail(BackendLog.CURRENT)).ifEmpty { listOf(detail) }.map { it.take(400) }
        while (Uri.encode(lines.joinToString("\n")).length > 5500 && lines.size > 1) lines = lines.drop(1)
        return lines
    }

    /** Open a prefilled GitHub issue: app + Android version, and [logLines] only when the person left the tick on. */
    private fun reportStartupBug(logLines: List<String>) {
        val version = runCatching { packageManager.getPackageInfo(packageName, 0).versionName }.getOrNull() ?: "unknown"
        val body = "The assistant could not start.\n\nApp version: $version\nAndroid: ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT}), ${Build.MANUFACTURER} ${Build.MODEL}\n" +
            if (logLines.isEmpty()) "" else "\nLast lines of backend.log:\n```\n${logLines.joinToString("\n")}\n```\n"
        val url = "https://github.com/itsdestin/youcoded/issues/new?title=" + Uri.encode("Android: assistant couldn’t start") + "&body=" + Uri.encode(body)
        runCatching { startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, Uri.parse(url))) }
    }

    // --- HostJsBridge.Ui ---------------------------------------------------------------------------------

    override fun evaluate(js: String) { webView?.evaluateJavascript(js, null) }

    override fun scanQr(done: (String?) -> Unit) {
        showQr.value?.invoke(null)
        showQr.value = done
    }

    override fun ensureMicPermission(done: (Boolean?) -> Unit) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) { done(true); return }
        if (isFinishing || isDestroyed) { done(null); return }
        pendingMic?.invoke(null)
        pendingMic = done
        micPermission.launch(Manifest.permission.RECORD_AUDIO)
    }

    override fun pickFiles(done: (List<Uri>) -> Unit) {
        if (isFinishing || isDestroyed) { done(emptyList()); return }
        pendingHostPick?.invoke(emptyList())
        pendingHostPick = done
        openSystemScreen({ hostFilePicker.launch("*/*") }) {
            pendingHostPick = null
            sayNoFilePicker()
            done(emptyList())
        }
    }

    private fun sayNoFilePicker() {
        android.widget.Toast.makeText(this, "This phone has no app for choosing files.", android.widget.Toast.LENGTH_LONG).show()
    }

    override fun saveTextFile(name: String, text: String, done: (Boolean, String?) -> Unit) {
        if (isFinishing || isDestroyed) { done(false, null); return }
        pendingSave?.second?.invoke(false, null)
        pendingSave = text to done
        try {
            documentSaver.launch(name)
        } catch (e: android.content.ActivityNotFoundException) {
            pendingSave = null
            done(false, "this phone has no screen for choosing where to save a file")
        }
    }

    override fun setBackStackEmpty(empty: Boolean) { backCallback.isEnabled = !empty }

    companion object {
        /** On screen right now (Android lets a visible app open links in other apps; BackendService checks this). */
        @Volatile var visible = false
            private set
        /** The live window, so the background service can open a sign-in tab on top of it (SignInReturn). */
        @Volatile var current: MainActivity? = null
            private set
    }

    override fun onStart() { super.onStart(); visible = true; nudgeShared() }
    override fun onStop() { visible = false; super.onStop() }

    override fun onDestroy() {
        if (current === this) current = null
        if (isFinishing) { host.release(); webView?.destroy(); webView = null }
        super.onDestroy()
    }
}
