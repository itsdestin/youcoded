# Android runtime

How the Android app runs YouCoded. Since the 2026-10-14 clean rebuild the phone runs **the desktop's own
backend**, headless, in a Node process inside the app; the Kotlin code is a thin shell. Plan and the
on-phone proof: `youcoded-dev/docs/active/plans/2026-10-14-android-clean-rebuild-plan.md`.

## Shape

```
Android app (one APK)
├─ Kotlin shell  app/src/main/kotlin/com/youcoded/app/
│   MainActivity        the one screen: the WebView, loaded at once while the backend starts beside it; QR scanner, mic prompt, file picker, back
│   ui/AppWebView        WebView on https://appassets.androidplatform.net/assets/web/index.html?bridgeToken=…&bridgePort=… (WebViewAssetLoader; file access off; LegacyStorageMigration copies the old file:// settings once)
│   bridge/HostJsBridge  window.YouCodedHost: the page's phone-only calls (voice, saved computers, QR, back, version)
│   runtime/BackendService  foreground service: lays out programs, starts/restarts node, resolv.conf, wake lock
│   runtime/RuntimeInstaller files/usr symlinks into the native-lib folder; unpacks backend.tgz
│   runtime/SetupState      was setup finished? read from the backend's own files, to choose the first screen
│   bridge/LastChat         the private copy of the chat last on screen
│   runtime/HostSocketServer the backend's calls to the phone (open a link, keep awake, notify, status: live counts + "needs you" alerts from desktop/src/main/background-status.ts)
├─ WebView: the shared React page, remote-shim in "android-local" mode → ws://localhost:<port>, token sign-in
└─ node desktop/dist/main/headless/headless-main.js  (the desktop backend, Electron replaced by a stand-in)
    └─ node-pty → Claude Code 2.1.x (official musl build), bash, git, rg, jq, sqlite3, nano — all bundled
```

- **The backend** is `desktop/src/main/headless/`: `headless-main.ts` points `require('electron')` at
  `electron-headless.ts` (paths from the environment, links/keep-awake over the host socket, secrets sealed
  with a key the app keeps in the Android Keystore, "no windows" for window APIs), then `headless-boot.ts`
  builds main.ts's backend half. Keep it in step with `main.ts` when a service a phone should have is added there.
- **The socket door** runs in local mode (`remote-local.ts`): loopback only, no Tailscale or password, one
  per-run token. That client is the backend's **owner**: the channel table treats it like a window
  (`serveRemoteChannel(..., { owner: true })` — `desktopOnly`, `remoteAllowed:false` and folder gates do not
  refuse it). Capability gating of desktop-only features on the phone is P4 of the plan.
- **Phone-only calls** never go over the socket: `invokeAndroidHost` (`desktop/src/renderer/android-local-bridge.ts`)
  ↔ `HostJsBridge.kt`. The two lists are pinned equal by `desktop/tests/android-host-channels.test.ts`.
- **Share out** (`runtime/ShareOut.kt`, page call `android:share-file`): the phone's own files leave the app only when
  the person taps Share — an ordinary file in the Projects folder (no hidden or key files), as a one-off copy.
