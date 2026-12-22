package com.youcoded.app.runtime

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import org.json.JSONObject

// Android's speech recognition, sending the desktop's voice events (shared/voice-types.ts). Android
// owns the microphone; nothing is recorded or uploaded here.

/** The two halves of the words heard so far: solid text, and the grey tail. */
data class VoiceSplit(val committed: String, val tail: String)

/**
 * Grey/solid rule: solid through the LAST . ? or !, the rest grey; abbreviations and decimals are not
 * special. A second copy of splitAtLastSentenceEnd (shared/voice-types.ts); both tests share a table.
 */
fun splitAtLastSentenceEnd(text: String): VoiceSplit {
    var cut = -1
    for (i in text.length - 1 downTo 0) {
        val ch = text[i]
        if (ch == '.' || ch == '?' || ch == '!') { cut = i; break }
    }
    if (cut < 0) return VoiceSplit("", text.trim())
    return VoiceSplit(text.substring(0, cut + 1).trim(), text.substring(cut + 1).trim())
}

/** Print Android's error name: never invent a cause. */
fun speechRecognizerErrorName(code: Int): String = when (code) {
    SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "ERROR_NETWORK_TIMEOUT"
    SpeechRecognizer.ERROR_NETWORK -> "ERROR_NETWORK"
    SpeechRecognizer.ERROR_AUDIO -> "ERROR_AUDIO"
    SpeechRecognizer.ERROR_SERVER -> "ERROR_SERVER"
    SpeechRecognizer.ERROR_CLIENT -> "ERROR_CLIENT"
    SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "ERROR_SPEECH_TIMEOUT"
    SpeechRecognizer.ERROR_NO_MATCH -> "ERROR_NO_MATCH"
    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "ERROR_RECOGNIZER_BUSY"
    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "ERROR_INSUFFICIENT_PERMISSIONS"
    SpeechRecognizer.ERROR_TOO_MANY_REQUESTS -> "ERROR_TOO_MANY_REQUESTS"
    SpeechRecognizer.ERROR_SERVER_DISCONNECTED -> "ERROR_SERVER_DISCONNECTED"
    SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED -> "ERROR_LANGUAGE_NOT_SUPPORTED"
    SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> "ERROR_LANGUAGE_UNAVAILABLE"
    SpeechRecognizer.ERROR_CANNOT_CHECK_SUPPORT -> "ERROR_CANNOT_CHECK_SUPPORT"
    else -> "error $code"
}

/** Restates what Android documents for each code, with the raw name in brackets. */
fun voiceErrorMessage(code: Int): String {
    val plain = when (code) {
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS ->
            "Microphone permission was not granted."
        SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT ->
            "Your phone's speech recognition could not reach the network."
        SpeechRecognizer.ERROR_AUDIO ->
            "Your phone could not record from the microphone."
        SpeechRecognizer.ERROR_RECOGNIZER_BUSY ->
            "Your phone's speech recognition is busy with something else."
        SpeechRecognizer.ERROR_SERVER, SpeechRecognizer.ERROR_SERVER_DISCONNECTED ->
            "Your phone's speech recognition service returned an error."
        SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE ->
            "Your phone's speech recognition does not have this language."
        else ->
            "Your phone's speech recognition stopped."
    }
    return "$plain (${speechRecognizerErrorName(code)})"
}

/** An interface because SpeechRecognizer exists only on a real phone. */
interface SpeechEngine {
    fun startListening()
    fun stopListening()
    fun cancel()
    fun destroy()
}

/** A seam so the deadline is testable without waiting. */
interface Deadline {
    fun arm(delayMs: Long, action: () -> Unit)
    fun clear()
}

/** The real deadline: a message posted to the main thread, cancellable. */
class MainThreadDeadline : Deadline {
    private val handler = Handler(Looper.getMainLooper())
    private var pending: Runnable? = null
    override fun arm(delayMs: Long, action: () -> Unit) {
        clear()
        val r = Runnable { pending = null; action() }
        pending = r
        handler.postDelayed(r, delayMs)
    }
    override fun clear() {
        pending?.let { handler.removeCallbacks(it) }
        pending = null
    }
}

/**
 * Turns Android callbacks into the chat box's events. Main thread only: hop there before calling.
 * @param emit receives one finished event.
 * @param engineFactory builds the speech engine.
 */
