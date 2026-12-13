package com.youcoded.app.runtime

import android.content.Context
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import org.json.JSONObject
import java.util.Locale

// Read aloud on the phone (card 267 task 9, owner's answer 2026-12-13: "the phone's own voice"): Android's TextToSpeech, offline, nothing to
// download. The page sends the sentences; we queue one utterance each and tell the page which sentence is being spoken and when it is over.
// The event shapes are the contract in desktop/src/shared/tts-types.ts (PhoneTtsEvent).

/** Utterance ids are "<reading>:<sentence>"; a reading id may contain colons, so the sentence is whatever follows the LAST one. */
object PhoneVoiceIds {
    data class Parsed(val readId: String, val sentence: Int)
    fun make(readId: String, sentence: Int) = "$readId:$sentence"
    fun parse(id: String?): Parsed? {
        if (id == null) return null
        val at = id.lastIndexOf(':')
        if (at <= 0) return null
        val n = id.substring(at + 1).toIntOrNull() ?: return null
        return Parsed(id.substring(0, at), n)
    }
}

sealed class PhoneVoiceEvent {
    object None : PhoneVoiceEvent()
    data class Sentence(val index: Int) : PhoneVoiceEvent()
    object Done : PhoneVoiceEvent()
    data class Error(val message: String) : PhoneVoiceEvent()
}

/** One reading's bookkeeping, pure so it is tested without a phone. Reports from any other reading, or after Stop, mean nothing. */
class PhoneReading(val readId: String, private val sentenceCount: Int, @Suppress("unused") val from: Int) {
    @Volatile private var stopped = false
    fun stop() { stopped = true }
    private fun mine(id: String?): PhoneVoiceIds.Parsed? =
        PhoneVoiceIds.parse(id)?.takeIf { !stopped && it.readId == readId }
    fun onStart(id: String?): PhoneVoiceEvent = mine(id)?.let { PhoneVoiceEvent.Sentence(it.sentence) } ?: PhoneVoiceEvent.None
    fun onDone(id: String?): PhoneVoiceEvent = mine(id)?.let { if (it.sentence >= sentenceCount - 1) PhoneVoiceEvent.Done else PhoneVoiceEvent.None } ?: PhoneVoiceEvent.None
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

    fun speak(readId: String, sentences: List<String>, from: Int, done: (String?) -> Unit) = whenReady {
        val e = tts
        if (failed || e == null) { done("This phone has no text-to-speech engine installed."); return@whenReady }
        reading?.stop()
        e.stop()
        val r = PhoneReading(readId, sentences.size, from)
        reading = r
        e.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String?) = emit(r.onStart(id), readId)
            override fun onDone(id: String?) = emit(r.onDone(id), readId)
            @Deprecated("Deprecated in Java") override fun onError(id: String?) = emit(r.onError(id, "The phone's voice stopped."), readId)
            override fun onError(id: String?, code: Int) = emit(r.onError(id, "The phone's voice stopped (code $code)."), readId)
        })
        for (i in from until sentences.size) {
            val mode = if (i == from) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
            if (e.speak(sentences[i], mode, null, PhoneVoiceIds.make(readId, i)) != TextToSpeech.SUCCESS) {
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
