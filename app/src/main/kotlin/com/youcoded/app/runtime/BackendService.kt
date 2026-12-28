package com.youcoded.app.runtime

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import com.youcoded.app.bridge.attachmentRoot
import com.youcoded.app.BuildConfig
import com.youcoded.app.MainActivity
import java.io.File
import java.security.SecureRandom
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/**
 * Runs the desktop backend headless in Node: lays out programs, starts it with this run's token, restarts
 * it with backoff, and as a foreground service keeps it alive with the screen off.
 */
class BackendService : Service() {

    sealed interface State {
        /** [percent]: how far unpacking is, null when there is nothing to unpack. */
        data class Starting(val percent: Int? = null) : State
        data object Ready : State
        data class Failed(val message: String, val outOfSpace: Boolean = false) : State
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var runJob: Job? = null
    private var process: Process? = null
    @Volatile private var generation = 0
    private var hostServer: HostSocketServer? = null
    private var wakeLock: PowerManager.WakeLock? = null
    // WHY: Mesh same-wifi discovery (desktop/src/main/mesh/direct/discovery.ts) needs this to receive multicast packets; held only while it runs.
    private var multicastLock: android.net.wifi.WifiManager.MulticastLock? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private lateinit var installer: RuntimeInstaller
    private lateinit var statusNotifier: StatusNotifier
    private val foregroundGate = ForegroundGate()
    /** Android refused this service the foreground (a restart from the background, see onCreate). */
    private var refusedForeground = false

    override fun onBind(intent: Intent?): IBinder? = null

    // The phone moved to another time zone: the running backend keeps its own copy (headless/time-zone.ts).
    private val zoneWatcher = object : android.content.BroadcastReceiver() {
        override fun onReceive(context: android.content.Context, intent: Intent) {
            hostServer?.emit("timezone", org.json.JSONObject().put("zone", java.util.TimeZone.getDefault().id))
        }
    }
    private var watchingZone = false

    override fun onCreate() {
        super.onCreate()
        installer = RuntimeInstaller(applicationContext)
        createChannel()
        statusNotifier = StatusNotifier(applicationContext) { buildNotification(it) }
        watchForeground()
        val notification = buildNotification()
        // Android may restart the service in the background, where going foreground is refused and would
        // crash in a loop: stop quietly; the next app open starts it.
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (e: Exception) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && e is android.app.ForegroundServiceStartNotAllowedException) {
                Log.w(TAG, "not allowed to run in the foreground from the background; stopping until the app is opened", e)
                refusedForeground = true
                stopSelf()
                return
            }
            throw e
        }
        watchNetwork()
        registerReceiver(zoneWatcher, android.content.IntentFilter(Intent.ACTION_TIMEZONE_CHANGED))
        watchingZone = true
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (refusedForeground) return START_NOT_STICKY // onCreate was refused the foreground and is stopping
        if (intent?.action == ACTION_RESTART || runJob?.isActive != true) {
            // Each loop owns one generation, so a Retry's old loop cannot clear the new process. Stop off the
            // main thread (it can take 3s).
            val gen = ++generation
            runJob?.cancel()
            runJob = scope.launch {
                stopBackend()
                runLoop(gen)
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        // Main thread: ask the backend to stop and move on (no waiting here); a newer generation ends any loop.
        generation++
        synchronized(this) { process?.also { process = null } }?.destroy()
        hostServer?.close()
        if (watchingZone) { unregisterReceiver(zoneWatcher); watchingZone = false }
        foregroundWatcher?.let { (application as android.app.Application).unregisterActivityLifecycleCallbacks(it); foregroundWatcher = null }
        networkCallback?.let { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) }
        setKeepAwake(false)
        // WHY: a held multicast lock outlives the service otherwise and keeps the wifi radio in its costly listening mode
        setMulticastLock(false)
        scope.cancel()
        _state.value = State.Starting()
        super.onDestroy()
    }

    /**
     * Restart with backoff. A backend that never became ready stops at Failed until Retry, or the Retry
     * screen would never show.
     */
    private suspend fun runLoop(gen: Int) {
        // The first restart is immediate; one that keeps failing backs off, so it cannot drain the battery.
        var pauseMs = 0L
        while (gen == generation) {
            val becameReady: Boolean
            try {
                if (!installer.isCurrent()) installer.install { _state.value = State.Starting(it) }
                writeResolvConf()
                val started = System.currentTimeMillis()
                becameReady = runBackendOnce(gen)
                if (System.currentTimeMillis() - started > 60_000) pauseMs = 0L
            } catch (e: Exception) {
                Log.e(TAG, "backend failed to start", e)
                val full = RuntimeInstaller.isOutOfSpace(e, installer.files.usableSpace)
                // A half-unpacked copy is no use and holds the room the next try needs.
                if (full) installer.discardPartialInstall()
                if (gen == generation) _state.value = State.Failed(e.message ?: "The assistant could not start.", full)
                return
            }
            if (gen != generation) return
            if (!becameReady) return // Failed is on screen; Retry starts a new generation
            _state.value = State.Starting()
            delay(pauseMs)
            pauseMs = (pauseMs * 2).coerceIn(1_000L, 30_000L)
        }
    }

