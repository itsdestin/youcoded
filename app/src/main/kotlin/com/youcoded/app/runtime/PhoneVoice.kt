package com.youcoded.app.runtime

import android.content.Context
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

// Read aloud with the device's own voice. The host calls and events are platform-neutral so iOS can
// answer the same ones (docs/android-runtime.md, "Device voice host contract").

/** Utterance ids are "<reading>:<generation>:<sentence>:<part>". A reading id may contain colons, so the last three numbers are read from the END.
 *  WHY a generation: a phone's engine reports "done" for an utterance AFTER it was stopped; without it, the late report from a reading that was
 *  replaced (same id, e.g. Play after Pause) ended the new one. WHY a part: an over-long sentence is spoken in several utterances. */
object PhoneVoiceIds {
    data class Parsed(val readId: String, val generation: Int, val sentence: Int, val part: Int)
    fun make(readId: String, generation: Int, sentence: Int, part: Int) = "$readId:$generation:$sentence:$part"
    fun parse(id: String?): Parsed? {
        if (id == null) return null
        val bits = id.split(':')
        if (bits.size < 4) return null
        val n = bits.takeLast(3).map { it.toIntOrNull() ?: return null }
        return Parsed(bits.dropLast(3).joinToString(":"), n[0], n[1], n[2])
    }
}

/** Cuts one sentence into parts no longer than the engine accepts (TextToSpeech.getMaxSpeechInputLength), at spaces where it can. */
fun splitForSpeech(text: String, max: Int): List<String> {
    if (text.length <= max) return listOf(text)
    val out = mutableListOf<String>()
    var rest = text
    while (rest.length > max) {
        val at = rest.lastIndexOf(' ', max)
        if (at <= 0) { out.add(rest.substring(0, max)); rest = rest.substring(max) }
        else { out.add(rest.substring(0, at)); rest = rest.substring(at + 1) }
    }
    if (rest.isNotEmpty()) out.add(rest)
    return out
}

sealed class PhoneVoiceEvent {
    object None : PhoneVoiceEvent()
    data class Sentence(val index: Int) : PhoneVoiceEvent()
    object Done : PhoneVoiceEvent()
    data class Error(val message: String) : PhoneVoiceEvent()

    /** The `type` the page expects in a speech:event push (DeviceTtsEvent), or null for an event that is not sent. */
    fun wireType(): String? = when (this) {
        is Sentence -> "device-sentence"
        Done -> "device-done"
        is Error -> "device-error"
        None -> null
    }
}

/** One voice as the engine reports it, before it is shaped for the page. */
/** Which voice a reading should use. WHY a Default case: the engine keeps the last voice set, so a reading with no choice (or a lost voice) must
 *  reset to the engine's own default, or it would speak in the previous reading's voice. */
sealed class VoicePick { data class Use(val name: String) : VoicePick(); object Default : VoicePick() }
fun voiceToUse(available: List<String>, wanted: String?): VoicePick =
    if (!wanted.isNullOrEmpty() && available.contains(wanted)) VoicePick.Use(wanted) else VoicePick.Default

data class RawVoice(val name: String, val languageName: String, val languageTag: String)
/** One voice as the page sees it (speech:status voices): `id` is what the page sends back in speech:speak. */
data class VoiceChoice(val id: String, val name: String, val lang: String)

/** The page's voice list: sorted by language then name, no repeats, at most 100 (an engine may list hundreds, and the answer crosses a bridge as text). */
fun deviceVoiceChoices(raw: List<RawVoice>): List<VoiceChoice> =
    raw.distinctBy { it.name }
        .sortedWith(compareBy({ it.languageName }, { it.name }))
        .take(100)
        .map { VoiceChoice(it.name, "${it.languageName} (${it.name})", it.languageTag) }

/** One reading's bookkeeping, pure so it is tested without a phone. Reports from any other reading or generation, or after Stop, mean nothing. */
class PhoneReading(val readId: String, val generation: Int, private val lastId: String) {
    @Volatile private var stopped = false
    fun stop() { stopped = true }
    private fun mine(id: String?): PhoneVoiceIds.Parsed? =
        PhoneVoiceIds.parse(id)?.takeIf { !stopped && it.readId == readId && it.generation == generation }
    fun onStart(id: String?): PhoneVoiceEvent = mine(id)?.let { if (it.part == 0) PhoneVoiceEvent.Sentence(it.sentence) else PhoneVoiceEvent.None } ?: PhoneVoiceEvent.None
    fun onDone(id: String?): PhoneVoiceEvent = mine(id)?.let { if (id == lastId) PhoneVoiceEvent.Done else PhoneVoiceEvent.None } ?: PhoneVoiceEvent.None
    fun onError(id: String?, message: String): PhoneVoiceEvent = mine(id)?.let { PhoneVoiceEvent.Error(message) } ?: PhoneVoiceEvent.None
}

/** An engine that starts asynchronously: calls made before it is up wait for it, and get null if it could not start.
 *  WHY a failed start is not kept: the next call lets that engine go and makes another, so one hiccup is not "no engine" until the app restarts. */
class EngineGate<E : Any>(private val create: (started: (Boolean) -> Unit) -> E, private val discard: (E) -> Unit) {
    private var engine: E? = null
    private var ready = false
    private var failed = false
    private val waiting = mutableListOf<(E?) -> Unit>()

    fun current(): E? = engine

