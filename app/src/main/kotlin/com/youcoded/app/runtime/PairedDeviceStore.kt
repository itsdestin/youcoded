package com.youcoded.app.runtime

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKeys
import org.json.JSONArray
import org.json.JSONObject

/**
 * The computers this phone has paired with, kept in encrypted preferences as a
 * JSON array of `{ name, host, port, password }`.
 *
 * WHY its own object: HostJsBridge writes the list (the bridge's
 * android:*-paired-device channels), and AppWebView now reads it too. The
 * Android app downloads a `/download/<token>` link only when it comes from a
 * computer the phone paired with (T8 review, finding 1: "any http(s) host" let
 * a link in the chat, or a previewed HTML page, save a stranger's file into
 * Downloads). One definition keeps the two from drifting apart.
 */
object PairedDeviceStore {
    private const val ENCRYPTED_PREFS = "remote_devices_encrypted"
    private const val LEGACY_PREFS = "remote_devices"
    private const val KEY = "paired_devices"
    private const val DEFAULT_PORT = 9900
    // WHY: the plain store also holds old entries from earlier app versions (and ones removed since), so it can't be
    // merged wholesale into the encrypted list. Instead, while the keystore is down, each save/remove is also logged
    // here, and only that log is replayed once the encrypted store works again.
    private const val PENDING_KEY = "pending_ops"

    /**
     * Built once and kept. WHY (T8 re-review, finding 4): rebuilding it means a
     * keystore call and a key decryption, and AppWebView asks from the main
     * thread for every download-shaped link; two threads building it at once is
     * also a known EncryptedSharedPreferences hazard, hence the lock.
     */
    @Volatile private var encrypted: SharedPreferences? = null