    @android.annotation.SuppressLint("HardwareIds") // the analytics identity; hashed before it leaves the phone
    private fun androidId(): String =
        runCatching { android.provider.Settings.Secure.getString(contentResolver, android.provider.Settings.Secure.ANDROID_ID) }
            .getOrNull().orEmpty()

    /** One run of the backend. True when it became ready before it exited. */
    private fun runBackendOnce(gen: Int): Boolean {
        _state.value = State.Starting()
        // WHY: a new backend process assumes the app is off screen; forget what the old one was told so the first
        // status call resends "on screen" (otherwise finished sessions stay counted as done until the app is left and reopened).
        foregroundGate.reset()
        val port = BuildConfig.BRIDGE_PORT
        val token = pageToken
        val hostName = "youcoded-host-${packageName}"
        if (hostServer == null) hostServer = HostSocketServer(hostName, ::handleHostCall).also { it.start() }

        val env = installer.environment(mapOf(
            "YOUCODED_HEADLESS_PORT" to port.toString(),
            // The token and the secrets key go on stdin, never in the environment (headless-main.ts readSecrets — why).
            "YOUCODED_SECRETS_ON_STDIN" to "1",
            "YOUCODED_HOST_SOCKET" to "@$hostName",
            "YOUCODED_APP_VERSION" to appVersion(),
            // The same phone ID as 1.3.0, so a reinstall is not counted twice. headless-boot.ts removes it from
            // the environment after reading.
            "YOUCODED_ANDROID_ID" to androidId(),
            // Where picked files are copied, so their cards can show the picture (attachment-read.ts).
            "YOUCODED_ATTACHMENTS_DIR" to attachmentRoot(this).path,
        ) + MeshTrial.environment(installer.userData))
        // WHY before the process starts (review A1): a secret-store problem must never leave a half-started backend; open() never throws.
        val opened = SecretKeyStore.open(applicationContext)
        val launchedAt = System.currentTimeMillis() // logged when ready: how long "Starting the assistant…" stays up
        val pb = ProcessBuilder(File(installer.bin, "node").path, "dist/main/headless/headless-main.js")
            .directory(installer.backend)
            .redirectErrorStream(true)
        pb.environment().clear()
        pb.environment().putAll(env)
        val p = pb.start()
        p.outputStream.use { stdin ->
            // WHY keyStore travels with the key: the backend must know whether the Android Keystore really holds it, and whether it was lost
            // (SecretVault.kt). When the Keystore is unusable the backend gets the old secret with word basic_text (Mesh refuses, saved keys keep working).
            val secrets = org.json.JSONObject().put("token", token).put("keyStore", opened.storeWord)
            opened.keyHex?.let { secrets.put("key", it) }
            stdin.write((secrets.toString() + "\n").toByteArray())
        }
        synchronized(this) {
            if (gen != generation) { p.destroyForcibly(); return false }
            process = p
        }
        var ready = false
        val log = BackendLog.rotate(installer.userData)
        p.inputStream.bufferedReader().use { reader ->
            BackendLog.pump(reader, { log.bufferedWriter() }) { line ->
                if (line.startsWith("YOUCODED_HEADLESS_READY") && gen == generation) {
                    ready = true
                    Log.i(TAG, "backend ready in ${System.currentTimeMillis() - launchedAt} ms")
                    _state.value = State.Ready
                    scope.launch { installer.removeLeftovers() }
                }
            }
        }
        val code = p.waitFor()
        synchronized(this) { if (process === p) process = null }
        Log.w(TAG, "backend exited with $code")
        // WHY: the backend holds the "keep awake" request in memory and was the only one who could send false.
        // If it died mid-reply nobody would release the lock (a restarted backend starts with nothing on), so the
        // phone stayed awake up to 4 hours with no work running. Releasing here is harmless if none was held.
        setKeepAwake(false)
        // WHY too: same reason as above, the backend that took the multicast lock is the only one that could give it back
        setMulticastLock(false)
        if (gen == generation && !ready) _state.value = State.Failed(lastLines(log), RuntimeInstaller.isOutOfSpace(null, installer.files.usableSpace))
        return ready
    }