- **Share → YouCoded** (`ShareActivity.kt`): copies what another app shares into `files/tmp/attachments` (content links
  only, never YouCoded's own providers; limits in `ShareIntake.kt`), holds it in memory until the page asks
  (`android:take-shared`), and the page puts it in a message box, never sending it. A page connected to a computer
  reads the bytes from `/shared/<id>` and uploads them like Attach.
- **Raising `targetSdk` to 37** brings Android's "local network" permission: without it the same-wifi path between devices
  (`desktop/src/main/mesh/direct/`) reaches nothing on the home network.

## Bundled programs (`app/runtime/`)

`build-runtime.sh <applicationId> <out>` (Gradle `buildRuntime<Variant>`) assembles them from the
Alpine branch and upstream versions in `pins.env`: Alpine Linux **musl** packages (Node, bash, git, ripgrep, jq, sqlite, nano), musl built from source with
Alpine's own patches applied first (vendored in `app/runtime/alpine-musl-patches/` with their sha512s from Alpine's APKBUILD; `alpine-musl-patches.py apply`
verifies and applies them, `alpine-musl-patches.py refresh` updates the set from aports by git, and the daily security watch says when a refresh is
due — so the phone's libc carries the same security fixes as Alpine's `musl` package; before 2026-11-10 it silently lacked them) and then
`patch-musl.py`, `ycshim.c`, `yc-open.c`, node-pty cross-built, and Claude Code's official
`linux-arm64-musl` package. `build-backend.sh` (Gradle `buildBackend`) packs the desktop backend
(`backend.tgz`): `bundle-backend.mjs` joins the backend and nearly all its packages into a few files, one per entry point.
Only node-pty, koffi and pdfjs-dist stay as folders. A new worker file must be added to its `ENTRIES`
(guard `desktop/tests/android-backend-bundle.test.ts`).
Exact Alpine APK versions are not pinned by `pins.env`: the build records and locks its actual
selection, retains per-APK metadata and original musl inputs, and preserves npm legal files.
See [Android redistribution](android-redistribution.md) for the source/notices release gate and
remaining collection/legal-review blockers; a successful development build is not release clearance.

**What Android forbids, and the answer to each** (all seen on a Galaxy Z Flip7, Android 17):

| Android rule | Answer |
|---|---|
| An app may only execute files Android unpacked into its native-library folder | Every program ships as `jniLibs/arm64-v8a/lib<name>.so` (`useLegacyPackaging`); `files/usr/bin/<name>` are symlinks to them |
| No `/lib/ld-musl-aarch64.so.1` | Each program's interpreter is rewritten (patchelf) to `/data/data/<appId>/files/usr/lib/ld-musl-aarch64.so.1`, a symlink to the bundled musl; RUNPATH `files/usr/lib`. The path names the package, so each variant (`.dev`, and the release) has its own build |
| App seccomp kills `io_uring_setup` (libuv probes it; `UV_USE_IO_URING=0` does not help) | `ycshim.c` (linked first into every program) answers ENOSYS |
| No exec of files in the app's data folder (`#!` scripts) | The shim runs the script's interpreter instead (execve/execv/execvp/execvpe) |
| No `/bin/sh`, `/usr/bin/env`, `/etc/resolv.conf`, `/etc/ssl` | Shim maps missing `/bin/*`, `/usr/bin/*` to PATH and `/etc/x` to `$YOUCODED_ETC/x`; musl reads `$YOUCODED_ETC/resolv.conf` (patch-musl.py); `BackendService` writes it from the active network; `SSL_CERT_FILE`/`GIT_SSL_CAINFO` name the bundled CA file |
| No `xdg-open` | `yc-open.c` is `usr/bin/xdg-open` and `BROWSER`: asks the app to open the link (a notification when the app is off screen — Android blocks background activity starts) |
| Background apps are frozen | `BackendService` is a `specialUse` foreground service; keep-awake requests take a capped partial wake lock |

Claude Code ships **unmodified** — Anthropic's terms for offering it in a product say "the Claude Code binary must
not be modified" (code.claude.com/docs/en/legal-and-compliance). `claude-launch.c` (usr/bin/claude) runs it
through the bundled loader instead of rewriting its header, and it gets no shim; its hooks and tools ran without one.
Users sign in through Claude Code's own flow with their own account (the terms forbid paying for or intermediating
their usage). Its self-updater is off (`DISABLE_AUTOUPDATER=1`): a new Claude
Code reaches the phone with an app release (bump `CLAUDE_CODE_VERSION` in `pins.env`).

**Known limit — work profiles and other phone users.** Every program's loader and library path names
`/data/data/<appId>/files`, the files folder of the phone's MAIN user. In a work profile, Samsung Secure Folder
or a second user, the app's files live under `/data/user/<n>/…`, so the bundled programs cannot start there.
A fix would build the programs with a relative-path launcher or rewrite the paths at first launch.

### Locked versions and the release step
- `app/runtime/alpine-lock.json` lists the exact Alpine package versions and file hashes the build may use;
  `build-runtime.sh` stops if the index or a downloaded file differs (set via `YOUCODED_ALPINE_LOCK`).
