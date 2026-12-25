package com.youcoded.app.ui

import java.net.URI
import java.net.URLDecoder

/**
 * What the WebView does with a URL; downloads from a paired computer must save, never display.
 * No android.*: tests run against a stub, so java.net.URI parses.
 */
/** Same switch as desktop/src/shared/android-wall.ts (tests/wall/android-wall-flag.test.ts fails if they differ). False until the wall is proven on a device. */
const val ANDROID_WALL_PROVEN = false

enum class UrlDecision {
    /** The WebView loads it in place: the bundled page, or a dev server. */
    LOAD,
    /** Saved into Downloads through DownloadManager. */
    DOWNLOAD,
    /** Handed to another app (a browser, a mail app). */
    OPEN_EXTERNALLY,
    /** Neither loaded nor handed out: a file:// address other than the bundled page, or any link that is not a web or mail address. */
    BLOCK,
}

object WebViewUrlPolicy {
    private const val DOWNLOAD_ROUTE = "/download/"
    private const val FALLBACK_NAME = "download"
    /** The only page address that loads in place: the bundled UI served by WebViewAssetLoader (AppWebView.PAGE_ORIGIN + /assets/web/). */
    const val PAGE_ORIGIN = "https://appassets.androidplatform.net"
    private const val ASSET_PREFIX = "$PAGE_ORIGIN/assets/web/"

    /** Android caps names at 255 bytes; leave room for " (1)". */
    const val MAX_NAME_BYTES = 240

    /** An extension (dot included) longer than this is treated as part of the name. */
    private const val MAX_EXTENSION_CHARS = 33

    /** The exact path the desktop mints (remote-download.ts ROUTE): a 43-char base64url token, an optional name. */
    private val MINTED_PATH = Regex("^/download/[A-Za-z0-9_-]{43}(/[^/]*)?$")

    /** Invisible or blank characters, dropped. */
    private val INVISIBLE_FILLERS = Regex("[\\u00AD\\u034F\\u115F\\u1160\\u17B4\\u17B5\\u180B-\\u180F\\u2800\\u3164\\uFE00-\\uFE0F\\uFFA0]")

    /** Control and format characters (a right-to-left override disguises .apk) and what FAT refuses. */
    private val UNSAFE_NAME_CHARS = Regex("[\\p{Cc}\\p{Cf}\"*:<>?|]")

    /** Any run of spaces or separators becomes one space, so the real extension cannot be pushed out of sight. */
    private val SEPARATOR_RUNS = Regex("\\p{Z}+")

    private val LOCAL_DEV_HOSTS = setOf("localhost", "10.0.2.2")
    private val PLAIN_HOST = Regex("^[A-Za-z0-9._-]+$")

    /**
     * A download needs the minted shape AND a paired host: otherwise any link could save a stranger's file.
     * file: is refused: it would load as the app's page and share its storage.
     */
    fun decide(url: String, isPairedHost: (host: String, port: Int) -> Boolean, devServersInApp: Boolean = false): UrlDecision {
        val uri = parse(url)
        if (uri != null && isMintedDownload(uri, isPairedHost)) return UrlDecision.DOWNLOAD
        // file: is refused. The page's own private https name loads in place; other paths on it are refused.
        if (url.startsWith("file:")) return UrlDecision.BLOCK
        if (isBundledAsset(url)) return UrlDecision.LOAD
        if (uri?.host.equals("appassets.androidplatform.net", ignoreCase = true)) return UrlDecision.BLOCK
        // A localhost link (a server Claude Code started) would replace the app's page and reach its bridge,
        // so only debug builds keep it in place.
        if (isDevServer(uri)) return if (devServersInApp) UrlDecision.LOAD else UrlDecision.OPEN_EXTERNALLY
        // Only web and mail links leave the app; intent:, content: and the like would start other apps.
        // Matched on raw text, case-insensitive.
        return if (EXTERNAL_LINK.containsMatchIn(url)) UrlDecision.OPEN_EXTERNALLY else UrlDecision.BLOCK
    }

    /** A wall document address: http://127.0.0.1:<wall port>/w/<32 lowercase hex = the 128-bit token>, nothing else (no user, query, fragment). */
    private val WALL_PATH = Regex("^/w/[0-9a-f]{32}$")

    /**
     * True only for the app's own wall address (pages sharing task 20): the phone's own backend serves untrusted Page and HTML
     * documents from a SECOND loopback port, so each document has an origin of its own, apart from the app's page.
     * WHY a strict parse and not startsWith: "http://127.0.0.1.evil.example:9901/.." and "http://127.0.0.1@evil.example/.." both START
     * with the loopback text but are other sites. WHY one exact port: the backend's own port (and any dev server) must stay unexempt.
     */
    fun isWallUrl(url: String, wallPort: Int?): Boolean {
        if (wallPort == null) return false
        val uri = parse(url) ?: return false
        return uri.scheme == "http" && uri.rawUserInfo == null && uri.host == "127.0.0.1" && uri.port == wallPort &&
            uri.rawQuery == null && uri.rawFragment == null && WALL_PATH.matches(uri.rawPath ?: "")
    }

