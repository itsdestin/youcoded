package com.youcoded.app.runtime

import android.content.Context
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import org.json.JSONObject
import java.util.Locale

// Read aloud on the phone (card 267 task 9, owner's answer 2026-12-13: "the phone's own voice"): Android's TextToSpeech, offline, nothing to
// download. The page sends the sentences; we queue one utterance each and tell the page which sentence is being spoken and when it is over.
// The event shapes are the contract in desktop/src/shared/tts-types.ts (PhoneTtsEvent).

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
}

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

/** The phone's speaking voice. All calls come from HostJsBridge's worker thread; TextToSpeech is thread-safe for these calls. */
class PhoneVoice(context: Context, private val push: (JSONObject) -> Unit) {
    private val appContext = context.applicationContext
    private var tts: TextToSpeech? = null
    private var ready = false
    private var failed = false
    private var waiting = mutableListOf<() -> Unit>()
    @Volatile private var reading: PhoneReading? = null

    /** Whether the phone has a speaking voice it can use for the page's language, as {available, reason?}. */
    fun status(done: (JSONObject) -> Unit) = whenReady {
        val e = tts
        if (failed || e == null) {
            done(JSONObject().put("available", false).put("reason", "This phone has no text-to-speech engine installed."))
        } else {
            val ok = e.isLanguageAvailable(Locale.getDefault()) >= TextToSpeech.LANG_AVAILABLE
            done(JSONObject().put("available", ok).apply { if (!ok) put("reason", "This phone has no voice for its language installed.") })
        }
    }

    private var generation = 0

    fun speak(readId: String, sentences: List<String>, from: Int, done: (String?) -> Unit) = whenReady {
        val e = tts
        if (failed || e == null) { done("This phone has no text-to-speech engine installed."); return@whenReady }
        reading?.stop()
        e.stop()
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
    fun stop() { reading?.stop(); reading = null; tts?.stop() }
    fun release() { stop(); tts?.shutdown(); tts = null; ready = false }

    private fun emit(ev: PhoneVoiceEvent, readId: String) {
        val o = JSONObject().put("readId", readId)
        when (ev) {
            is PhoneVoiceEvent.Sentence -> push(o.put("type", "phone-sentence").put("sentence", ev.index))
            PhoneVoiceEvent.Done -> push(o.put("type", "phone-done"))
            is PhoneVoiceEvent.Error -> push(o.put("type", "phone-error").put("message", ev.message))
            PhoneVoiceEvent.None -> {}
        }
    }

    /** TextToSpeech starts asynchronously; calls made before it is up wait for it. */
    private fun whenReady(block: () -> Unit) {
        synchronized(this) {
            if (ready || failed) { block(); return }
            waiting.add(block)
            if (tts == null) {
                tts = TextToSpeech(appContext) { status ->
                    val run: List<() -> Unit>
                    synchronized(this) {
                        if (status == TextToSpeech.SUCCESS) ready = true else failed = true
                        run = waiting; waiting = mutableListOf()
                    }
                    run.forEach { it() }
                }
            }
        }
    }
}
