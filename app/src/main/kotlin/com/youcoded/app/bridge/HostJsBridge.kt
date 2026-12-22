package com.youcoded.app.bridge

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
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
        fun scanQr(done: (String?) -> Unit)
        /** Ask for the microphone if needed; call [done] with whether it may be used (null: nobody could ask). */
        fun ensureMicPermission(done: (Boolean?) -> Unit)
        /** Show the system file picker (several files, any type); call [done] with the chosen content URIs (empty: cancelled). */
        fun pickFiles(done: (List<android.net.Uri>) -> Unit)
        /** Show the system "save as" box and write [text] there; [done] gets whether it was saved, or why it could not be. */
        fun saveTextFile(name: String, text: String, done: (saved: Boolean, error: String?) -> Unit)
        /** Whether the page has an overlay open (the back button closes it) or not (back leaves the app). */
        fun setBackStackEmpty(empty: Boolean)
    }

    /** This run's page token: Android hands this object to every frame, so calls without it are ignored. */
    @Volatile var expectedToken: String = ""

    private val main = Handler(Looper.getMainLooper())
    private val io = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var voice: VoiceRecognizer? = null
    private var micDenied = false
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
            "android:scan-qr" -> main.post { ui.scanQr { url -> reply(id, JSONObject().put("url", url ?: JSONObject.NULL)) } }
            // The headless backend has no file dialog, so the app picks and copies files where it can read them.
            "android:pick-files" -> main.post {
                ui.pickFiles { uris ->
                    io.launch {
                        // Clear old copies first; then each file succeeds or fails alone, and every one left out is named.
                        AttachmentStore.sweep(java.io.File(context.filesDir, "tmp/attachments"))
                        // WHY: copyAll turns any provider failure into a refusal, so the app never crashes
                        // here and the reply below is always sent.
                        val result = AttachmentStore.copyAll(uris) { copyForBackend(it) }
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
                            micDenied = false
                            (voice ?: VoiceRecognizer.create(context) { event -> push("voice:event", event) }.also { voice = it }).start()
                            reply(id, JSONObject().put("ok", true))
                        }
                        // The composer reads a pushed error to return to idle (a reply alone looks like success).
                        false -> {
                            micDenied = true
                            val msg = "Microphone permission was not granted."
                            push("voice:event", JSONObject().put("type", "readiness").put("readiness", voiceReadiness()))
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

    /** An alert was tapped: remember the session and nudge the page (which may not be loaded yet, hence the memory). */
    fun openSession(sessionId: String) {
        pendingSession = sessionId
        push("system:open-session", JSONObject())
    }

    /** A hardware back press, for the page's overlay stack. */
    fun pressBack() = push("system:back", JSONObject())

    fun release() { main.post { voice?.release(); voice = null }; phoneVoice?.release(); phoneVoice = null }

    private fun voiceReadiness(): JSONObject = when {
        !android.speech.SpeechRecognizer.isRecognitionAvailable(context) ->
            JSONObject().put("state", "unavailable").put("reason", "This phone has no speech recognition service installed.")
        micDenied && context.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED ->
            JSONObject().put("state", "unavailable").put("reason", "Microphone permission was not granted.")
        else -> JSONObject().put("state", "ready").put("engine", "your phone's speech recognition")
    }

    /**
     * Copies a content:// pick to a file the backend can open. Throws with a sentence to show: returning
     * nothing would look like a cancel.
     */
    private fun copyForBackend(uri: android.net.Uri): String {
        val resolver = context.contentResolver
        // WHY runCatching: the lookup throws when the file's app withdrew access; falling back to the link's own name
        // lets the existing "could not open/copy <name>" sentences below name the file instead of crashing.
        val displayName = runCatching {
            resolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                if (it.moveToFirst()) it.getString(0) else null
            }
        }.getOrNull() ?: uri.lastPathSegment ?: "attachment"
        // AttachmentStore.safeName keeps non-Latin letters and drops unsafe characters.
        val name = AttachmentStore.safeName(displayName)
        val root = java.io.File(context.filesDir, "tmp/attachments")
        val input = runCatching { resolver.openInputStream(uri) }.getOrNull()
            ?: throw AttachmentStore.Refused("The phone could not open $name, so it was not attached.")
        return try {
            AttachmentStore.save(root, name, input).path
        } catch (e: AttachmentStore.Refused) {
            throw e
        } catch (e: Exception) {
            // The cause is unknown here (storage full, the file's app withdrew access…), so the sentence does not guess.
            throw AttachmentStore.Refused("The phone could not copy $name, so it was not attached.")
        }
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
        val json = when (value) { null -> "null"; is JSONObject, is JSONArray -> value.toString(); else -> JSONObject.wrap(value).toString() }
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

        private const val DEVICES = "paired_devices"
        /** Every type [invoke] answers. Pinned against the shim by desktop/tests/android-host-channels.test.ts. */
        val TYPES = listOf(
            "android:get-about", "android:get-paired-devices",
            "android:save-paired-device", "android:remove-paired-device", "android:scan-qr", "android:pick-files", "android:save-text-file",
            "android:tailscale-status", "android:open-tailscale",
            "android:take-pending-session", "system:notify-stack-state", "voice:status", "voice:download", "voice:start", "voice:stop", "voice:cancel", "recording:ensure-mic",
            "speech:status", "speech:speak", "speech:stop",
        )
    }
}