    /** As PHONE_DOOR_OFFSET and PHONE_DOOR_COUNT in desktop/src/main/office/office-phone-door.ts. */
    private val OFFICE_PORTS = 20 until 28

    /** A paired computer's Office editor: plain http on one of the ports just after that computer's own. */
    fun isOfficeUrl(url: String, isPairedHost: (host: String, port: Int) -> Boolean): Boolean {
        val uri = parse(url) ?: return false
        if (uri.scheme != "http" || uri.rawUserInfo != null) return false
        val (host, port) = hostAndPort(uri, "http") ?: return false
        return CleartextPolicy.isAllowedHost(host) && OFFICE_PORTS.any { isPairedHost(host, port - it) }
    }

    private val EXTERNAL_LINK = Regex("^(https?|mailto):", RegexOption.IGNORE_CASE)

    /**
     * A safe file name for Downloads: no directory, invisible or refused characters or leading dot; cut by
     * bytes keeping the extension; else "download".
     */
    fun downloadFileName(url: String): String {
        val rawPath = parse(url)?.rawPath ?: return FALLBACK_NAME
        if (!rawPath.startsWith(DOWNLOAD_ROUTE)) return FALLBACK_NAME
        val afterToken = rawPath.removePrefix(DOWNLOAD_ROUTE)
        val slash = afterToken.indexOf('/')
        if (slash < 0) return FALLBACK_NAME
        // URLDecoder turns '+' into a space; a path's '+' is a literal plus.
        val decoded = try {
            URLDecoder.decode(afterToken.substring(slash + 1).replace("+", "%2B"), "UTF-8")
        } catch (_: IllegalArgumentException) {
            return FALLBACK_NAME
        }
        val base = decoded.substringAfterLast('/').substringAfterLast('\\')
        var cleaned = INVISIBLE_FILLERS.replace(base, "")
        cleaned = UNSAFE_NAME_CHARS.replace(cleaned, "_")
        cleaned = SEPARATOR_RUNS.replace(cleaned, " ").trim()
        if (cleaned.isEmpty() || cleaned.all { it == '.' }) return FALLBACK_NAME
        // A leading dot would save a hidden file.
        cleaned = cleaned.replace(Regex("^\\.+"), "_")
        return fitBytes(cleaned)
    }

    private fun isMintedDownload(uri: URI, isPairedHost: (String, Int) -> Boolean): Boolean {
        // Exact lowercase schemes: DownloadManager.Request rejects anything else.
        val scheme = uri.scheme ?: return false
        if (scheme != "http" && scheme != "https") return false
        // A link carrying credentials is never a minted link.
        if (uri.rawUserInfo != null) return false
        val path = uri.rawPath ?: return false
        if (!MINTED_PATH.matches(path)) return false
        val (host, port) = hostAndPort(uri, scheme) ?: return false
        // The token is in the address, so plain http is a download only on a Tailscale address.
        if (!CleartextPolicy.isAllowed(scheme, host)) return false
        return isPairedHost(host, port)
    }

    /** java.net.URI gives a null host for names with underscores, so read the authority. */
    private fun hostAndPort(uri: URI, scheme: String): Pair<String, Int>? {
        val defaultPort = if (scheme == "https") 443 else 80
        val parsedHost = uri.host
        if (parsedHost != null) {
            val host = parsedHost.removePrefix("[").removeSuffix("]")
            if (host.isEmpty()) return null
            return host to (if (uri.port != -1) uri.port else defaultPort)
        }
        val authority = uri.rawAuthority ?: return null
        val colon = authority.lastIndexOf(':')
        val host = if (colon >= 0) authority.substring(0, colon) else authority
        val port = if (colon >= 0) (authority.substring(colon + 1).toIntOrNull() ?: return null) else defaultPort
        if (!PLAIN_HOST.matches(host)) return null
        return host to port
    }

    /** Inside the bundled asset folder, with no way back out of it. */
    private fun isBundledAsset(url: String): Boolean {
        if (!url.startsWith(ASSET_PREFIX)) return false
        val path = url.substring(ASSET_PREFIX.length).substringBefore('?').substringBefore('#')
        val lower = path.lowercase()
        return !lower.contains("..") && !lower.contains("%2e") && !lower.contains("%2f") &&
            !lower.contains("%5c") && !path.contains('\\')
    }

    /** Compare hosts exactly: "localhost.evil.com" starts with "localhost". */
    private fun isDevServer(uri: URI?): Boolean {
        if (uri == null || uri.scheme != "http" || uri.rawUserInfo != null) return false
        return uri.host in LOCAL_DEV_HOSTS
    }

