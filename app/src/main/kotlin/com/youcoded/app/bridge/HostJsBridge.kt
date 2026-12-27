package com.youcoded.app.bridge

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import com.youcoded.app.runtime.BackendService
import com.youcoded.app.runtime.ShareOut
import com.youcoded.app.runtime.RuntimeInstaller
import com.youcoded.app.runtime.DownloadSaver
import com.youcoded.app.runtime.PairedDeviceStore
import com.youcoded.app.ui.CleartextPolicy
import com.youcoded.app.runtime.PhoneVoice
import com.youcoded.app.runtime.VoiceRecognizer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * `window.YouCodedHost`: what only the phone can do for the page (saved computers, QR, voice, version,
 * back). Answers go back via __youcodedHost.reply / .event. Desktop tests pin [TYPES] to the shim.
 */
class HostJsBridge(
    private val context: Context,
    private val ui: Ui,
) {
    /** What only the screen can do. Called on the main thread. */
    interface Ui {
        /** Run JavaScript in the page (replies and pushes). */
        fun evaluate(js: String)
        /** Show the QR scanner; call [done] with the scanned text, or null when dismissed. */
        fun scanQr(kind: String?, done: (String?) -> Unit)
        /** Ask for the microphone if needed; call [done] with whether it may be used (null: nobody could ask). */
        fun ensureMicPermission(done: (Boolean?) -> Unit)
        /** Ask for leave to write into Downloads where Android needs it (9 only); call [done] with whether it may. */
        fun ensureSavePermission(done: (Boolean) -> Unit)
        /** Show the system file picker (several files, any type); call [done] with the chosen content URIs (empty: cancelled). */
        fun pickFiles(done: (List<android.net.Uri>) -> Unit)
        /** Show the system "save as" box and write [text] there; [done] gets whether it was saved, or why it could not be. */
        fun saveTextFile(name: String, text: String, done: (saved: Boolean, error: String?) -> Unit)
        /** What the backend is doing, for a page that draws before it is up (see [backendJson]). */
        fun backendState(): JSONObject
        /** Try to start the backend again after a failure. */
        fun retryBackend()
        /** Show the app's own failure screen, which holds the details and the bug report. */
        fun showStartFailure()
        /** Setup just ended: the app may now ask for what it holds back until then (notifications). */
        fun setupFinished()
        /** Whether the page has an overlay open (the back button closes it) or not (back leaves the app). */
        fun setBackStackEmpty(empty: Boolean)
    }

    /** This run's page token: Android hands this object to every frame, so calls without it are ignored. */
    @Volatile var expectedToken: String = ""

    private val main = Handler(Looper.getMainLooper())
    private val io = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var voice: VoiceRecognizer? = null
    // Android's TextToSpeech, made on first use.
    private var phoneVoice: PhoneVoice? = null
    private fun phoneVoice(): PhoneVoice = phoneVoice ?: PhoneVoice(context) { event -> push("speech:event", event) }.also { phoneVoice = it }

    @JavascriptInterface
    fun invoke(id: String, type: String, payloadJson: String, token: String) {
        // WHY a named gate (pages sharing task 20): Android hands this object to EVERY frame, including a walled Page or HTML document
        // on the wall's own loopback port. Such a frame has no way to learn the token (it is in the app page's own address, and the
        // frame is sandboxed with an opaque origin), so this check IS the guard that keeps a walled document away from the phone's calls.
        if (!tokenAccepted(expectedToken, token)) return
        val payload = runCatching { JSONObject(payloadJson) }.getOrElse { JSONObject() }
        io.launch {
            try {
                handle(id, type, payload)
            } catch (e: Exception) {
                reply(id, null, e.message ?: "The phone could not do that.")
            }
        }
    }

    private fun handle(id: String, type: String, p: JSONObject) {
        when (type) {
            "android:get-about" -> {
                val info = context.packageManager.getPackageInfo(context.packageName, 0)
                reply(id, JSONObject().put("version", info.versionName ?: "unknown").put("build", info.longVersionCode.toString()))
            }
            "android:backend-state" -> reply(id, ui.backendState())
            "android:retry-backend" -> { main.post { ui.retryBackend() }; reply(id, true) }
            "android:show-start-failure" -> { main.post { ui.showStartFailure() }; reply(id, true) }
            "android:setup-finished" -> { main.post { ui.setupFinished() }; reply(id, true) }
            "android:save-last-chat" -> { LastChat.save(context, p.getString("html")); reply(id, true) }
            "android:forget-last-chat" -> { LastChat.forget(context); reply(id, true) }
            "android:get-paired-devices" -> reply(id, JSONObject().put("devices", readDevices()))
            "android:save-paired-device" -> {
                val host = p.optString("host"); val port = p.optInt("port", 9900)
                // Only addresses that may be reached without encryption are saved; the page shows this message.
                if (!CleartextPolicy.isAllowedHost(host)) throw IllegalArgumentException(CleartextPolicy.MESSAGE)
                val kept = without(readDevices(), host, port)
                val device = JSONObject().put("name", p.optString("name", "Computer")).put("host", host).put("port", port).put("password", p.optString("password"))
                kept.put(device)
                // WHY: write() logs the change when the keystore is down so it is not lost once the encrypted store works again.
                PairedDeviceStore.write(context, kept.toString(), JSONObject().put("type", "save").put("device", device))
                reply(id, true)
            }
            "android:remove-paired-device" -> {
                val kept = without(readDevices(), p.optString("host"), p.optInt("port", 9900))
                PairedDeviceStore.write(context, kept.toString(),
                    JSONObject().put("type", "remove").put("host", p.optString("host")).put("port", p.optInt("port", 9900)))
                reply(id, true)
            }
            // The app answers because the backend's Tailscale check needs a program the phone lacks. `on` is null
            // when the phone would not say.
            "android:tailscale-status" -> reply(id, JSONObject().put("on", com.youcoded.app.ui.TailscaleProbe.isOn() ?: JSONObject.NULL))
            // The warning's button: the Tailscale app if it is installed, else its Play Store page. `opened` false: neither worked.
            "android:open-tailscale" -> {
                val flags = android.content.Intent.FLAG_ACTIVITY_NEW_TASK
                val app = context.packageManager.getLaunchIntentForPackage("com.tailscale.ipn")?.addFlags(flags)
                val store = android.content.Intent(android.content.Intent.ACTION_VIEW,
                    android.net.Uri.parse("https://play.google.com/store/apps/details?id=com.tailscale.ipn")).addFlags(flags)
                val opened = listOfNotNull(app, store).any { intent -> runCatching { context.startActivity(intent) }.isSuccess }
                reply(id, JSONObject().put("opened", opened))
            }
            // "Share" on one of the phone's own files: Android's share sheet, with a one-off copy of a checked file.
            "android:share-file" -> when (val decision = RuntimeInstaller(context).let { ShareOut.decide(p.optString("path"), it.home, it.userData) }) {
                is ShareOut.Decision.Refused -> reply(id, JSONObject().put("ok", false).put("reason", decision.message))
                is ShareOut.Decision.Allowed -> io.launch {
                    try {
                        val copy = ShareOut.copy(decision.file, context.cacheDir, java.util.UUID.randomUUID().toString())
                        val uri = androidx.core.content.FileProvider.getUriForFile(context, "${context.packageName}.mediafiles", copy)
                        val type = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(copy.extension.lowercase()) ?: "application/octet-stream"
                        val send = android.content.Intent(android.content.Intent.ACTION_SEND).setType(type)
                            .putExtra(android.content.Intent.EXTRA_STREAM, uri)
                            .addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        send.clipData = android.content.ClipData.newRawUri(copy.name, uri)
                        context.startActivity(android.content.Intent.createChooser(send, null).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK))
                        reply(id, JSONObject().put("ok", true))
                    } catch (e: Exception) {
                        android.util.Log.w("HostJsBridge", "could not share a file", e)
                        reply(id, JSONObject().put("ok", false))
                    }
                }
            }
            "android:scan-qr" -> main.post { ui.scanQr(p.optString("kind").ifEmpty { null }) { url -> reply(id, JSONObject().put("url", url ?: JSONObject.NULL)) } }
            // The headless backend has no file dialog, so the app picks and copies files where it can read them.
            "android:pick-files" -> main.post {
                ui.pickFiles { uris ->
                    io.launch {
                        // Clear old copies first; then each file succeeds or fails alone, and every one left out is named.
                        AttachmentStore.sweep(attachmentRoot(context))
                        // WHY: copyAll turns any provider failure into a refusal, so the app never crashes
                        // here and the reply below is always sent.
                        val result = AttachmentStore.copyAll(uris) { copyContentToAttachment(context, it).path }
                        val paths = JSONArray(result.paths)
                        val refused = result.refused
                        if (refused.isNotEmpty()) main.post {
                            android.widget.Toast.makeText(context, refused.joinToString("\n"), android.widget.Toast.LENGTH_LONG).show()
                        }
                        reply(id, JSONObject().put("paths", paths))
                    }
                }
            }
            // "Save as document": the page builds the words; only the app can put a file where the person chooses.
            "android:save-text-file" -> main.post {
                ui.saveTextFile(p.optString("name", "Chat.md"), p.optString("text")) { saved, error ->
                    if (error != null) reply(id, null, error) else reply(id, JSONObject().put("saved", saved))
                }
            }
            // What another app shared (ShareActivity), once. `url` lets a page connected to a computer read the bytes.
            "android:take-shared" -> {
                val taken = ShareInbox.take()
                if (taken == null) { reply(id, null); return }
                val (item, ids) = taken
                val files = JSONArray()
                item.files.forEachIndexed { i, f -> files.put(JSONObject().put("path", f.path).put("name", f.name).put("url", "/shared/${ids[i]}")) }
                reply(id, JSONObject().put("text", item.text).put("files", files).put("refused", JSONArray(item.refused)))
            }
            // Download in the app on its own (DownloadSaver). Answered once the whole file is written.
            "android:save-download" -> main.post {
                ui.ensureSavePermission { granted ->
                    io.launch {
                        try {
                            if (!granted) throw SecurityException("not allowed to write into Downloads")
                            reply(id, JSONObject().put("name", DownloadSaver.save(context, p.optString("url"))))
                        } catch (e: Exception) {
                            reply(id, null, "The phone could not save the file.")
                        }
                    }
                }
            }
            // A tapped "needs you" alert: the page asks once for the session to open (and the phone forgets it).
            "android:take-pending-session" -> {
                val sid = pendingSession; pendingSession = null
                reply(id, JSONObject().put("sessionId", sid ?: JSONObject.NULL))
            }
            "system:notify-stack-state" -> { main.post { ui.setBackStackEmpty(p.optBoolean("empty", true)) }; reply(id, null) }
            "voice:status" -> reply(id, voiceReadiness())
            // Android listens itself: nothing to download.
            "voice:download" -> reply(id, JSONObject().put("ok", true))
            "voice:start" -> main.post {
                ui.ensureMicPermission { granted ->
                    when (granted) {
                        true -> {
                            (voice ?: VoiceRecognizer.create(context) { event -> push("voice:event", event) }.also { voice = it }).start()
                            reply(id, JSONObject().put("ok", true))
                        }
                        // The composer reads a pushed error to return to idle (a reply alone looks like success).
                        false -> {
                            // Android may no longer ask after two refusals, so name the other way in.
                            val msg = "Microphone permission was not granted. You can allow it in Android's settings for YouCoded."
                            push("voice:event", JSONObject().put("type", "error").put("message", msg))
                            reply(id, JSONObject().put("ok", false).put("error", msg))
                        }
                        null -> {
                            val msg = "The YouCoded window is not open, so the microphone permission could not be requested."
                            push("voice:event", JSONObject().put("type", "error").put("message", msg))
                            reply(id, JSONObject().put("ok", false).put("error", msg))
                        }
                    }
                }
            }
            // Recordings need only the microphone permission; the page records.
            "recording:ensure-mic" -> main.post { ui.ensureMicPermission { granted -> reply(id, JSONObject().put("granted", granted == true)) } }
            "voice:stop" -> { main.post { voice?.stop() }; reply(id, JSONObject().put("ok", true)) }
            "voice:cancel" -> { main.post { voice?.cancel() }; reply(id, JSONObject().put("ok", true)) }
            // Read aloud: the platform-neutral speech:* contract (docs/android-runtime.md), shared with iOS.
            "speech:status" -> phoneVoice().status { reply(id, it) }
            "speech:speak" -> {
                val list = p.optJSONArray("sentences") ?: JSONArray()
                val sentences = (0 until list.length()).map { list.optString(it) }
                phoneVoice().speak(p.optString("readId"), sentences, p.optInt("from", 0), (if (p.isNull("voice")) null else p.optString("voice").ifEmpty { null }), p.optDouble("rate", 1.0).toFloat()) { error -> if (error == null) reply(id, JSONObject().put("ok", true)) else reply(id, null, error) }
            }
            "speech:stop" -> { phoneVoice().stop(); reply(id, JSONObject().put("ok", true)) }
            else -> reply(id, null, "The phone has no '$type'.")
        }
    }

    /** Session whose "needs you" alert was tapped, until the page collects it. */
    @Volatile private var pendingSession: String? = null

    /** A tapped alert opens its own chat, so the last one is not drawn first. */
    fun hasPendingSession(): Boolean = pendingSession != null

    /** An alert was tapped: remember the session and nudge the page (which may not be loaded yet, hence the memory). */
    fun openSession(sessionId: String) {
        pendingSession = sessionId
        push("system:open-session", JSONObject())
    }

    /** Something was shared into the app while the page is up; it asks for it. A page not loaded yet asks by itself. */
    fun shareArrived() = push("system:share", JSONObject())

    /** The backend's state changed. A page not loaded yet asks by itself (android:backend-state). */
    fun backendChanged(state: JSONObject) = push("system:backend", state)

    /** A hardware back press, for the page's overlay stack. */
    fun pressBack() = push("system:back", JSONObject())

    fun release() { main.post { voice?.release(); voice = null }; phoneVoice?.release(); phoneVoice = null }

    private fun voiceReadiness(): JSONObject = when {
        !android.speech.SpeechRecognizer.isRecognitionAvailable(context) ->
            JSONObject().put("state", "unavailable").put("reason", "This phone has no voice typing app installed.")
        else -> JSONObject().put("state", "ready").put("engine", "your phone's speech recognition")
    }

    private fun readDevices(): JSONArray =
        runCatching { JSONArray(PairedDeviceStore.prefs(context).getString(DEVICES, "[]")) }.getOrElse { JSONArray() }

    private fun without(list: JSONArray, host: String, port: Int): JSONArray {
        val out = JSONArray()
        for (i in 0 until list.length()) {
            val d = list.optJSONObject(i) ?: continue
            if (d.optString("host") != host || d.optInt("port") != port) out.put(d)
        }
        return out
    }

    // Values reach the page as JSON text inside a JS string literal (JSONObject.quote), never as code.
    private fun reply(id: String, value: Any?, error: String? = null) {
        val json = when (value) { null -> "null"; is JSONObject, is JSONArray -> value.toString(); else -> JSONObject.wrap(value)?.toString() ?: "null" }
        val js = "window.__youcodedHost&&window.__youcodedHost.reply(${JSONObject.quote(id)},${JSONObject.quote(json)}${if (error != null) "," + JSONObject.quote(error) else ""})"
        main.post { ui.evaluate(js) }
    }

    private fun push(type: String, payload: JSONObject) {
        val js = "window.__youcodedHost&&window.__youcodedHost.event(${JSONObject.quote(type)},${JSONObject.quote(payload.toString())})"
        main.post { ui.evaluate(js) }
    }

    companion object {
        /** True only when [given] is exactly this run's non-empty token. Pure, so a unit test can pin the rule a walled frame meets. */
        fun tokenAccepted(want: String, given: String?): Boolean =
            want.isNotEmpty() && given != null && java.security.MessageDigest.isEqual(want.toByteArray(), given.toByteArray())

        /** The wire form of the backend's state (desktop renderer/phone-backend.ts reads it). */
        fun backendJson(s: BackendService.State): JSONObject = when (s) {
            is BackendService.State.Starting -> JSONObject().put("state", "starting").put("percent", s.percent ?: JSONObject.NULL)
            BackendService.State.Ready -> JSONObject().put("state", "ready")
            is BackendService.State.Failed -> JSONObject().put("state", "failed").put("outOfSpace", s.outOfSpace).put("detail", s.message)
        }

        private const val DEVICES = "paired_devices"
        /** Every type [invoke] answers. Pinned against the shim by desktop/tests/android-host-channels.test.ts. */
        val TYPES = listOf(
            "android:get-about", "android:backend-state", "android:retry-backend", "android:show-start-failure", "android:setup-finished", "android:save-last-chat", "android:forget-last-chat", "android:get-paired-devices",
            "android:save-paired-device", "android:remove-paired-device", "android:scan-qr", "android:pick-files", "android:save-text-file", "android:save-download",
            "android:tailscale-status", "android:open-tailscale", "android:share-file",
            "android:take-pending-session", "android:take-shared", "system:notify-stack-state", "voice:status", "voice:download", "voice:start", "voice:stop", "voice:cancel", "recording:ensure-mic",
            "speech:status", "speech:speak", "speech:stop",
        )
    }
}