    /**
     * The encrypted store, or the legacy plain one when the keystore is
     * unavailable — the fallback this app has always used. Only a
     * successfully built encrypted store is kept, so a transient keystore failure
     * is retried next time rather than remembered.
     */
    fun prefs(context: Context): SharedPreferences {
        encrypted?.let { return it }
        val app = context.applicationContext
        return try {
            encryptedOrThrow(app)
        } catch (e: Exception) {
            android.util.Log.w("PairedDeviceStore", "EncryptedSharedPreferences unavailable, using fallback: ${e.message}")
            app.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE)
        }
    }

    /** The plain fallback file prefs() uses when the encrypted store cannot be built (SecretKeyStore reads it for the old secret). */
    fun plainFallback(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE)

    /**
     * The encrypted store, or an exception: NO fallback. WHY (2026-12-04 review B1): the secret migration must tell "the old store
     * holds no secret" apart from "the old store could not be opened", which prefs() hides by quietly returning the plain file.
     */
    fun encryptedOrThrow(context: Context): SharedPreferences {
        encrypted?.let { return it }
        val app = context.applicationContext
        return synchronized(this) {
            encrypted ?: EncryptedSharedPreferences.create(
                ENCRYPTED_PREFS,
                MasterKeys.getOrCreate(MasterKeys.AES256_GCM_SPEC),
                app,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            ).also { built ->
                // WHY (merge of master's fallback log): changes saved while the keystore was down are folded in
                // the moment the encrypted store first opens, whichever caller (prefs() or the secret migration) opens it.
                replayPending(app, built)
                encrypted = built
            }
        }
    }

    /**
     * Save or remove a computer. `listJson` is the full new list; `op` describes the change.
     * WHY: with the keystore down the change goes to the plain store, and the op is logged so it can be
     * replayed into the encrypted list later (saves and removes alike) instead of being lost or undone.
     */
    fun write(context: Context, listJson: String, op: JSONObject) {
        val p = prefs(context)
        if (p === encrypted) {
            p.edit().putString(KEY, listJson).apply()
        } else {
            p.edit().putString(KEY, listJson).putString(PENDING_KEY, appendOp(p.getString(PENDING_KEY, null), op)).commit()
        }
    }

    /** Fold the fallback log into the freshly built encrypted store, then drop the log. */
    private fun replayPending(app: Context, enc: SharedPreferences) {
        try {
            val legacy = app.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE)
            val pending = legacy.getString(PENDING_KEY, null) ?: return
            val merged = applyOps(enc.getString(KEY, null), pending)
            // commit (not apply) so the log is cleared only after the encrypted write really happened.
            if (enc.edit().putString(KEY, merged).commit()) legacy.edit().remove(PENDING_KEY).commit()
        } catch (e: Exception) {
            android.util.Log.w("PairedDeviceStore", "could not replay fallback changes: ${e.message}")
        }
    }

    fun appendOp(pendingJson: String?, op: JSONObject): String {
        val ops = try { JSONArray(pendingJson ?: "[]") } catch (_: Exception) { JSONArray() }
        return ops.put(op).toString()
    }

    /** Pure: replay logged ops ({type:"save",device} / {type:"remove",host,port}) in order onto a device list. */
    fun applyOps(devicesJson: String?, pendingJson: String): String {
        var list = try { JSONArray(devicesJson ?: "[]") } catch (_: Exception) { JSONArray() }
        val ops = try { JSONArray(pendingJson) } catch (_: Exception) { JSONArray() }
        fun without(host: String, port: Int): JSONArray {
            val out = JSONArray()
            for (i in 0 until list.length()) {
                val d = list.optJSONObject(i) ?: continue
                if (d.optString("host") != host || d.optInt("port", DEFAULT_PORT) != port) out.put(d)
            }
            return out
        }
        for (i in 0 until ops.length()) {
            val op = ops.optJSONObject(i) ?: continue
            if (op.optString("type") == "save") {
                val d = op.optJSONObject("device") ?: continue
                list = without(d.optString("host"), d.optInt("port", DEFAULT_PORT)).put(d)
            } else if (op.optString("type") == "remove") {
                list = without(op.optString("host"), op.optInt("port", DEFAULT_PORT))
            }
        }
        return list.toString()
    }

    /** Is host:port one of the paired computers? */
    fun isPaired(context: Context, host: String, port: Int): Boolean {
        val app = context.applicationContext
        val stored = try { prefs(app).getString(KEY, null) } catch (_: Exception) { null }
        val json = effectiveDevicesJson(stored) {
            try { app.getSharedPreferences(LEGACY_PREFS, Context.MODE_PRIVATE).getString(KEY, null) } catch (_: Exception) { null }
        }
        return matches(json, host, port)
    }

    /**
     * The list that counts: the encrypted one whenever it exists — even when it
     * is empty — and the old unencrypted one only before any encrypted list was
     * written, which is exactly when the app would migrate it. (Only changes made during a
     * keystore failure are carried over, via the pending log; see write().) WHY
     * (T8 re-review, finding 3): Remove edits only the encrypted list, so reading
     * the old list as well kept a removed computer trusted for good.
     */
    fun effectiveDevicesJson(encryptedJson: String?, legacy: () -> String?): String? =
        encryptedJson ?: legacy()

    /**
     * Pure matcher, unit-tested. Host names compare case-insensitively (a URL
     * parser may lowercase what the user typed) and an IPv6 literal's brackets
     * are not part of the host. Anything unreadable matches nothing.
     */
    fun matches(devicesJson: String?, host: String, port: Int): Boolean {
        if (devicesJson.isNullOrEmpty()) return false
        val wanted = normalizeHost(host)
        if (wanted.isEmpty()) return false
        val devices = try { JSONArray(devicesJson) } catch (_: Exception) { return false }
        for (i in 0 until devices.length()) {
            val device = devices.optJSONObject(i) ?: continue
            val stored = normalizeHost(device.optString("host", ""))
            if (stored.isNotEmpty() && stored == wanted && device.optInt("port", DEFAULT_PORT) == port) return true
        }
        return false
    }

    private fun normalizeHost(host: String): String =
        host.trim().removePrefix("[").removeSuffix("]").lowercase()
}
