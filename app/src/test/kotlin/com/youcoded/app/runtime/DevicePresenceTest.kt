package com.youcoded.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Pins what the phone says about "is the person here" before and after the system window (the window itself needs a device). */
class DevicePresenceTest {
    @Test fun `a phone with no screen lock says so, whatever else is true`() {
        assertEquals("no-device-lock", DevicePresence.beforeAsking(34, deviceSecure = false, appVisible = true))
        assertEquals("no-device-lock", DevicePresence.beforeAsking(34, deviceSecure = false, appVisible = false))
    }

    @Test fun `a locked phone with the app off screen cannot be asked`() =
        assertEquals("unavailable", DevicePresence.beforeAsking(34, deviceSecure = true, appVisible = false))

    @Test fun `a locked Android 9 phone is a named refusal, never a quiet yes`() =
        assertEquals("unavailable", DevicePresence.beforeAsking(28, deviceSecure = true, appVisible = true))

    @Test fun `Android 10 and newer with a lock and the app on screen go ahead and ask`() {
        assertNull(DevicePresence.beforeAsking(29, deviceSecure = true, appVisible = true))
        assertNull(DevicePresence.beforeAsking(35, deviceSecure = true, appVisible = true))
    }

    @Test fun `closing, cancelling, a timeout or a lockout is refused`() {
        for (code in listOf(5, 10, 13, 3, 7, 9)) assertEquals("code $code", "refused", DevicePresence.forError(code))
    }

    @Test fun `a lock removed under the prompt is no-device-lock`() = assertEquals("no-device-lock", DevicePresence.forError(14))

    @Test fun `no hardware, no enrolment, busy or anything unknown is unavailable`() {
        for (code in listOf(1, 2, 4, 8, 11, 12, 15, 999)) assertEquals("code $code", "unavailable", DevicePresence.forError(code))
    }

    @Test fun `the four words are exactly what the backend reads`() {
        assertEquals(setOf("confirmed", "refused", "unavailable", "no-device-lock"),
            setOf(DevicePresence.CONFIRMED, DevicePresence.REFUSED, DevicePresence.UNAVAILABLE, DevicePresence.NO_DEVICE_LOCK))
    }
}
