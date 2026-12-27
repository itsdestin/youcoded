// The Android app's two lines to this page (only remote-shim imports it). The backend is
// reached over the same socket protocol as a remote browser (localBridgeUrl). Phone-only
// things (voice, saved computers, QR, app version) go to the app through `YouCodedHost`
// (invokeAndroidHost), whichever backend the socket points at.

import { setPhoneBackend } from './phone-backend';
import { reportFailure } from './utils/report-failure';

/** The backend's address. Port comes from the `bridgePort` query param the app injects. */
export function localBridgeUrl(): string {
  const port = new URLSearchParams(location.search).get('bridgePort') || '9901';
  return `ws://localhost:${port}`;
}

/** What the Android app injects: one async call in; answers via `__youcodedHost.reply`,
*  pushes via `.event`. */
interface YouCodedHostObject {
  invoke(id: string, type: string, payloadJson: string, token: string): void;
}

type HostPending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> | undefined };
const hostPending = new Map<string, HostPending>();
let hostCounter = 0;
let hostEventSink: ((type: string, payload: unknown) => void) | null = null;
/** QR scans and a first speech-model check take people a while. */
const HOST_TIMEOUT_MS = 120_000;

function hostObject(): YouCodedHostObject | null {
  const h = (window as unknown as { YouCodedHost?: YouCodedHostObject }).YouCodedHost;
  return h && typeof h.invoke === 'function' ? h : null;
}

/** True inside the Android app. */
export function hasAndroidHost(): boolean {
  return hostObject() !== null;
}

/** Rejects in a browser or if unanswered. */
export function invokeAndroidHost(type: string, payload?: unknown, timeoutMs = HOST_TIMEOUT_MS): Promise<any> {
  const host = hostObject();
  if (!host) return Promise.reject(new Error('This is only available in the Android app.'));
  const id = `host-${Date.now()}-${++hostCounter}`;
  return new Promise((resolve, reject) => {
    // Choosing files, or where to save one, is the person browsing, for as long as they like: a deadline would
    // throw away the choice, or call a save that then happens a failure.
    const timer = type === 'android:pick-files' || type === 'android:save-text-file' ? undefined
      : setTimeout(() => { hostPending.delete(id); reject(new Error('The phone did not answer.')); }, timeoutMs);
    hostPending.set(id, { resolve, reject, timer });
    try {
      // Android exposes this object to EVERY frame (previews, Pages), so calls carry this run's
      // token, which only the app's own page knows.
      const token = new URLSearchParams(location.search).get('bridgeToken') ?? '';
      host.invoke(id, type, JSON.stringify(payload ?? null), token);
    } catch (e) {
      clearTimeout(timer); hostPending.delete(id);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

/** Where the app's pushes go. Set once by the shim (not at import: tests have no window). */
export function setAndroidHostEventSink(sink: (type: string, payload: unknown) => void): void {
  hostEventSink = sink;
  // Payloads arrive as JSON text, so nothing from the app is evaluated.
  (window as unknown as { __youcodedHost: unknown }).__youcodedHost = hostReceiver;
}

const hostReceiver = {
  reply(id: string, json: string, error?: string): void {
    const p = hostPending.get(id);
    if (!p) return;
    hostPending.delete(id);
    clearTimeout(p.timer);
    if (error) { p.reject(new Error(error)); return; }
    try { p.resolve(json ? JSON.parse(json) : undefined); } catch { p.resolve(undefined); }
  },
  event(type: string, json: string): void {
    let payload: unknown;
    try { payload = json ? JSON.parse(json) : undefined; } catch { return; }
    // Only a nudge: the page asks for the session id (takePendingSession), so an early tap is kept.
    if (type === 'system:open-session') { window.dispatchEvent(new CustomEvent(OPEN_SESSION_NUDGE)); return; }
    if (type === 'system:backend') { setPhoneBackend(payload); return; }
    if (type === 'system:share') { window.dispatchEvent(new CustomEvent(SHARE_NUDGE)); return; }
    hostEventSink?.(type, payload);
  },
};

/** Asks once what the assistant is doing: a change before the page listened was missed. */
export function askPhoneBackend(): void {
  void invokeAndroidHost('android:backend-state').then(setPhoneBackend, () => { /* an answer that never comes leaves it "starting"; every change is pushed */ });
}
/** Start the phone's assistant again after a failure. */
export const retryPhoneBackend = (): void => { void invokeAndroidHost('android:retry-backend').catch((cause) => reportFailure({ what: "start the phone's assistant again", cause, where: 'retryPhoneBackend', show: 'log-only' })); };
/** The app's own failure screen, which holds the details and the bug report. */
export const showStartFailure = (): void => { void invokeAndroidHost('android:show-start-failure').catch((cause) => reportFailure({ what: "open the start-up details", cause, where: 'showStartFailure', show: 'toast' })); };
/** Setup just ended: the app asks for notifications now, not over setup. */
export const tellSetupFinished = (): void => { if (hasAndroidHost()) void invokeAndroidHost('android:setup-finished').catch((cause) => reportFailure({ what: "tell the app setup ended", cause, where: 'tellSetupFinished', show: 'log-only' })); };

/** The private copy of the chat last on screen (saved-chat/), kept in the app's own files. */
export const keepLastChat = (html: string): void => { if (hasAndroidHost()) void invokeAndroidHost('android:save-last-chat', { html }).catch((cause) => reportFailure({ what: "keep a copy of the last chat", cause, where: 'keepLastChat', show: 'log-only' })); };
/** The chat on screen is not to be kept either, until another one is opened. */
let onScreenForgotten = false;
export const chatOnScreenForgotten = (): boolean => onScreenForgotten;
export const anotherChatOnScreen = (): void => { onScreenForgotten = false; };
/** A chat was closed: its words must not stay behind. `onScreenToo` for a sign-out or a computer left, where the chat
 *  can still be on screen and would be kept again as soon as the app is left. */
export const forgetLastChat = (onScreenToo = false): void => { if (onScreenToo) onScreenForgotten = true; if (hasAndroidHost()) void invokeAndroidHost('android:forget-last-chat').catch((cause) => reportFailure({ what: "delete this phone's saved copy of the last chat", cause, where: 'forgetLastChat', show: 'toast' })); };

/** Fired when a "needs you" alert was tapped. */
export const OPEN_SESSION_NUDGE = 'youcoded:android-open-session';

/** The phone's own "save as" box for a text the page built; false when the person cancels. */
export async function saveTextOnPhone(name: string, text: string): Promise<boolean> {
  const r = await invokeAndroidHost('android:save-text-file', { name, text });
  return r?.saved === true;
}

/** Fired when another app shared something in (hooks/use-shared-into-app.ts takes it). */
export const SHARE_NUDGE = 'youcoded:android-shared';

/** The tapped alert's session (once), or null. */
export async function takePendingSession(): Promise<string | null> {
  const r = await invokeAndroidHost('android:take-pending-session');
  return typeof r?.sessionId === 'string' && r.sessionId ? r.sessionId : null;
}