- **Each release, first:** `python3 app/runtime/update-pins.py` (add `--apply-claude` to also take the newest
  Claude Code). It rewrites the lock to the latest versions and prints what changed. Then build and run on a phone;
  commit the lock and `pins.env` only after that passes. Alpine drops old package files, so an old lock stops
  building once upstream moves on: refresh it rather than editing it by hand.
- Needs network and `apk version -t` (see `docs/android-redistribution.md`).
- **Proposed automatically:** `.github/workflows/runtime-pins-refresh.yml` runs the script every Monday and opens or
  updates one pull request (`auto/runtime-pins-refresh`) when anything moved. It never merges; the phone test above
  still decides (final review 2026-11-09, Q-13).
- ICU: Node needs `usr/share/icu/<ver>/icudt<ver>l.dat` (packed in `share.tgz`; `RuntimeInstaller.environment()`
  sets `NODE_ICU_DATA` to the newest version folder that holds a data file; `install()` empties `usr/share` first so an older version's folder cannot linger; `build-runtime.sh` stops if the data file is missing), or `toLocaleString` throws and the backend dies at boot.

## On-device layout (`files/` = the app's files folder)

`usr/{bin,lib,libexec/git-core,share,etc}` · `backend/` (unpacked backend.tgz; `node_modules/node-pty/build/Release/pty.node`
is copied from the native-lib folder) · `home/` (HOME: `~/.claude`, conversations) · `userdata/` (the
backend's userData; `backend.log` is the backend's console) · `tmp/` (TMPDIR). `RuntimeInstaller` rebuilds the
links whenever the app version or the native-lib folder changes.

**Unpacking.** `backend.tgz` is about 260 files; the legal notices come last in it and are not unpacked. `share.tgz` and
`backend.tgz` unpack side by side into new folders, which then replace the old ones; the old backend is moved aside and
deleted once the new one is up. logcat: `RuntimeInstaller` "runtime laid out in N ms", `BackendService` "backend ready in N ms",
`MainActivity` "page drawn N ms after it was asked for".

Phone sessions also start Claude Code with
`--messaging-socket-path` (one socket per session in `tmp/`): Android's `/data` is owned by the system account, so Claude
Code's own socket-folder check always failed and printed "Cross-session messaging is off".

## Opening

Nothing waits for the backend before drawing. The app loads the page and starts the backend together, tells the page
`starting` (with an unpacking percent), `ready` or `failed` (`system:backend`, `android:backend-state`; page side
`renderer/phone-backend.ts`), and the page connects when it hears `ready`. The logo covers the page until `window.__ycBootReady`.
A backend restart leaves the page where it is; the first restart is immediate, repeated ones back off.

- **Setup not finished** (`setup=1` in the page address): the gate draws setup straight away. What is opened or pressed before
  sign-in can start is kept in `components/first-run/early-setup.ts` and runs by itself; a failed start is said on setup.
  Notifications are asked for once setup ends.
- **Otherwise, the last chat**: when the app is left, `renderer/saved-chat/capture.ts` keeps one inert copy of the chat on
  screen (`no_backup/last-chat.html`). `index.html` draws it before the app's code is read; `saved-chat.ts` runs its message box; `SavedChatHandOver.tsx`
  lifts it when the live chat is drawn, keeping the reading place, the words and a message already sent. Words typed in it make
  the app open that chat and no other. Deleted when a chat closes, a computer is left or an account signs out. Not drawn for a
  tapped alert, or when it came from another computer than the one being returned to.
- **No copy**: the logo, then the live chat. Returning to a computer with no copy shows the gate's own cards (`remote-gate.tsx`).

## Developing

The runtime build currently requires a **Linux x64 host**: `build-runtime.sh` downloads an x86_64 Linux `patchelf` and uses GNU tools such as `nproc`. Use a Linux x64 environment (for example WSL or a VM) rather than running the runtime build directly on Windows, macOS or Linux ARM. Install the Android SDK, JDK 17 or newer (CI uses Temurin 17; 21 verified locally), Node.js/npm, Bash, Python 3, curl, tar, make, clang and lld first.

- Build: `JAVA_HOME=<JDK 17+, 21 verified> ANDROID_HOME=$HOME/.android-sdk ./gradlew :app:assembleDebug` (needs clang + lld,
  python3, curl; downloads are cached in `app/build/runtime-cache`). Debug installs as **YouCoded Dev**
  (`com.youcoded.app.dev`, port 9951) beside the real app.
- Backend logs: `adb shell run-as com.youcoded.app.dev cat files/userdata/backend.log`.
- Fast backend iteration without a rebuild: compile the desktop (`npx tsc`), push `dist/` into
  `files/backend` with `run-as`, and kill the `node` process (the service restarts it).
- The page can be driven from a laptop browser: `adb forward tcp:9951 tcp:9951`, read the token from the
  node process's environment (`run-as … /proc/<pid>/environ`), open `app/src/main/assets/web/index.html?bridgeToken=…&bridgePort=9951`
  from file://.

## Device voice host contract (Read aloud, "This device" tier)

Read aloud has three voices the person picks per device (Settings -> Assistant -> Read-aloud voice): **This device** (the device's own speech engine,
whatever its quality), **YouCoded basic** (KittenTTS, on a computer only; Kokoro was dropped 2026-12-21) and **Cloud** (paid). The first one is spoken by the *app that hosts the page*, so
the phone apps answer three host calls. The page side is `desktop/src/renderer/components/read-aloud/device-voice.ts`; the Android side is
`PhoneVoice.kt` (TextToSpeech). **The iOS app answers the same calls with `AVSpeechSynthesizer`** (`ios/YouCoded/PhoneVoice.swift`; no type string or payload below is Android-specific),
through the same `window.YouCodedHost.invoke(id, type, payloadJson, token)` / `window.__youcodedHost.reply|event` pair. Where there is no host (the computer,
a browser, iPhone Safari) the page uses `window.speechSynthesis` itself and these calls are never made.

Host calls (the page's `invokeAndroidHost(type, payload)`; each answers with `reply(id, json)` or `reply(id, null, errorText)`):

| Type | Payload | Answer |
|---|---|---|
| `speech:status` | none | `{ available: boolean, reason?: string, voices: [{ id: string, name: string, lang: string }] }`. `available:false` carries a plain sentence in `reason` ("This phone has no text-to-speech engine installed."). `voices` may be empty (engine default only), at most 100; `id` is any string the host will accept back in `speech:speak` (Android: `Voice.name`; iOS: `AVSpeechSynthesisVoice.identifier`); `name` is what the person sees; `lang` a BCP-47 tag. |
| `speech:speak` | `{ readId: string, sentences: string[], from: number, voice: string \| null, rate: number }` | `{ ok: true }` once queued, or an error text. Speak `sentences[from...]` one utterance per sentence (split an over-long sentence if the engine requires; Android uses `getMaxSpeechInputLength`). A new `speech:speak` REPLACES any reading in progress. `voice` null, or an id the device no longer has, means the engine's default. `rate` is the talking speed, 1.0 = the engine's normal pace, bounded 0.5-3.0 by the page; set it on EVERY reading (the engine keeps the last one given; Android: `setSpeechRate`). A host that predates `rate` simply ignores it. |
| `speech:stop` | `{ readId: string }` | `{ ok: true }`. Stops speaking at once; sends NO event (the page already knows). A stop for a reading that is not current is harmless. |

Events (the host pushes with `window.__youcodedHost.event("speech:event", jsonString)`; the page ignores any whose `readId` is not the current reading):

| `type` | Fields | When |
|---|---|---|
| `device-sentence` | `readId`, `sentence: number` (index into the ORIGINAL `sentences` array) | a sentence STARTS being spoken (once per sentence, not per part) |
| `device-done` | `readId` | the LAST utterance of the reading finished |
| `device-error` | `readId`, `message: string` (plain words) | the engine failed; the reading is over |

Rules the shell must keep: report nothing for a reading that was stopped or replaced (late "done" reports from an engine are common: key them by reading and
generation as `PhoneVoiceIds` does); never auto-resume; Pause in the page is `speech:stop` then a new `speech:speak` from the last reported sentence, so no
engine-level pause is needed. Contract is pinned on the page side by `desktop/tests/device-voice.test.ts` and on the Android side by `android-host-channels.test.ts`
(the type list) and `PhoneVoiceTest.kt` (voice list shape, event words).
