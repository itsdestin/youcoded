// android-wall.ts — the ONE switch for the Android app's wall (pages sharing task 20, review 3 finding 8).
//
// WHY its own file: three places must agree on it, and two of them are not the backend. The backend (no wall listener bound, `capabilities.wall` false), the page's
// policy (the bundled page's frame-src names the phone's loopback only when this is true) and the Android router's no-tap exemption (WebViewUrlRouter.kt keeps a
// matching constant; tests/wall/android-wall-flag.test.ts reads both and fails if they differ).
/** WHY false: the Android transport is built (loopback port + router exemption + token-gated bridge, all unit tested) but has NOT been run in a real WebView: the
 *  emulator here is x86_64 and the bundled programs are arm64, so the phone's backend cannot start there. Flip to true (and the Kotlin constant) after a device run. */
export const ANDROID_WALL_PROVEN = false;