    @Synchronized fun whenReady(block: (E?) -> Unit) {
        if (ready) { block(engine); return }
        if (failed) drop()
        waiting.add(block)
        if (engine != null) return
        engine = create { ok -> started(ok) }
        // WHY: with no engine installed the report can arrive inside create(), before there is anything to hand to the callers.
        if (ready || failed) answer()
    }

    @Synchronized fun drop() { engine?.let(discard); engine = null; ready = false; failed = false }

    @Synchronized private fun started(ok: Boolean) {
        ready = ok; failed = !ok
        if (engine != null) answer()
    }

    private fun answer() {
        val run = waiting.toList()
        waiting.clear()
        val e = if (ready) engine else null
        run.forEach { it(e) }
    }
}

/** The phone's speaking voice. All calls come from HostJsBridge's worker thread; TextToSpeech is thread-safe for these calls. */
class PhoneVoice(context: Context, private val push: (JSONObject) -> Unit) {
    private val appContext = context.applicationContext
    private val engine = EngineGate({ started -> TextToSpeech(appContext) { started(it == TextToSpeech.SUCCESS) } }, { e: TextToSpeech -> e.shutdown() })
    @Volatile private var reading: PhoneReading? = null

    /** Whether the phone has a speaking voice it can use for the page's language, as {available, reason?, voices}. */
    fun status(done: (JSONObject) -> Unit) = engine.whenReady { e ->
        if (e == null) {
            done(JSONObject().put("available", false).put("reason", "This phone has no app for reading aloud installed.").put("voices", JSONArray()))
        } else {
            val ok = e.isLanguageAvailable(Locale.getDefault()) >= TextToSpeech.LANG_AVAILABLE
            // WHY the list: the person may pick among the voices the phone has (Settings -> Read-aloud voice -> This device). An engine may refuse to list them (null).
            val voices = deviceVoiceChoices((try { e.voices } catch (_: Exception) { null } ?: emptySet()).map { RawVoice(it.name, it.locale.displayName, it.locale.toLanguageTag()) })
            done(JSONObject().put("available", ok).put("voices", JSONArray(voices.map { JSONObject().put("id", it.id).put("name", it.name).put("lang", it.lang) }))
                .apply { if (!ok) put("reason", "This phone has no voice for its language installed.") })
        }
    }

    private var generation = 0

    fun speak(readId: String, sentences: List<String>, from: Int, voiceName: String?, rate: Float, done: (String?) -> Unit) = engine.whenReady { e ->
        if (e == null) { done("This phone has no app for reading aloud installed."); return@whenReady }
        reading?.stop()
        e.stop()
        // WHY: the chosen voice if the phone still has it, else the engine's own default (a voice that was uninstalled must not stop a reading,
        // and a reading with no choice must not inherit the previous reading's voice).
        try {
            val voices = e.voices?.toList() ?: emptyList()
            when (val pick = voiceToUse(voices.map { it.name }, voiceName)) {
                is VoicePick.Use -> voices.firstOrNull { it.name == pick.name }?.let { v -> e.voice = v }
                VoicePick.Default -> e.defaultVoice?.let { d -> e.voice = d }
            }
        } catch (_: Exception) { }
        // WHY set on every reading: the engine keeps the last rate it was given, so a reading at normal speed must say 1.0 or it would run at the previous reading's speed.
        // The page bounds it to 0.5-3.0 already; the coercion here keeps a bad call from handing the engine zero or a negative.
        e.setSpeechRate(rate.coerceIn(0.1f, 4f))
        val gen = ++generation
        // Every sentence becomes one or more utterances, the longest the engine takes at once at the most.
        val max = (TextToSpeech.getMaxSpeechInputLength() - 1).coerceAtLeast(100)
        val queue = mutableListOf<Pair<String, String>>() // id to text
        for (i in from until sentences.size) {
            val parts = splitForSpeech(sentences[i], max)
            parts.forEachIndexed { k, p -> queue.add(PhoneVoiceIds.make(readId, gen, i, k) to p) }
        }
        if (queue.isEmpty()) { done("There is nothing to read."); return@whenReady }
        val r = PhoneReading(readId, gen, queue.last().first)
        reading = r
        e.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String?) = emit(r.onStart(id), readId)
            override fun onDone(id: String?) = emit(r.onDone(id), readId)
            @Deprecated("Deprecated in Java") override fun onError(id: String?) = emit(r.onError(id, "The phone's voice stopped."), readId)
            override fun onError(id: String?, code: Int) = emit(r.onError(id, "The phone's voice stopped (code $code)."), readId)
        })
        queue.forEachIndexed { n, (id, text) ->
            val mode = if (n == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
            if (e.speak(text, mode, null, id) != TextToSpeech.SUCCESS) {
                // WHY stop: the earlier sentences are already queued; leaving them would read half a message after being told it failed.
                r.stop(); reading = null; e.stop()
                done("The phone's voice would not start."); return@whenReady
            }
        }
        done(null)
    }
    fun stop() { reading?.stop(); reading = null; engine.current()?.stop() }
    fun release() { stop(); engine.drop() }

    private fun emit(ev: PhoneVoiceEvent, readId: String) {
        val type = ev.wireType() ?: return
        val o = JSONObject().put("readId", readId).put("type", type)
        when (ev) {
            is PhoneVoiceEvent.Sentence -> o.put("sentence", ev.index)
            is PhoneVoiceEvent.Error -> o.put("message", ev.message)
            else -> {}
        }
        push(o)
    }
}