    /** Stop the running backend, if any. Blocking (up to 3 s): never call on the main thread. */
    private fun stopBackend() {
        val p = synchronized(this) { process.also { process = null } } ?: return
        p.destroy()
        if (!p.waitFor(3, java.util.concurrent.TimeUnit.SECONDS)) p.destroyForcibly()
    }

    /** What the backend asks of the phone (headless/host-bridge.ts). Runs off the main thread. */
    private fun handleHostCall(method: String, params: org.json.JSONObject): Any? = when (method) {
        "openExternal" -> {
            val url = params.optString("url")
            if (!url.startsWith("http://") && !url.startsWith("https://")) throw IllegalArgumentException("Only web links can be opened.")
            // Android blocks an app that is not on screen from opening another app (seen: a sign-in link from
            // `claude auth login` while the phone was locked). Then the link waits in a notification instead.
            val view = Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            // WHY: sign-in pages open inside YouCoded's own window stack so the app can come back when sign-in ends (SignInReturn).
            val screen = MainActivity.current
            if (MainActivity.visible && screen != null && SignInReturn.isSignInLink(url)) {
                Handler(Looper.getMainLooper()).post { runCatching { SignInReturn.openInTab(screen, url) }.onFailure { startActivity(view) } }
            } else if (MainActivity.visible) startActivity(view) else Notifier.showLink(applicationContext, "Open link", url, view)
            null
        }
        // Open a made file (the page sends only an id). A FOLDER is refused: Android's Files app cannot see
        // private storage.
        "openPath" -> {
            val decision = MediaOpen.decide(params.optString("path"), installer.home, installer.userData)
            // The reason travels back to the backend (media:open-file answers "could not open it"; any other caller gets this text).
            if (decision !is MediaOpen.Decision.Allowed) throw IllegalArgumentException((decision as MediaOpen.Decision.Refused).message)
            // The copy happens here, on the host-socket thread (never the main thread), so a big video does not stall the screen.
            val copy = MediaOpen.copyForViewer(decision, cacheDir, java.util.UUID.randomUUID().toString().replace("-", ""))
            val uri = androidx.core.content.FileProvider.getUriForFile(applicationContext, "$packageName.mediafiles", copy)
            val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, decision.mime)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            // Same rule as links: an app that is off screen cannot start another app, so the file waits in a notification.
            if (MainActivity.visible) startActivity(view) else Notifier.showFile(applicationContext, view)
            null
        }
        // The backend says a sign-in (Claude, ChatGPT) just finished: bring YouCoded back in front of the browser.
        "bringToFront" -> { SignInReturn.bringBack(applicationContext); null }
        "keepAwake" -> { setKeepAwake(params.optBoolean("on")); null }
        // Mesh battery exemption (desktop/src/main/mesh/battery.ts): is the app exempt, and open Android's own question.
        "batteryExemption" -> getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        "batteryExemptionRequest" -> {
            // WHY only on screen: like openExternal, Android refuses a screen opened from a hidden app; the backend then answers "could not" and the screen stays as it was
            if (!MainActivity.visible) throw IllegalStateException("The app must be on screen.")
            startActivity(Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, android.net.Uri.parse("package:$packageName")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            null
        }
        // Mesh pair-again (desktop/src/main/mesh/key-loss.ts): the backend has removed the old Mesh key file; forget the "key lost" record so the next start reports the Keystore normally.
        "acknowledgeKeyLoss" -> { SecretKeyStore.acknowledgeLoss(applicationContext); null }
        "multicastLock" -> { setMulticastLock(params.optBoolean("on")); null }
        // The phone's addresses on its wifi or cable (desktop/src/main/mesh/direct/interfaces.ts): Android refuses the backend that question.
        "networkInterfaces" -> LocalNetworks.of(getSystemService(ConnectivityManager::class.java))
        // The backend's live summary ("2 working · 1 waiting for you"): update the always-on notification and show/clear "needs you" alerts.
        "status" -> { tellForeground(); statusNotifier.show(params); null }
        "notify" -> { Notifier.show(applicationContext, params.optString("title"), params.optString("body")); null }
        else -> throw IllegalArgumentException("The phone has no '$method'.")
    }

