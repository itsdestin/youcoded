package com.youcoded.app.runtime

import android.app.KeyguardManager
import android.content.Context
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import com.youcoded.app.MainActivity
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * "Is the person at this phone?" for the Mesh (host call "presence", asked by desktop/src/main/mesh/presence.ts).
 * Answers one of four words: confirmed, refused, unavailable, no-device-lock. The backend decides what each means; this only asks the phone.
 *
 * WHY the platform's own BiometricPrompt and not androidx.biometric: that library is not a dependency of this app and a new one needs the
 * owner's approval. The platform class (API 28+) shows the same system window. On Android 11+ it takes "fingerprint/face OR the screen lock"
 * (setAllowedAuthenticators); on Android 10 the older setDeviceCredentialAllowed; on Android 9 there is no screen-lock option in the platform
 * prompt, so a locked Android 9 phone answers "unavailable" (a named refusal, never a quiet yes) rather than ask for a fingerprint only.
 * WHY foreground only: the system will not show the window for an app that is not on screen.
 */
object DevicePresence {
    const val CONFIRMED = "confirmed"
    const val REFUSED = "refused"
    const val UNAVAILABLE = "unavailable"
    const val NO_DEVICE_LOCK = "no-device-lock"

    /** Stop waiting a little before the backend's own 60 s host-call limit, so a walked-away prompt is answered "refused", not lost. */
    private const val WAIT_SECONDS = 50L

    /**
     * What can be said before any window is shown: no screen lock at all, app off screen, or a phone too old to ask for the screen lock.
     * Null = go ahead and ask. Pure, so a plain JVM test pins it.
     */
    fun beforeAsking(sdk: Int, deviceSecure: Boolean, appVisible: Boolean): String? = when {
        !deviceSecure -> NO_DEVICE_LOCK
        !appVisible -> UNAVAILABLE
        sdk < 29 -> UNAVAILABLE
        else -> null
    }

    /** The system prompt's terminal error, as one of the four words. Codes are BiometricPrompt.BIOMETRIC_ERROR_*. Pure. */
    fun forError(code: Int): String = when (code) {
        5, 10, 13 -> REFUSED          // CANCELED, USER_CANCELED, NEGATIVE_BUTTON: the person (or the system) closed it
        3, 7, 9 -> REFUSED            // TIMEOUT, LOCKOUT, LOCKOUT_PERMANENT: too many wrong tries; nothing was confirmed
        14 -> NO_DEVICE_LOCK          // NO_DEVICE_CREDENTIAL: the lock was removed between the check and the prompt
        else -> UNAVAILABLE           // no hardware, no enrolment, busy, update needed: we could not ask
    }

    fun confirm(context: Context, reason: String): String {
        val km = context.getSystemService(KeyguardManager::class.java) ?: return UNAVAILABLE
        beforeAsking(Build.VERSION.SDK_INT, km.isDeviceSecure, MainActivity.visible)?.let { return it }
        val result = AtomicReference<String>(UNAVAILABLE)
        val done = CountDownLatch(1)
        val cancel = CancellationSignal()
        Handler(Looper.getMainLooper()).post {
            try {
                val builder = BiometricPrompt.Builder(context)
                    .setTitle("Confirm it is you")
                    .setDescription(reason.ifBlank { "Confirm it is you." })
                if (Build.VERSION.SDK_INT >= 30) {
                    // BIOMETRIC_STRONG (0x0F) | DEVICE_CREDENTIAL (0x8000), the platform's own constants (BiometricManager.Authenticators).
                    builder.setAllowedAuthenticators(0x0F or 0x8000)
                } else {
                    @Suppress("DEPRECATION") builder.setDeviceCredentialAllowed(true)
                }
                builder.build().authenticate(cancel, context.mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(r: BiometricPrompt.AuthenticationResult?) { result.set(CONFIRMED); done.countDown() }
                    override fun onAuthenticationError(code: Int, msg: CharSequence?) { result.set(forError(code)); done.countDown() }
                    // onAuthenticationFailed (one wrong finger) is not final: the system lets the person try again.
                })
            } catch (e: Exception) {
                result.set(UNAVAILABLE); done.countDown()
            }
        }
        if (!done.await(WAIT_SECONDS, TimeUnit.SECONDS)) {
            cancel.cancel()
            return REFUSED
        }
        return result.get()
    }
}