    private fun fitBytes(name: String): String {
        if (name.toByteArray(Charsets.UTF_8).size <= MAX_NAME_BYTES) return name
        val dot = name.lastIndexOf('.')
        val ext = if (dot > 0 && name.length - dot <= MAX_EXTENSION_CHARS) name.substring(dot) else ""
        val stem = if (ext.isEmpty()) name else name.substring(0, dot)
        val budget = MAX_NAME_BYTES - ext.toByteArray(Charsets.UTF_8).size
        val out = StringBuilder()
        var used = 0
        var i = 0
        while (i < stem.length) {
            val codePoint = stem.codePointAt(i)
            val bytes = String(Character.toChars(codePoint)).toByteArray(Charsets.UTF_8).size
            if (used + bytes > budget) break
            out.appendCodePoint(codePoint)
            used += bytes
            i += Character.charCount(codePoint)
        }
        val kept = out.toString().trimEnd()
        return (if (kept.isEmpty()) FALLBACK_NAME else kept) + ext
    }

    private fun parse(url: String): URI? = try { URI(url) } catch (_: Exception) { null }
}

/** Both WebView entry points feed this router, so neither download path goes dark. */
class WebViewUrlRouter(
    private val actions: Actions,
    private val isPairedHost: (host: String, port: Int) -> Boolean,
    private val devServersInApp: Boolean = false,
    /**
     * The backend's wall port (pages sharing task 20, design 4.2), read on every navigation because the backend starts after the
     * WebView is made. null (the default, and the answer until the backend is ready) means NO exemption: behaviour is exactly as before.
     */
    private val wallPort: () -> Int? = { null },
    /** WHY a parameter with a default (review 3, finding 8): tests can turn it on; the app never does until the Android wall is proven. */
    private val wallProven: Boolean = ANDROID_WALL_PROVEN,
) {
    interface Actions {
        fun download(url: String, fileName: String)
        fun openExternally(url: String)
    }

    /**
     * Returns true when the WebView must NOT load the URL itself.
     *
     * WHY the frame and the tap (pages-finish step 1, design review 1, finding 1): a
     * YouCoded Page runs in a sandboxed frame, and its script could navigate that frame
     * to an address carrying what the page read (`location.href = ...`). Here that used
     * to land on OPEN_EXTERNALLY and hand the address to the phone's browser with no
     * question. A sub-frame navigation that nobody tapped is now refused outright. A
     * tapped link inside a frame (an HTML preview's link) still opens as before; a
     * Page's own links never get here, because the Page asks the app first.
     */
    fun onNavigation(url: String, isMainFrame: Boolean = true, hasGesture: Boolean = true): Boolean {
        if (!isMainFrame) {
            // A frame's own blank or inline document loads in place; nothing leaves the phone.
            if (url.startsWith("about:")) return false
            // WHY before the gesture check (task 20): a wall document is loaded by the app itself as an iframe src, which is
            // by nature a sub-frame load with no tap. Without this line the finding-1 rule below refuses it. The exemption is
            // exactly one loopback port and one path shape (WebViewUrlPolicy.isWallUrl), never "any http" or "any loopback port".
            if (WebViewUrlPolicy.isWallUrl(url, wallPortNow())) return false
            // The Office editor and the frame inside it, which load themselves.
            if (WebViewUrlPolicy.isOfficeUrl(url, isPairedHost)) return false
            if (!hasGesture) return true
        } else if (WebViewUrlPolicy.isWallUrl(url, wallPortNow()) || WebViewUrlPolicy.isOfficeUrl(url, isPairedHost)) {
            // WHY (task 20): a wall address is only ever a frame's document. As a whole-page address (a link, a script setting
            // location on the top window) it must neither replace the app's page nor reach Android's "open with".
            return true
        }
        return route(url)
    }

    /** WHY (review 3, finding 8): while the Android wall is switched off nothing listens on that port, so no address is exempt, whatever the caller passed. */
    private fun wallPortNow(): Int? = if (wallProven) wallPort() else null

    private fun route(url: String): Boolean = when (WebViewUrlPolicy.decide(url, isPairedHost, devServersInApp)) {
        UrlDecision.DOWNLOAD -> { actions.download(url, WebViewUrlPolicy.downloadFileName(url)); true }
        UrlDecision.OPEN_EXTERNALLY -> { actions.openExternally(url); true }
        UrlDecision.BLOCK -> true
        UrlDecision.LOAD -> false
    }

    fun onDownloadRequested(url: String) {
        when (WebViewUrlPolicy.decide(url, isPairedHost, devServersInApp)) {
            UrlDecision.DOWNLOAD -> actions.download(url, WebViewUrlPolicy.downloadFileName(url))
            // A download from an ordinary website goes to the browser, as a tap
            // on its link would. A blob: or data: download is page-made content
            // that nothing outside the app can open, so it is left alone.
            UrlDecision.OPEN_EXTERNALLY ->
                if (url.startsWith("http://") || url.startsWith("https://")) actions.openExternally(url)
            // The bundled page's own content, or a refused file:// address:
            // nothing to save and nothing outside the app to hand it to.
            UrlDecision.LOAD, UrlDecision.BLOCK -> Unit
        }
    }
}
