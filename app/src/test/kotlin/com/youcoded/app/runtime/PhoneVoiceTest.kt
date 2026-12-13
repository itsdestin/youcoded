package com.youcoded.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Read aloud's phone voice (card 267 task 9): which sentence a spoken-utterance report means, and when a reading is over. */
class PhoneVoiceTest {
    @Test fun `an utterance id carries the reading and the sentence number`() {
        assertEquals("r_ab12:3", PhoneVoiceIds.make("r_ab12", 3))
        assertEquals(PhoneVoiceIds.Parsed("r_ab12", 3), PhoneVoiceIds.parse("r_ab12:3"))
    }

    @Test fun `a reading id may itself contain colons`() {
        assertEquals(PhoneVoiceIds.Parsed("a:b", 7), PhoneVoiceIds.parse(PhoneVoiceIds.make("a:b", 7)))
    }

    @Test fun `an id that is not ours parses to nothing`() {
        assertNull(PhoneVoiceIds.parse("nonsense"))
        assertNull(PhoneVoiceIds.parse("r1:x"))
    }

    @Test fun `only the last sentence of the reading ends it`() {
        val reading = PhoneReading("r1", sentenceCount = 3, from = 0)
        assertEquals(PhoneVoiceEvent.Sentence(0), reading.onStart(PhoneVoiceIds.make("r1", 0)))
        assertEquals(PhoneVoiceEvent.None, reading.onDone(PhoneVoiceIds.make("r1", 1)))
        assertEquals(PhoneVoiceEvent.Done, reading.onDone(PhoneVoiceIds.make("r1", 2)))
    }

    @Test fun `a report from an older reading is ignored`() {
        val reading = PhoneReading("r2", sentenceCount = 2, from = 0)
        assertEquals(PhoneVoiceEvent.None, reading.onStart(PhoneVoiceIds.make("r1", 0)))
        assertEquals(PhoneVoiceEvent.None, reading.onDone(PhoneVoiceIds.make("r1", 1)))
    }

    @Test fun `an error says what the phone said`() {
        val reading = PhoneReading("r1", sentenceCount = 2, from = 0)
        val e = reading.onError(PhoneVoiceIds.make("r1", 0), "The phone's voice stopped (code -1).")
        assertTrue(e is PhoneVoiceEvent.Error && e.message == "The phone's voice stopped (code -1).")
    }

    @Test fun `a stopped reading reports nothing further`() {
        val reading = PhoneReading("r1", sentenceCount = 2, from = 0)
        reading.stop()
        assertEquals(PhoneVoiceEvent.None, reading.onStart(PhoneVoiceIds.make("r1", 0)))
        assertEquals(PhoneVoiceEvent.None, reading.onDone(PhoneVoiceIds.make("r1", 1)))
    }
}
