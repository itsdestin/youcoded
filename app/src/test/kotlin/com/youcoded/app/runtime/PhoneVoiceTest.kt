package com.youcoded.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Which sentence a report means, when a reading is over, and long sentences. */
class PhoneVoiceTest {
    @Test fun `an utterance id carries the reading, its generation, the sentence and the part`() {
        assertEquals("r_ab12:4:3:0", PhoneVoiceIds.make("r_ab12", 4, 3, 0))
        assertEquals(PhoneVoiceIds.Parsed("r_ab12", 4, 3, 0), PhoneVoiceIds.parse("r_ab12:4:3:0"))
    }

    @Test fun `a reading id may itself contain colons`() {
        assertEquals(PhoneVoiceIds.Parsed("a:b", 1, 7, 2), PhoneVoiceIds.parse(PhoneVoiceIds.make("a:b", 1, 7, 2)))
    }

    @Test fun `an id that is not ours parses to nothing`() {
        assertNull(PhoneVoiceIds.parse("nonsense"))
        assertNull(PhoneVoiceIds.parse("r1:x:1:0"))
    }

    @Test fun `only the last utterance of the reading ends it`() {
        val last = PhoneVoiceIds.make("r1", 1, 2, 0)
        val reading = PhoneReading("r1", 1, last)
        assertEquals(PhoneVoiceEvent.Sentence(0), reading.onStart(PhoneVoiceIds.make("r1", 1, 0, 0)))
        assertEquals(PhoneVoiceEvent.None, reading.onDone(PhoneVoiceIds.make("r1", 1, 1, 0)))
        assertEquals(PhoneVoiceEvent.Done, reading.onDone(last))
    }

    @Test fun `the later parts of a long sentence do not announce the sentence again`() {
        val reading = PhoneReading("r1", 1, PhoneVoiceIds.make("r1", 1, 1, 1))
        assertEquals(PhoneVoiceEvent.Sentence(1), reading.onStart(PhoneVoiceIds.make("r1", 1, 1, 0)))
        assertEquals(PhoneVoiceEvent.None, reading.onStart(PhoneVoiceIds.make("r1", 1, 1, 1)))
    }

    @Test fun `a report from an older reading or an older start of the same reading is ignored`() {
        val reading = PhoneReading("r2", 2, PhoneVoiceIds.make("r2", 2, 1, 0))
        assertEquals(PhoneVoiceEvent.None, reading.onStart(PhoneVoiceIds.make("r1", 2, 0, 0)))
        // a late "done" from the reading this one replaced (same id, earlier generation) must not end the new one
        assertEquals(PhoneVoiceEvent.None, reading.onDone(PhoneVoiceIds.make("r2", 1, 1, 0)))
    }

    @Test fun `an error says what the phone said`() {
        val reading = PhoneReading("r1", 1, PhoneVoiceIds.make("r1", 1, 1, 0))
        val e = reading.onError(PhoneVoiceIds.make("r1", 1, 0, 0), "The phone's voice stopped (code -1).")
        assertTrue(e is PhoneVoiceEvent.Error && e.message == "The phone's voice stopped (code -1).")
    }

    @Test fun `a stopped reading reports nothing further`() {
        val reading = PhoneReading("r1", 1, PhoneVoiceIds.make("r1", 1, 1, 0))
        reading.stop()
        assertEquals(PhoneVoiceEvent.None, reading.onStart(PhoneVoiceIds.make("r1", 1, 0, 0)))
        assertEquals(PhoneVoiceEvent.None, reading.onDone(PhoneVoiceIds.make("r1", 1, 1, 0)))
    }

    @Test fun `a sentence longer than the engine accepts is cut at spaces into parts that fit`() {
        val text = (1..40).joinToString(" ") { "word$it" }
        val parts = splitForSpeech(text, 50)
        assertTrue(parts.size > 1)
        assertTrue(parts.all { it.length <= 50 })
        assertEquals(text, parts.joinToString(" "))
    }

    @Test fun `a word with no spaces longer than the limit is cut hard rather than dropped`() {
        val parts = splitForSpeech("x".repeat(25), 10)
        assertEquals(listOf(10, 10, 5), parts.map { it.length })
    }

    @Test fun `a short sentence is one part`() {
        assertEquals(listOf("Hello there."), splitForSpeech("Hello there.", 4000))
    }

    // The device-voice host contract (docs/android-runtime.md): the voices the phone lists, and the event words the page listens for.
    @Test fun `the voice list is sorted by language then name, has no repeats, and carries the id the page sends back`() {
        val out = deviceVoiceChoices(listOf(
            RawVoice("en-gb-x-rjs-local", "English (United Kingdom)", "en-GB"),
            RawVoice("en-us-x-tpd-local", "English (United States)", "en-US"),
            RawVoice("en-gb-x-rjs-local", "English (United Kingdom)", "en-GB"),
            RawVoice("de-de-x-nfh-local", "German (Germany)", "de-DE"),
        ))
        // sorted by the language name the person reads (English before German), not by its code
        assertEquals(listOf("en-gb-x-rjs-local", "en-us-x-tpd-local", "de-de-x-nfh-local"), out.map { it.id })
        assertEquals("English (United Kingdom) (en-gb-x-rjs-local)", out[0].name)
        assertEquals("en-GB", out[0].lang)
    }

    @Test fun `a very long voice list is cut at a hundred so the answer stays small`() {
        val many = (1..300).map { RawVoice("v$it", "Language", "xx") }
        assertEquals(100, deviceVoiceChoices(many).size)
    }

    // A reading with no chosen voice (or one the phone no longer has) must use the engine's default, not whatever the last reading left set.
    @Test fun `no chosen voice, or one the phone lost, means go back to the default voice`() {
        assertEquals(VoicePick.Use("a"), voiceToUse(listOf("a", "b"), "a"))
        assertEquals(VoicePick.Default, voiceToUse(listOf("a", "b"), null))
        assertEquals(VoicePick.Default, voiceToUse(listOf("a", "b"), ""))
        assertEquals(VoicePick.Default, voiceToUse(listOf("a", "b"), "gone"))
    }

    @Test fun `events use the device words the page listens for`() {
        assertEquals("device-sentence", PhoneVoiceEvent.Sentence(0).wireType())
        assertEquals("device-done", PhoneVoiceEvent.Done.wireType())
        assertEquals("device-error", PhoneVoiceEvent.Error("x").wireType())
        assertNull(PhoneVoiceEvent.None.wireType())
    }

    @Test fun `a speaking engine that failed to start is tried again on the next call, and the old one is let go`() {
        val made = mutableListOf<String>()
        val gone = mutableListOf<String>()
        var started: (Boolean) -> Unit = {}
        val gate = EngineGate({ cb -> started = cb; "e${made.size}".also { made.add(it) } }, { e: String -> gone.add(e) })
        val got = mutableListOf<String?>()
        gate.whenReady { got.add(it) }
        started(false)
        gate.whenReady { got.add(it) }
        started(true)
        gate.whenReady { got.add(it) }
        assertEquals(listOf(null, "e1", "e1"), got)
        assertEquals(listOf("e0"), gone)
    }

    @Test fun `an engine that reports failure before it is even handed back still answers its caller`() {
        var tries = 0
        val gate = EngineGate({ cb -> tries++; cb(tries > 1); "e$tries" }, { _: String -> })
        val got = mutableListOf<String?>()
        gate.whenReady { got.add(it) }
        gate.whenReady { got.add(it) }
        assertEquals(listOf(null, "e2"), got)
    }
}