class VoiceRecognizer(
    private val emit: (JSONObject) -> Unit,
    private val engineFactory: (VoiceRecognizer) -> SpeechEngine,
    private val deadline: Deadline,
) {
    private var engine: SpeechEngine? = null

    /** True between start() and the one final event that ends the turn. */
    private var listening = false

    /** The best text we have heard this turn. WHY keep it: if the engine ends the
     *  turn with "I heard nothing", the words it already showed the user are still
     *  the right thing to deliver — dropping them would look like the app ate them. */
    private var heard = ""

    /** Guards the "exactly one final per turn" half of the contract. */
    private var finalSent = false

    /** Open the microphone. Must be called on the main thread. */
    fun start() {
        if (listening) return
        listening = true
        heard = ""
        finalSent = false
        val e = engine ?: engineFactory(this).also { engine = it }
        e.startListening()
    }

    /** `final` is sent from Android's callback, so the last words are included. Main thread. */
    fun stop() {
        if (!listening) return
        engine?.stopListening()
        // A recognizer may never call back, which would leave the box on "Finishing…": keep a deadline.
        deadline.arm(STOP_DEADLINE_MS) {
            if (!finalSent) {
                deliverFinal()
                emit(JSONObject().put("type", "error").put("message", STOP_TIMEOUT_SENTENCE))
            }
        }
    }

    /** Cancel emits nothing and clears [listening], silencing late results. Main thread. */
    fun cancel() {
        if (!listening) return
        deadline.clear()
        listening = false
        finalSent = true
        heard = ""
        engine?.cancel()
    }

    /** Let go of the phone's recogniser (app shutting down). Main thread. */
    fun release() {
        deadline.clear()
        listening = false
        engine?.destroy()
        engine = null
    }

    // --- What the phone's recogniser tells us -------------------------------

    /** Words so far, still being revised — split into solid text and a grey tail. */
    fun onPartialText(text: String) {
        if (!listening) return
        heard = text
        val split = splitAtLastSentenceEnd(text)
        emit(JSONObject()
            .put("type", "partial")
            .put("committed", split.committed)
            .put("tail", split.tail))
    }

    /** The finished utterance. */
    fun onFinalText(text: String) {
        if (!listening) return
        if (text.isNotEmpty()) heard = text
        deliverFinal()
    }

    /** Android reports about -2..10 dB; the UI wants 0..1. */
    fun onLevel(rmsDb: Float) {
        if (!listening) return
        val value = ((rmsDb + 2f) / 12f).coerceIn(0f, 1f)
        emit(JSONObject().put("type", "level").put("value", value.toDouble()))
    }

    /**
     * Hearing nothing ends with a normal final; other errors send an error AND a final, or the box never
     * returns to idle.
     */
    fun onEngineError(code: Int) {
        if (!listening) return
        if (code == SpeechRecognizer.ERROR_NO_MATCH || code == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
            deliverFinal()
            return
        }
        // FINAL FIRST: the composer goes idle on error and drops any later final.
        deliverFinal()
        emit(JSONObject().put("type", "error").put("message", voiceErrorMessage(code)))
    }

    private fun deliverFinal() {
        if (finalSent) return
        deadline.clear()
        finalSent = true
        listening = false
        emit(JSONObject().put("type", "final").put("text", heard.trim()))
    }

    companion object {
        /** Same as desktop's STOP_DEADLINE_MS. */
        const val STOP_DEADLINE_MS = 20_000L

        /** Said only when the phone's recogniser genuinely stopped answering — never
         *  guessed at a cause we did not observe. */
        const val STOP_TIMEOUT_SENTENCE =
            "Your phone's speech recognition stopped responding. Anything it had already heard is in the box."

        /** The real thing: a [VoiceRecognizer] driving Android's own speech service. */
        fun create(context: Context, emit: (JSONObject) -> Unit): VoiceRecognizer =
            VoiceRecognizer(emit, { recognizer -> AndroidSpeechEngine(context, recognizer) }, MainThreadDeadline())
    }
}

/** EXTRA_PARTIAL_RESULTS is what makes words appear while speaking. */
private class AndroidSpeechEngine(
    context: Context,
    recognizer: VoiceRecognizer,
) : SpeechEngine {
    private val speech: SpeechRecognizer = SpeechRecognizer.createSpeechRecognizer(context)

    private val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
        putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
    }

    init {
        speech.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) {}
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) = recognizer.onLevel(rmsdB)
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onError(error: Int) = recognizer.onEngineError(error)
            override fun onResults(results: Bundle?) = recognizer.onFinalText(topHypothesis(results))
            override fun onPartialResults(partialResults: Bundle?) =
                recognizer.onPartialText(topHypothesis(partialResults))
            override fun onEvent(eventType: Int, params: Bundle?) {}
        })
    }

    /** Android returns a ranked list of guesses; the first one is the best guess. */
    private fun topHypothesis(bundle: Bundle?): String =
        bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()

    override fun startListening() { speech.startListening(intent) }
    override fun stopListening() { speech.stopListening() }
    override fun cancel() { speech.cancel() }
    override fun destroy() { speech.destroy() }
}