    private fun setKeepAwake(on: Boolean) {
        if (on) {
            val wl = wakeLock ?: getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "YouCoded:backend").also { wakeLock = it }
            if (!wl.isHeld) wl.acquire(4 * 60 * 60 * 1000L) // a ceiling, so a forgotten "on" cannot drain the battery forever
        } else {
            wakeLock?.takeIf { it.isHeld }?.release()
        }
    }

    private fun setMulticastLock(on: Boolean) {
        if (on) {
            val l = multicastLock ?: applicationContext.getSystemService(android.net.wifi.WifiManager::class.java)
                .createMulticastLock("YouCoded:discovery").also { it.setReferenceCounted(false); multicastLock = it }
            if (!l.isHeld) l.acquire()
        } else {
            multicastLock?.takeIf { it.isHeld }?.release()
        }
    }

    /** musl and c-ares read usr/etc/resolv.conf (patch-musl.py, ycshim.c): keep it matched to the active network. */
    private fun writeResolvConf(lp: LinkProperties? = null) {
        val cm = getSystemService(ConnectivityManager::class.java)
        val props = lp ?: cm.activeNetwork?.let { cm.getLinkProperties(it) }
        val servers = props?.dnsServers?.mapNotNull { it.hostAddress?.substringBefore('%') }.orEmpty()
        // Public resolvers only when the network names none (rare): a lookup that fails is worse.
        val lines = (servers.ifEmpty { listOf("1.1.1.1", "8.8.8.8") }).take(3).joinToString("\n") { "nameserver $it" }
        installer.etc.mkdirs()
        File(installer.etc, "resolv.conf").writeText(lines + "\n")
    }

    private fun watchNetwork() {
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) { runCatching { writeResolvConf(lp) } }
        }
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(cb)
        networkCallback = cb
    }

    private fun appVersion(): String = runCatching {
        packageManager.getPackageInfo(packageName, 0).versionName ?: "0.0.0"
    }.getOrDefault("0.0.0")

    private fun lastLines(log: File): String = runCatching {
        log.readLines().takeLast(6).joinToString("\n").ifBlank { "The assistant stopped before it was ready." }
    }.getOrDefault("The assistant stopped before it was ready.")

    private fun createChannel() {
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "YouCoded running", NotificationManager.IMPORTANCE_LOW)
                .apply { description = "Shown while YouCoded's assistant is running" }
        )
    }

    /** WHY: the backend clears "done" only when the person looks, so it must hear when the app is on screen. Fired on every
     *  screen on/off, and once on the first status call (the backend starts out assuming off screen). */
    private fun tellForeground(v: Boolean = MainActivity.visible) {
        if (!foregroundGate.shouldSend(v)) return
        hostServer?.emit("foreground", org.json.JSONObject().put("on", v))
    }

    private fun watchForeground() {
        // Explicit values: the start callback fires before MainActivity sets `visible`. Kept so onDestroy can
        // remove it, or each restart leaves a watcher holding the dead service.
        val watcher = object : android.app.Application.ActivityLifecycleCallbacks {
            override fun onActivityStarted(a: android.app.Activity) { if (a is MainActivity) { statusNotifier.cancelNeeds(); tellForeground(true) } }
            override fun onActivityStopped(a: android.app.Activity) { if (a is MainActivity) tellForeground(false) }
            override fun onActivityCreated(a: android.app.Activity, b: android.os.Bundle?) {}
            override fun onActivityResumed(a: android.app.Activity) {}
            override fun onActivityPaused(a: android.app.Activity) {}
            override fun onActivitySaveInstanceState(a: android.app.Activity, b: android.os.Bundle) {}
            override fun onActivityDestroyed(a: android.app.Activity) {}
        }
        foregroundWatcher = watcher
        (application as android.app.Application).registerActivityLifecycleCallbacks(watcher)
    }
    private var foregroundWatcher: android.app.Application.ActivityLifecycleCallbacks? = null

    private fun buildNotification(text: String = "Your assistant is running"): Notification {
        val open = PendingIntent.getActivity(this, 0, Notifier.openApp(this), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("YouCoded")
            .setContentText(text)
            .setOnlyAlertOnce(true)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentIntent(open)
            .setOngoing(true)
            .build()
    }

    companion object {
        private const val TAG = "BackendService"
        private const val CHANNEL_ID = "backend"
        private const val NOTIFICATION_ID = 1
        const val ACTION_RESTART = "com.youcoded.app.RESTART_BACKEND"

        private val _state = MutableStateFlow<State>(State.Starting())
        val state: StateFlow<State> = _state

        /**
         * The secret the page and the backend share: one per app process, made before either exists, so the page can load
         * while the backend starts and keeps working when it restarts. Held in memory only.
         */
        val pageToken: String by lazy { randomHex(32) }

        fun start(context: Context, restart: Boolean = false) {
            val intent = Intent(context, BackendService::class.java)
            if (restart) intent.action = ACTION_RESTART
            context.startForegroundService(intent)
        }

        private fun randomHex(bytes: Int): String {
            val b = ByteArray(bytes); SecureRandom().nextBytes(b)
            return b.joinToString("") { "%02x".format(it) }
        }
    }
}
