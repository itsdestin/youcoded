/** window.claude over a WebSocket, for browser and phone clients; same surface as the preload bridge. */

// Type-only, plus table-error-flag: importing it from backend-contract would pull the whole contract into the
// Android bundle.
import { requestHostPick } from './state/host-file-picker';
import { rememberAttachmentPreview } from './utils/remote-attachment-previews';
import { decodeBinaryFrame } from '../shared/binary-frame';
import { MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE_SENTENCE } from '../shared/upload-limits';
import { PASTED_TEXT_PREFIX } from '../shared/pasted-text';
import type { VoiceReadiness } from '../shared/voice-types';
import { isAndroidAppPage, phoneOs } from './android-page';
import { isConnectionAllowed, TAILSCALE_ONLY_MESSAGE } from '../shared/cleartext-hosts';
import type { RemoteBridge } from '../shared/backend-contract';
import { TABLE_ERROR_FLAG } from '../shared/table-error-flag';

// ── Marketplace types re-declared locally ──
// renderer/ cannot import from main/; keep in step with marketplace-auth-store.ts and
// marketplace-api-handlers.ts.
import { REMOTE_UNSUPPORTED_EVENT, hasFeatureName, remoteFeatureName, remoteUnsupportedMessage, saidInPlace } from './remote-unsupported';
import { REMOTE_RECONNECTED_EVENT, REMOTE_REFRESH_EVENT, OUTCOME_UNKNOWN_EVENT } from './remote-events';
import { FILL_PROTOCOL_VERSION } from '../shared/fill-protocol';
import { COMPACT_CONTROL_TIMEOUT_MS } from '../shared/claude-control-types';
import { bridgeMethods } from '../shared/bridge-methods';
import { CLOSE_REPLACED, CLOSE_DEVICE_EXPIRED } from '../shared/remote-close-codes';
import { firstFrameProtocols, TOOK_FRAMES_PROTOCOL } from '../shared/first-frames';
import { markPage, startConnection, markConnection, markWake, takeReport } from './remote-timings';
import { readRemotePlace, remotePlaceStorages, remotePlaceHost } from './state/remote-place';
import { markScreensReady } from './state/screens-ready';
import { unsavedEditsNow } from './state/unsaved-editors';
import { setConnectionMode, platformAfterHandshake } from './platform';
import { markTerminalLayout } from './device';
markPage('connection-code'); // this module's code has run (remote-timings.ts)
import { announce, announceFailed } from './utils/announce';
import { NOT_CONNECTED } from './utils/notice-words';
import { droppedByComputerNotice } from './saved-computer-notices';
import { openTab } from './utils/open-tab';
import { setThemeFilesBase } from './themes/theme-file-address';
import { startsOnSetup } from './phone-backend';
import { ANDROID_LOCAL_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES, normalizeCapabilities, normalizeProtocolVersion } from '../shared/capabilities';
// The phone's own backend (localBridgeUrl) and the Android app itself (invokeAndroidHost) — WHY there.
import { officeAtHost } from './remote-office';
import { applyWallState, makeRemoteWallBridge, withWallForThisScreen, type WallHostEnv } from './remote-wall';
import { localBridgeUrl, invokeAndroidHost, hasAndroidHost, setAndroidHostEventSink, forgetLastChat } from './android-local-bridge';
import type { SharedFile, SharedIn } from './hooks/use-shared-into-app';
import { rememberLastComputer, forgetLastComputer } from './last-computer';
import type { FirstRunState } from '../shared/first-run-types';
import { createRemotePagesBridge } from './remote-pages-bridge';
import { createRemoteTtsBridge } from './remote-tts-bridge';
import { wavToText } from './recording/wav-text';
import { createRemotePageShareBridge } from './remote-page-share-bridge';
import { withStartSize } from './components/terminal-hidden-size';
import { computerAnswers, PHONE_COMPUTER_TOO_OLD, PHONE_COMPUTER_UNREACHABLE } from './computer-answers';

type Callback = (...args: any[]) => void;

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason: any) => void;
  timeout: ReturnType<typeof setTimeout>;
  type: string;
  /** Sent, no reply, timed out: it MAY have run. Asked about on reconnect, never retried. */
  outcomeUnknown?: boolean;
  /** The screen's id for a chat message this request carries (`native:send`), so the outcome event can name it. */
  sendId?: string;
}

/** Ids whose fate the host could not tell us are announced as a window event `{id, type, outcome, sendId?}`
 * (remote-events.ts). A `native:send` is named by `sendId` and useSendReconcile.ts asks the record whether it
 * arrived. Nothing is ever re-run. */
export { OUTCOME_UNKNOWN_EVENT };

export type RemoteConnectionState = 'disconnected' | 'connecting' | 'authenticating' | 'connected';

let ws: WebSocket | null = null;
let messageId = 0;
/** Bumped on every socket, so request ids differ across connections. */
let connectionGeneration = 0;
/** Rehydration is for coming BACK: a first connect's mount fetches already flush. */
let hasConnectedBefore = false;
/** From auth:ok, so an id names its device. */
let myDeviceId = '';
// messageId and connectionGeneration restart at 0 on each page load, and the host remembers answered ids for
// 10 minutes, so a random per-page tag keeps ids unique.
const pageNonce = Math.random().toString(36).slice(2, 10);
/** The first ':' part stays the device id, which the host reads. */
export function makeRequestId(generation: number): string {
  return `${myDeviceId || 'anon'}:${generation}:${++messageId}:${pageNonce}`;
}
const pending = new Map<string, PendingRequest>();
const listeners = new Map<string, Set<Callback>>();
let connectionState: RemoteConnectionState = 'disconnected';
let stateChangeCallback: ((state: RemoteConnectionState) => void) | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1000;
const MAX_RECONNECT_DELAY = 30_000;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 10;

/** Why a sign-in failed, on the error connect() rejects with. Only `refused` is the computer's answer about
 * the saved key; the others say nothing, so the key must not be deleted for them. */
export type SignInFailure =
  // busy: refused without the password being looked at.
  | { kind: 'refused'; reason: string; busy?: boolean }
  | { kind: 'unreachable' | 'closed' | 'no-answer' };
export type SavedKeySignInEvent =
  | { type: 'refused'; reason: string }
  | { type: 'failed'; kind: 'unreachable' | 'closed' | 'no-answer' };

/** Refusals after which the saved key can never work. Not `no-password-configured`: the key works again once
 * remote access is switched back on. */
const KEY_IS_DEAD = new Set(['revoked', 'expired', 'unknown', 'invalid-credentials']);

/** This browser's device row on each computer, kept apart from the key so losing the key does not pair a
 * second row. */
const DEVICE_ROWS_KEY = 'youcoded-remote-device-rows';
function readDeviceRows(): Record<string, string> {
  try {
    const rows = JSON.parse(localStorage.getItem(DEVICE_ROWS_KEY) ?? '{}');
    return rows && typeof rows === 'object' ? rows : {};
  } catch { return {}; }
}
function rememberDeviceRow(host: string, deviceId: string): void {
  try { localStorage.setItem(DEVICE_ROWS_KEY, JSON.stringify({ ...readDeviceRows(), [host]: deviceId })); } catch { /* storage blocked */ }
}
function deviceRowFor(host: string): string | undefined {
  const id = readDeviceRows()[host];
  return typeof id === 'string' && id ? id : undefined;
}

/** The sign-in screen, told how the saved key's attempts go. */
let savedKeyListener: ((e: SavedKeySignInEvent) => void) | null = null;
/** Set by "Enter password instead": no more automatic attempts. */
let savedKeyStopped = false;

/** Told when the computer refuses this device after it had connected, so the page shows the password screen
 * instead of "Reconnecting" forever. */
let credentialRefusedListener: ((reason: string) => void) | null = null;
export function onCredentialRefused(cb: (reason: string) => void): void {
  credentialRefusedListener = cb;
}

function noteRefusedAfterConnecting(reason: string): void {
  // A new pairing's terminals start empty, so old positions would skip everything.
  lastReadyHost = null;
  credentialRefusedListener?.(reason);
}

/** The wake check reads this: any arrival proves the connection alive. */
let framesReceived = 0;
/** Last arrival, for the heartbeat. */
let lastFrameAt = 0;
/** A large answer arrives as `remote:piece` frames, so a multi-MB load does not look like silence. */
const pieceParts = new Map<number, string[]>();

// Requests sent right behind the sign-in: a computer that says `pipelined` holds them and handles them after
// it, saving a round trip each. Answers wait here until the app asks; live pushes are parked until the page
// is applied.
const PIPELINED_KEY = 'youcoded-remote-pipelined';
function hostPipelines(url: string): boolean {
  try { return (JSON.parse(localStorage.getItem(PIPELINED_KEY) ?? '[]') as string[]).includes(url); } catch { return false; }
}
function rememberPipelines(url: string): void {
  try {
    const known = JSON.parse(localStorage.getItem(PIPELINED_KEY) ?? '[]') as string[];
    if (!known.includes(url)) localStorage.setItem(PIPELINED_KEY, JSON.stringify([...known, url].slice(-8)));
  } catch { /* no storage: this connection just waits */ }
}
/** The CURRENT connection's host said `binaryFrames`. Per connection: a downgraded computer must not be asked. */
let hostBinaryFrames = false;
/** This socket may send before its sign-in is answered. */
let sendBeforeSignIn = false;
let early: { generation: number; list: Promise<any> | null; opens: Map<string, Promise<any>> } | null = null;
/** Live pushes for a conversation opened early, held until its page is applied (or 15 s). */
const parked = new Map<string, Array<() => void>>();

function releaseParked(sid: string): void {
  const held = parked.get(sid);
  parked.delete(sid);
  for (const run of held ?? []) run();
}

/** Ask for the session list and the conversation the app will open, once per connection. */
function startEarlyRequests(generation: number): void {
  if (early?.generation === generation) return;
  early = { generation, list: invoke('session:list'), opens: new Map() };
  early.list!.catch(() => { /* the app asks again (takeEarlyList) */ });
  // A first load on a new page, a catch-up (`have`) on a reconnect.
  const fresh = !(hasConnectedBefore && lastReadyHost === getWsUrl());
  const place = readRemotePlace(remotePlaceStorages(), remotePlaceHost());
  if (!place) return;
  parked.set(place, []);
  const opening = openSessionRemoteNow({ sessionId: place, fresh });
  opening.catch(() => { /* the app's own open asks again */ });
  early.opens.set(`${place}|${fresh}`, opening);
  setTimeout(() => { if (early?.opens.delete(`${place}|${fresh}`)) releaseParked(place); }, 15_000);
}

function takeEarlyList(): Promise<any> | null {
  if (!early || early.generation !== connectionGeneration || !early.list) return null;
  const list = early.list;
  early.list = null;
  return list.catch(() => invoke('session:list'));
}
/** Another tab of this browser took the connection (CLOSE_REPLACED). A flag, or network-back or focus would
 * reconnect a hidden tab and steal it from the one in front; only "Reload this tab" reconnects. */
let takenOver = false;

function signInError(message: string, failure: SignInFailure): Error {
  return Object.assign(new Error(message), { signInFailure: failure });
}

function signInFailureOf(err: unknown): SignInFailure | null {
  return (err as { signInFailure?: SignInFailure } | null)?.signInFailure ?? null;
}

/** Set by connectToHost(), cleared by disconnectFromHost(). */
let targetUrl: string | null = null;

// `client:ready` goes once per connection, the first time App's session listeners exist after auth:ok (not
// again on an effect re-run or StrictMode). The host answers with global state; a session's content comes
// from `session.open`.
let readySentThisGeneration = false;
/** Keyed on the host, not the shim's lifetime: an Android page's local bridge and a paired desktop are
 * different hosts, each with its own first connect. */
let readyReconnect = false;
let lastReadyHost: string | null = null;

// Where this page's copy of the conversation stands, for the strip.
type ConversationPhase = 'reconnecting' | 'restoring' | 'incomplete' | 'complete';
let conversationPhase: ConversationPhase | null = null;
/** A close that is not a drop (leaving a computer, or refused for good): not "reconnecting". */
let suppressReconnectingPhase = false;
let noFillTimer: ReturnType<typeof setTimeout> | null = null;
/** A fill that never reports must not leave the strip busy. */
const NO_FILL_MS = 10_000;
/** Each fill round; reports from older rounds are ignored. */
let fillRound = 0;

function setConversationPhase(phase: ConversationPhase): void {
  // Not on the Android app's own backend: there is no copy of a computer's conversation and nothing reports a
  // fill, so the 10 s timer would always say "may be out of date".
  if (isAndroidLocal()) {
    // Exception: when the phone's OWN backend drops, show "reconnecting" and the all-clear, or a dead chat looks
    // fine.
    if (phase === 'reconnecting') {
      conversationPhase = 'reconnecting';
      dispatchEvent('remote:conversation-status', { phase, slow: false });
    } else if (conversationPhase === 'reconnecting') {
      conversationPhase = null;
      dispatchEvent('remote:conversation-status', { phase: 'complete', slow: false });
    }
    return;
  }
  conversationPhase = phase;
  dispatchEvent('remote:conversation-status', { phase, slow: computerSlow });
}

/** Connected, but the computer has not answered a check for a while. NOT a connection state: leaving
 * 'connected' rejects everything in flight. The computer's app can freeze 10–50 s while awake; wait it out. */
let computerSlow = false;
function setComputerSlow(slow: boolean): void {
  if (computerSlow === slow) return;
  computerSlow = slow;
  if (isAndroidLocal()) return;
  dispatchEvent('remote:conversation-status', { phase: conversationPhase ?? 'complete', slow });
}

/** Left the host: forget the phase so a late subscriber is not told a stale one. */
function forgetConversationPhase(): void {
  conversationPhase = null;
  if (noFillTimer) { clearTimeout(noFillTimer); noFillTimer = null; }
}

function armNoFillTimer(): void {
  if (noFillTimer) clearTimeout(noFillTimer);
  const roundAtArm = fillRound;
  noFillTimer = setTimeout(() => {
    noFillTimer = null;
    if (conversationPhase === 'restoring' && fillRound === roundAtArm) setConversationPhase('incomplete');
  }, NO_FILL_MS);
}

/** A new round of fills (connect, reconnect, Refresh): "restoring" until App reports. */
function beginFillRound(): number {
  const round = ++fillRound;
  setConversationPhase('restoring');
  armNoFillTimer();
  return round;
}

/** App's report after a round of `session.open`; a failed fill means the strip offers Refresh. */
function reportFill(report: { round?: number; failed?: number } | undefined): void {
  if (report?.round !== undefined && report.round !== fillRound) return;   // an older round
  if (noFillTimer) { clearTimeout(noFillTimer); noFillTimer = null; }
  setConversationPhase((report?.failed ?? 0) > 0 ? 'incomplete' : 'complete');
  // One frame on, they are on screen: log the connect timing (remote-timings.ts).
  const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb: () => void) => setTimeout(cb, 0);
  if (!isAndroidLocal()) frame(() => { const r = takeReport(); if (r) send({ type: 'remote:timings', payload: r }); });
  // Screens loaded on demand may now download (state/screens-ready.ts).
  frame(markScreensReady);
}

// The host's epoch and last applied event number per session. `session.open` sends them as `have`; the host
// answers with the missed events, or a fresh page if the epoch changed or the number is too old.
const fillCursors = new Map<string, { epoch: string; seq: number }>();
/** What the computer was showing at sign-in (null if it does not say). */
let hostFocusSessionId: string | null = null;

function noteCursor(msg: { epoch?: unknown; seq?: unknown; payload?: { sessionId?: unknown } }): void {
  if (typeof msg.epoch !== 'string' || typeof msg.seq !== 'number') return;
  const sid = msg.payload?.sessionId;
  if (typeof sid !== 'string') return;
  const have = fillCursors.get(sid);
  if (!have) return; // not opened on this page yet: the host does not send it, and the open's answer will set the cursor
  // A new epoch means the record was recreated: forget the cursor so the next open is fresh.
  if (have.epoch !== msg.epoch) { fillCursors.delete(sid); return; }
  if (msg.seq > have.seq) have.seq = msg.seq;
}

/** Refresh: every conversation gets a fresh page. App does it; the shim starts the round. */
function requestRehydrate(): Promise<{ ok: boolean }> {
  // Not while down: the reconnect's own fill already brings a fresh copy.
  if (connectionState !== 'connected') return Promise.resolve({ ok: false });
  const round = beginFillRound();
  // Watched conversations are filled now; forget the cursor of the unwatched so their next open is fresh too.
  for (const sid of [...fillCursors.keys()]) if (!openedHere.has(sid)) { fillCursors.delete(sid); ptyOffsets.delete(sid); }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') window.dispatchEvent(new CustomEvent(REMOTE_REFRESH_EVENT, { detail: { round } }));
  return Promise.resolve({ ok: true });
}

// How much of each terminal this page has drawn (host stream positions). A reconnect reports it and gets
// the rest, or pty:reset plus the whole buffer. Hosts that send no position replay in full.
const ptyOffsets = new Map<string, { epoch: string; units: number }>();
/** Sessions opened on THIS connection. A live terminal frame for any other is dropped: drawing it would leave
 * a hole; the open's answer covers it. */
const openedHere = new Set<string>();
/** Sessions drawn from a `ptyOnly` answer also take live frames (the host cuts in one synchronous step). */
const ptyEarly = new Set<string>();
/** The host's latest `session:summary`, for late subscribers. */
let lastSessionSummaries: { summaries?: Record<string, unknown> } | null = null;

// Terminal frames that arrive before the session's listener exists (TerminalView registers after commit).
// Bounded per session; overflow drops the oldest.
const PTY_BACKLOG_MAX_UNITS = 256 * 1024;
/** How far past the cut to look for a line break (an Ink redraw can be very long). */
const LINE_BREAK_SEARCH_UNITS = 4096;
/** Permission answers sent and not yet replied to. */
const answersInFlight = new Set<string>();
type PtyBacklogEntry = { kind: 'output'; data: string } | { kind: 'reset' };
const ptyBacklog = new Map<string, { entries: PtyBacklogEntry[]; units: number }>();

function backlogPty(sessionId: string, entry: PtyBacklogEntry): void {
  let b = ptyBacklog.get(sessionId);
  if (!b) { b = { entries: [], units: 0 }; ptyBacklog.set(sessionId, b); }
  b.entries.push(entry);
  if (entry.kind === 'output') b.units += entry.data.length;
  // Trim the OLDEST output, never whole entries: a restore is one huge frame already counted as drawn, so it
  // would never be resent. Cut at a line break if possible.
  while (b.units > PTY_BACKLOG_MAX_UNITS) {
    const idx = b.entries.findIndex((e) => e.kind === 'output');
    if (idx < 0) break;
    const oldest = b.entries[idx] as { kind: 'output'; data: string };
    const excess = b.units - PTY_BACKLOG_MAX_UNITS;
    if (oldest.data.length <= excess) {
      b.entries.splice(idx, 1);
      b.units -= oldest.data.length;
      continue;
    }
    let cut = excess;
    const nl = oldest.data.indexOf('\n', cut);
    if (nl >= 0 && nl - cut <= LINE_BREAK_SEARCH_UNITS && nl + 1 < oldest.data.length) cut = nl + 1;
    b.entries[idx] = { kind: 'output', data: oldest.data.slice(cut) };
    b.units -= cut;
  }
}

function drainPtyBacklog(sessionId: string): void {
  const b = ptyBacklog.get(sessionId);
  if (!b) return;
  ptyBacklog.delete(sessionId);
  for (const entry of b.entries) {
    if (entry.kind === 'reset') dispatchEvent(`pty:reset:${sessionId}`);
    else dispatchEvent(`pty:output:${sessionId}`, entry.data);
  }
}

function forgetPtySession(sessionId: string): void {
  ptyOffsets.delete(sessionId);
  ptyBacklog.delete(sessionId);
  fillCursors.delete(sessionId);
  openedHere.delete(sessionId);
  ptyEarly.delete(sessionId);
}

function maybeSendClientReady(): void {
  if (connectionState !== 'connected' || readySentThisGeneration) return;
  if (!listeners.get('session:created')?.size) return;   // App has not mounted its session listeners yet
  readySentThisGeneration = true;
  fire('client:ready', { reconnect: readyReconnect, protocolVersion: FILL_PROTOCOL_VERSION });
}
/** Keeps __PLATFORM__ on the next auth:ok, so a desktop cannot overwrite 'android'. */
let preservePlatform = false;

/** A large file is copied before the app answers. */
const SAVE_TIMEOUT_MS = 30 * 60_000;

/** The Android app on its own bridge. Both halves matter: `!targetUrl` alone is also true of a plain browser
 * tab, where the mic must not appear. */
function isAndroidLocal(): boolean {
  return isAndroidAppPage() && !targetUrl;
}

// Messages sent before auth completes are queued and flushed on auth:ok, or first-mount fetches vanish
// (empty plugin drawer on Android). Bounded.
const MAX_QUEUE = 256;
/** From opening the socket to the sign-in answer. Longer than the longest freeze of a busy computer (50 s). */
const SIGN_IN_TIMEOUT_MS = 60_000;
/** How long a request waits, and so how long a queued message has someone waiting. Keep them equal. */
const REQUEST_TIMEOUT_MS = 30_000;
const PROJECT_PRESS_TIMEOUT_MS = 3 * 60_000;
/** Queued while down, with timestamps: anything older than the request timeout is dropped at flush, so an
 * action the caller was told failed cannot run minutes later. */
/** Tells the computer a reload, which loses open editors, from a reconnect, which does not. */
const PAGE_LOAD = Math.random().toString(36).slice(2);
let pendingSendQueue: { data: string; at: number; id?: string }[] = [];

function setConnectionState(state: RemoteConnectionState) {
  const was = connectionState;
  connectionState = state;
  if (typeof document !== 'undefined' && document.documentElement) document.documentElement.dataset.remoteConnection = state;
  // A gone connection is not "slow".
  if (state !== 'connected') setComputerSlow(false);
  // A drop after a first connect: the strip says "reconnecting".
  if (was === 'connected' && state !== 'connected' && hasConnectedBefore && !suppressReconnectingPhase) setConversationPhase('reconnecting');
  if (was === 'connected' && state !== 'connected') { failRequestsCutOffByDrop(); remotePages.connectionLost(); }
  if (state === 'connected') startHeartbeat(); else stopHeartbeat();
  stateChangeCallback?.(state);
}

/** Requests sent on a dropped connection can never be answered, so fail them now, marked "may have run", for
 * the reconnect's sign-in to ask about. The Android bridge cannot answer that, so there they are dropped. */
function failRequestsCutOffByDrop(): void {
  for (const entry of pending.values()) {
    if (entry.outcomeUnknown) continue;
    clearTimeout(entry.timeout);
    entry.outcomeUnknown = true;
    entry.reject(unknownOutcomeError('Lost the connection before the computer answered.'));
  }
}

/** An error for a request SENT and never answered. `outcomeUnknown` separates "may have run" from "refused
 * before it left". */
function unknownOutcomeError(message: string): Error & { outcomeUnknown: true } {
  return Object.assign(new Error(message), { outcomeUnknown: true as const });
}

export function onConnectionStateChange(cb: (state: RemoteConnectionState) => void) {
  stateChangeCallback = cb;
}

/** Primary pointer is a finger. */
function isTouchFirstDevice(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

/** Paired to a computer: the phone's own runtime is only on a side connection. */
function isAndroidPaired(): boolean {
  return isAndroidAppPage() && !!targetUrl;
}

/** Where this screen is, for remote-wall.ts: which kind of screen, and the host name it was served from. */
function wallHostEnv(): WallHostEnv {
  return { androidLocal: isAndroidLocal(), androidApp: isAndroidAppPage(), protocol: location.protocol, hostname: location.hostname };
}

function getWsUrl(): string {
  // connectToHost's override.
  if (targetUrl) return targetUrl;
  // Android WebView loads from file://: use the local bridge.
  if (isAndroidAppPage()) return localBridgeUrl();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

/** What each outbound channel is, hence what happens while the socket is down. Nothing a person did may run
 * later on its own.
 *   'user-action': refused while disconnected, NEVER queued.
 *   'read':        safe to send twice (mostly reads; also `session:resize`).
 *   'transport':   the connection talking about itself.
 * An unclassified channel fails remote-browser-bridge.test.ts. */
export const MESSAGE_KIND: Readonly<Record<string, 'user-action' | 'read' | 'transport'>> = {
  // Never replay a stale attempt action on a new connection.
  'handoff:begin': 'user-action', 'handoff:status': 'user-action', 'handoff:wait': 'user-action',
  'handoff:retry': 'user-action', 'handoff:saved-copy': 'user-action', 'handoff:force': 'user-action',
  'handoff:cancel': 'user-action',
  'session:input': 'user-action',
  'attention:presence': 'user-action', // never replayed: "being read" is only true now
  'session:queue-action': 'user-action', // identity/edit/send tokens never replay after reconnect
  'session:input-blocked': 'transport', // Android's own runtime only; true only while connected, never replayed
  'session:resize': 'read',
  'session:terminal-ready': 'transport',
  'native:interrupt': 'user-action',
  'native:retry': 'user-action',
  'native:continue-turn': 'user-action',
  'ui:action': 'user-action',
  'system:notify-stack-state': 'transport',
  // The handshake: only sent while connected.
  'client:ready': 'transport',
  // Already saved (appearance:set); a queued copy could replay an old theme over a newer one.
  'appearance:broadcast': 'user-action',
  // page-saves.ts retries these itself.
  'pages:set-data': 'user-action',
  'office:comments-answer': 'user-action', // main stops waiting for an answer long before a reconnect
  'office:comments-changed': 'read',
  // Only true for the page on screen now: a replayed tap would press something else.
  'browser:open': 'user-action', 'browser:frame-ack': 'user-action', 'browser:input': 'user-action', 'browser:view-size': 'user-action',
};

/** While set, messages are collected for the next socket's opening request (shared/first-frames.ts). */
let capturing: string[] | null = null;

function send(msg: any): boolean {
  const data = JSON.stringify(msg);
  if (capturing) { capturing.push(data); return true; }
  // Both OPEN and authenticated: the bridge rejects application messages before auth:ok.
  if (ws?.readyState === WebSocket.OPEN && (connectionState === 'connected' || (sendBeforeSignIn && connectionState === 'authenticating'))) {
    ws.send(data);
    return true;
  }
  // A person's action is never held; everything else waits for auth.
  if (MESSAGE_KIND[msg?.type] === 'user-action') return false;
  if (pendingSendQueue.length >= MAX_QUEUE) {
    console.warn('[remote-shim] send queue overflow — dropping oldest');
    pendingSendQueue.shift();
  }
  pendingSendQueue.push({ data, at: Date.now(), id: msg.id });
  return true;
}

/** The credential is `<deviceId>:<secret>`. A value with no colon (the old token file) is sent as a device id;
 * the host answers "unknown", which is terminal, so the password is asked once. */
function splitCredential(stored: string): { deviceId: string; secret?: string } {
  const at = stored.indexOf(':');
  return at === -1 ? { deviceId: stored } : { deviceId: stored.slice(0, at), secret: stored.slice(at + 1) };
}

/** A name for this device's row, never its address. */
function describeThisDevice(): string {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iPhone' : /Mac/i.test(ua) ? 'Mac' : /Windows/i.test(ua) ? 'Windows' : /Linux/i.test(ua) ? 'Linux' : '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return os ? `${browser} on ${os}` : browser;
}

/** Ask whether requests whose answers were lost actually ran. "unknown" is legitimate: the host keeps a short
 * ring that a restart clears. Never guess or retry. */
function reconcileUnknownOutcomes(): void {
  const ids = [...pending.entries()].filter(([, e]) => e.outcomeUnknown).map(([id]) => id);
  if (ids.length === 0) return;
  invoke('remote:request-outcome', { ids }).then((res: { outcomes?: Record<string, string> }) => {
    const outcomes = res?.outcomes ?? {};
    for (const id of ids) {
      const entry = pending.get(id);
      if (!entry) continue;
      pending.delete(id);
      window.dispatchEvent(new CustomEvent(OUTCOME_UNKNOWN_EVENT, {
        detail: { id, type: entry.type, outcome: outcomes[id] === 'completed' ? 'completed' : 'unknown', ...(entry.sendId ? { sendId: entry.sendId } : {}) },
      }));
    }
  }).catch(() => { /* still unknown; the entries stay marked */ });
}

/** A host-relative path made absolute. Not always location.origin: the Android app's page is file:// and its
 * host is in the stored target. */
function absoluteHostUrl(hostRelative: string): string {
  if (targetUrl) {
    const u = new URL(targetUrl);
    const proto = u.protocol === 'wss:' ? 'https:' : 'http:';
    return `${proto}//${u.host}${hostRelative}`;
  }
  return `${location.origin}${hostRelative}`;
}

function openAsDownload(url: string, name: string): void {
  const a = document.createElement('a');
  a.href = url;
  // `download` works same-origin; cross-origin, Content-Disposition plus WebViewUrlRouter.kt do it.
  a.setAttribute('download', name);
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  try { a.click(); } finally { a.remove(); }
}

/** Tell the page a reconnect's sign-in is done. Screens reload their own data and resubscribe per-socket
 * subscriptions (useOnRemoteReconnect); the shim re-asks nothing itself. Caller guards on hasConnectedBefore. */
function rehydrate(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(REMOTE_RECONNECTED_EVENT));
  }
}

/** Draw a terminal cut the host sent (a reset when it could not continue where this page was, then the bytes). */
function applyPtyCut(sid: string, pty: any): void {
  if (!pty || typeof pty.epoch !== 'string') return;
  if (pty.reset) routePush('pty:reset', { sessionId: sid, epoch: pty.epoch });
  if (typeof pty.data === 'string' && pty.data.length > 0) routePush('pty:output', { sessionId: sid, data: pty.data, epoch: pty.epoch, offset: pty.offset });
}

/** The terminal first, on its own, so it works before the whole open finishes. If lost or from an older host,
 * the ordinary open carries it; whichever draws first wins. */
async function openPtyEarly(sid: string): Promise<void> {
  try {
    const reply = await invoke('session:open', { sessionId: sid, ptyOnly: true, pty: ptyOffsets.has(sid) ? { ...ptyOffsets.get(sid)! } : {} });
    markConnection('terminal');
    // An older host answers a full open; and not once the ordinary answer drew it.
    if (!reply?.ok || reply.ptyOnly !== true || openedHere.has(sid) || ptyEarly.has(sid)) return;
    ptyEarly.add(sid);
    applyPtyCut(sid, reply.pty);
  } catch { /* the ordinary open carries the terminal too */ }
}

/** The early answer when it is exactly this ask, else a new request. */
function openSessionRemote(req: { sessionId: string; claudeSessionId?: string; projectSlug?: string; fresh?: boolean }): Promise<any> {
  const key = `${req.sessionId}|${!!req.fresh}`;
  const ready = early?.generation === connectionGeneration ? early.opens.get(key) : undefined;
  if (!ready) return openSessionRemoteNow(req);
  early!.opens.delete(key);
  // The app's continuation applies the page before this timer releases parked pushes.
  void ready.then(() => setTimeout(() => releaseParked(req.sessionId), 0), () => releaseParked(req.sessionId));
  return ready;
}

async function openSessionRemoteNow(req: { sessionId: string; claudeSessionId?: string; projectSlug?: string; fresh?: boolean }): Promise<any> {
  const sid = req.sessionId;
  const have = req.fresh ? undefined : fillCursors.get(sid);
  void openPtyEarly(sid);
  const reply = await invoke('session:open', {
    sessionId: sid,
    ...(req.claudeSessionId ? { claudeSessionId: req.claudeSessionId } : {}),
    ...(req.projectSlug ? { projectSlug: req.projectSlug } : {}),
    ...(req.fresh ? { fresh: true } : {}),
    ...(have ? { have: { epoch: have.epoch, seq: have.seq } } : {}),
    // Empty = send the whole terminal.
    pty: ptyOffsets.has(sid) ? { ...ptyOffsets.get(sid)! } : {},
  });
  markConnection('conversation');
  if (reply?.ok) {
    // Set BEFORE anything else: the host's held pushes follow and each moves the cursor.
    fillCursors.set(sid, { epoch: reply.epoch, seq: reply.headSeq });
    openedHere.add(sid);
    // Terminal first; skipped when the early answer drew the same cut.
    if (!ptyEarly.has(sid)) applyPtyCut(sid, reply.pty);
  }
  return reply;
}

/** The epoch each message was sent under (bounded), for the lost-send check. */
const sendEpochs = new Map<string, string | undefined>();
function noteSendEpoch(sessionId: string, sendId: string | undefined): void {
  if (!sendId) return;
  sendEpochs.set(sendId, fillCursors.get(sessionId)?.epoch);
  if (sendEpochs.size > 200) sendEpochs.delete(sendEpochs.keys().next().value as string);
}

function playPushes(pushes: Array<{ type: string; payload: unknown }>): void {
  for (const p of pushes ?? []) {
    try { routePush(p.type, p.payload); } catch (e) { console.error(`[remote-shim] replayed push ${p.type} failed:`, e); }
  }
}

// Called only from auth:ok, never ws.onopen.
function flushSendQueue(): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const cutoff = Date.now() - REQUEST_TIMEOUT_MS;
  const queued = pendingSendQueue.filter(item => item.at >= cutoff);
  const dropped = pendingSendQueue.length - queued.length;
  if (dropped > 0) console.warn(`[remote-shim] dropped ${dropped} queued message(s) older than the request timeout`);
  pendingSendQueue = [];
  for (const { data } of queued) {
    try { ws.send(data); } catch (e) {
      console.error('[remote-shim] flush failed:', e);
    }
  }
}

// Long syncs (rclone over cellular, a large git push) pass a larger timeoutMs.
// Below, as preload's `unwrap`: main answers {ok:false,error} rather than throwing.
async function unwrapRemote(p: Promise<any>): Promise<void> {
  const r = await p;
  if (!r || r.ok !== true) throw new Error(r?.error || 'That could not be saved.');
}

function invoke(type: string, payload?: any, opts?: { timeoutMs?: number; sendWithinMs?: number }): Promise<any> {
  const timeoutMs = opts?.timeoutMs ?? REQUEST_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const id = makeRequestId(connectionGeneration);
    const timeout = setTimeout(() => {
      const entry = pending.get(id);
      if (!entry) return;
      // The entry stays: it was SENT, so it may have run. Marked and asked about on reconnect, never retried.
      entry.outcomeUnknown = true;
      // Screens show this message as it is, so the channel name goes to the console only.
      console.warn(`[remote-shim] ${type} got no answer in ${timeoutMs} ms`);
      reject(unknownOutcomeError(`${isAndroidLocal() ? 'This phone' : 'Your computer'} didn't answer in time, so this may or may not have happened.`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timeout, type, ...(typeof payload?.sendId === 'string' ? { sendId: payload.sendId } : {}) });
    // A long wait is for the transfer, not for the connection: not sent within the ordinary wait, it never will be.
    if (opts?.sendWithinMs) {
      setTimeout(() => {
        const queued = pendingSendQueue.findIndex((q) => q.id === id);
        if (queued < 0 || !pending.has(id)) return;
        pendingSendQueue.splice(queued, 1);
        clearTimeout(timeout);
        pending.delete(id);
        reject(new Error('The connection is unavailable. Try again when connected.'));
      }, opts.sendWithinMs);
    }
    // User actions are never queued: reject now and clear the timeout.
    if (!send({ type, id, payload }) && (type.startsWith('handoff:') || type === 'session:queue-action' || type === 'pages:set-data' || type === 'browser:open')) {
      clearTimeout(timeout);
      pending.delete(id);
      reject(new Error('The connection is unavailable. Try again when connected.'));
    }
  });
}

// "Not available over remote access": many channels are not bridged and callers rarely check, so say so.
// Names and event live in ./remote-unsupported so the UI can import them without this module.

// Once per FEATURE per page load, or a repeated channel would toast every time.
const announced = new Set<string>();

/** A quiet window after auth: mounting fetches many unbridged channels nobody asked for. Later refusals
 * follow something the user did, so they are shown. */
let connectedAt = 0;
const BOOT_QUIET_MS = 4000;

/** Measured from auth, not page load. */
export function markConnectedForNotices(): void {
  connectedAt = Date.now();
}

/** Channels whose `{ ok:false, error }` answer is a FAILURE to re-throw, as the desktop would throw. Else the
 * caller sees success, or redraws defaults from a failure object.
 * 
 * MEMBERSHIP: the success shape can never itself be `{ ok:false }`; a channel that returns that as data stays
 * out. Pinned by tests/remote-browser-refusals.test.ts. */
export const REJECT_ON_NOT_OK: ReadonlySet<string> = new Set([
  'session:create',
  // Android's unsupported response and host failures must reject, not read as statuses.
  'handoff:begin', 'handoff:status', 'handoff:wait', 'handoff:retry',
  'handoff:saved-copy', 'handoff:force', 'handoff:cancel',
  // Reads a phone loads at start: a failure must reach catch, not land as a list.
  'theme:list',
  'commands:list',
  'appearance:get-favorite-themes',
  // A failed model check must not read as "up to date".
  'provider:refresh-catalog',
  // A refused or failed Claude Code install must not read as installed.
  'claude-code:install',
  // Refused over the socket: without this a phone sees a success tick for a password change that never
  // happened.
  'remote:set-password',
  'remote:set-config',
  // Renaming and unpairing: a false success would leave the device with full access.
  'remote:devices:rename',
  'remote:devices:unpair',
  'engine:run-in-terminal',
  // A failed save would redraw the engine card from a failure object.
  'engine:set-config',
  // A failed check must not print a diagnosis of the user's machine.
  'engine:prereqs',
  // A refused setting must reach the dialog's error line.
  'models:settings', 'models:set-settings', 'models:add-vision',
  // A refused undo or speed test must reach the screen as an error, not as settings.
  'models:undo-last-change', 'models:speed-test',
  // Folder writes answer {ok:false} on a phone.
  'models:add-folder', 'models:remove-folder', 'models:set-download-folder',
  'native:get-step-guard', 'native:set-step-guard',
  'native:get-spend-pause', 'native:set-spend-pause',
  'native:get-auto-check', 'native:set-auto-check',
  'native:get-context-preferences', 'native:set-context-preferences',
  // A failed comments watch must not read as subscribed.
  'docComments:watch', 'docComments:unwatch',
]);

/** What a `<channel>:response` payload means, extracted so it can be tested
 * (remote-browser-refusals.test.ts):
 *   'unsupported'  the host lacks the channel
 *   'failure'      its handler threw
 *   'value'        an ordinary answer */
export function responseOutcome(channel: string, payload: unknown): 'unsupported' | 'failure' | 'value' {
  if (!payload || typeof payload !== 'object') return 'value';
  if ((payload as { unsupported?: unknown }).unsupported === true) return 'unsupported';
  if (((payload as { ok?: unknown }).ok === false && REJECT_ON_NOT_OK.has(channel)) || (payload as Record<string, unknown>)[TABLE_ERROR_FLAG] === true) return 'failure'; // TABLE_ERROR_FLAG marks a thrown table handler on any channel
  return 'value';
}

function noteUnsupported(channel: string): void {
  // An unnamed channel stays silent on screen: its id means nothing to a user. The console names it.
  if (!hasFeatureName(channel)) {
    console.warn(`[remote-shim] not available over remote access (unnamed): ${channel}`);
    return;
  }
  // Office says this in its own pane.
  if (saidInPlace(channel)) { console.warn(`[remote-shim] not available here (said in place): ${channel}`); return; }
  const feature = remoteFeatureName(channel);
  if (announced.has(feature)) return;
  announced.add(feature);
  // The phone's own bridge answers `unsupported` too, and must not be reported as "via remote access".
  const host = isAndroidLocal() ? 'phone' : 'remote';
  console.warn(`[remote-shim] not available on this host (${host}): ${channel}`);
  // Boot fetches are recorded, not announced.
  if (connectedAt === 0 || Date.now() - connectedAt < BOOT_QUIET_MS) return;
  window.dispatchEvent(new CustomEvent(REMOTE_UNSUPPORTED_EVENT, {
    detail: { channel, feature, message: remoteUnsupportedMessage(channel, host) },
  }));
}

/** The ONLY place a response settles a caller's promise; exported so a test can hold it. */
export function applyResponse(
  entry: { resolve: (value: unknown) => void; reject: (err: Error) => void },
  channel: string,
  payload: unknown,
): void {
  switch (responseOutcome(channel, payload)) {
    case 'unsupported':
      // The direct-control path falls back only when the host has no handler.
      if (channel !== 'session:claude-control') noteUnsupported(channel);
      entry.reject(Object.assign(new Error(`remote-unsupported: ${channel}`), { code: 'REMOTE_UNSUPPORTED', channel }));
      return;
    // See REJECT_ON_NOT_OK.
    case 'failure':
      entry.reject(new Error(String((payload as { error?: unknown })?.error ?? 'The request failed.')));
      return;
    default:
      entry.resolve(payload);
      return;
  }
}

/** False = refused because disconnected, so the caller keeps the typed text. */
function fire(type: string, payload: any): boolean {
  return send({ type, payload });
}

/** For a press whose caller cannot keep anything: say it did not go. */
function fireOrSay(type: string, payload: any): boolean {
  const sent = fire(type, payload);
  if (!sent) announce(NOT_CONNECTED);
  return sent;
}

const remotePages = createRemotePagesBridge(invoke, addListener, removeListener);
const remotePageShare = createRemotePageShareBridge(invoke, addListener, removeListener);

function addListener(channel: string, cb: Callback): Callback {
  let set = listeners.get(channel);
  if (!set) {
    set = new Set();
    listeners.set(channel, set);
  }
  set.add(cb);
  // The host's hello needs App's session listeners.
  if (channel === 'session:created') maybeSendClientReady();
  if (channel.startsWith('pty:output:') && set.size === 1) drainPtyBacklog(channel.slice('pty:output:'.length));
  return cb;
}

function removeListener(channel: string, handler: Callback): void {
  const set = listeners.get(channel);
  if (set) {
    set.delete(handler);
    if (set.size === 0) listeners.delete(channel);
  }
}

/** `onX(cb)`: returns the unsubscribe. A new handler per call, so subscribing twice is two subscriptions. */
function subscribe(channel: string) {
  return (cb: Callback) => {
    const handler: Callback = (...args: any[]) => cb(...args);
    addListener(channel, handler);
    return () => removeListener(channel, handler);
  };
}

function dispatchEvent(type: string, ...args: any[]): void {
  const set = listeners.get(type);
  if (set) {
    for (const cb of set) {
      // WHY '%s' (CodeQL js/tainted-format-string): `type` comes off the socket; as the format string, a '%' in it would be read as a directive.
      try { cb(...args); } catch (e) { console.error('[remote-shim] listener error on %s:', type, e); }
    }
  }
}

function handleMessage(data: string | ArrayBuffer, generation: number): void {
  // A late frame from an abandoned or replaced socket must not be dispatched.
  if (generation !== connectionGeneration) return;
  framesReceived++;
  lastFrameAt = Date.now();
  if (computerSlow) setComputerSlow(false); // it answered
  let msg: any;
  // A file read as a BINARY frame (shared/binary-frame.ts) becomes the same {type, id, payload}, with
  // `payload.bytes` a view.
  if (typeof data !== 'string') { msg = decodeBinaryFrame(data); if (!msg) return; }
  else { try { msg = JSON.parse(data); } catch { return; } }

  if (msg?.type === 'remote:piece') {
    const { id: pieceId, i, n, data: part } = msg.payload ?? {};
    if (typeof pieceId !== 'number' || typeof i !== 'number' || typeof n !== 'number' || typeof part !== 'string') return;
    const parts = pieceParts.get(pieceId) ?? [];
    parts[i] = part;
    pieceParts.set(pieceId, parts);
    // Pieces arrive back to back; the last completes it.
    if (i === n - 1) { pieceParts.delete(pieceId); handleMessage(parts.join(''), generation); }
    return;
  }

  const { type, id, payload } = msg;

  if (type === 'auth:ok' || type === 'auth:failed') return;

  if (type?.endsWith(':response') && id && pending.has(id)) {
    const entry = pending.get(id)!;
    clearTimeout(entry.timeout);
    pending.delete(id);
    if (entry.type === 'session:list') markConnection('list');
    // The host does not implement this channel: announce it, then REJECT. Callers expect the real return shape;
    // resolving {unsupported:true} where an array belongs crashed a screen, and they all `.catch`.
    applyResponse(entry, String(type).replace(/:response$/, ''), payload);
    return;
  }

  // Note the session's position, then dispatch. A terminal frame for a session not yet opened is dropped.
  if (type === 'pty:output' && !openedHere.has(payload?.sessionId) && !ptyEarly.has(payload?.sessionId)) return;
  const held = typeof payload?.sessionId === 'string' ? parked.get(payload.sessionId) : undefined;
  if (held) { held.push(() => { noteCursor(msg); routePush(type, payload); }); return; }
  noteCursor(msg);
  routePush(type, payload);
}

/** Listed, never pattern-matched, so an invented type reaches nothing. */
const PLAIN_PUSHES: ReadonlySet<string> = new Set([
  'browser:state-changed', 'browser:frame', 'browser:info-changed', 'office:changed', 'office:comments-request',
  'hook:replay-complete', 'session:created', 'session:moved', 'status:data', 'transcript:event',
  // {ok, login?, error?} only: the GitHub token never crosses the socket.
  'syncspaces:event', 'github:connect-done', 'appearance:sync',
  'engine:install-progress', 'engine:status-changed', 'models:download-progress',
  // The computer's Claude Code download, so a phone that pressed Start sees it move.
  'claude-code:install-progress',
  'native:model-state', 'native:permission-mode', 'native:shell-event', 'native:session-context',
  // Android's hardware back.
  'system:back', 'pages:changed', 'pageshare:update-changed', 'automations:proposed', 'automations:changed', 'artifacts:changed', 'git:changed', 'docComments:changed',
  'specialists:event', 'agy:side-update', 'social:presence-event',
  // A poke with no payload: the Mesh may have a notice for this device; the page then asks for it.
  'mesh:notices-changed', 'mesh:settings-arrived', 'mesh:state-changed',
  // A download's progress and end, and a project's sync problems: without these the phone's screens keep what they last heard.
  'mesh:fetch-project-event', 'mesh:sync-problems-changed',
  // The phone's own backend runs this device's setup.
  'first-run:state',
  // A chat another device runs: how its connection is doing, and "fill it again".
  'session:watch-state', 'session:refill',
]);

/** Used for live pushes and a `session.open` answer's replays, so both draw through the same handlers. */
function routePush(type: string, payload: any): void {
  switch (type) {
    case 'pty:output': {
      const sid: string = payload.sessionId;
      // A different stream (host restart, recreated session) with no restore: clear first.
      const drawn = ptyOffsets.get(sid);
      if (drawn && typeof payload.epoch === 'string' && drawn.epoch !== payload.epoch) {
        if (listeners.get(`pty:output:${sid}`)?.size) dispatchEvent(`pty:reset:${sid}`);
        else backlogPty(sid, { kind: 'reset' });
      }
      let data: string = payload.data;
      const stillDrawn = ptyOffsets.get(sid);
      // An open's answer can include a frame that also arrived live: draw only the new part.
      if (stillDrawn && typeof payload.epoch === 'string' && stillDrawn.epoch === payload.epoch && typeof payload.offset === 'number' && payload.offset < stillDrawn.units) {
        const skip = stillDrawn.units - payload.offset;
        if (skip >= String(data ?? '').length) break;   // every unit of it is already drawn
        data = String(data).slice(skip);
        payload = { ...payload, data, offset: stillDrawn.units };
      }
      if (typeof payload.epoch === 'string' && typeof payload.offset === 'number') {
        ptyOffsets.set(sid, { epoch: payload.epoch, units: payload.offset + String(data ?? '').length });
      }
      dispatchEvent('pty:output', sid, data);                            // global (App.tsx mode detection)
      if (listeners.get(`pty:output:${sid}`)?.size) dispatchEvent(`pty:output:${sid}`, data);   // per-session (TerminalView)
      else backlogPty(sid, { kind: 'output', data: String(data ?? '') });
      break;
    }
    case 'pty:reset': {
      // The host cannot continue: clear; the full buffer follows on the same channel.
      const sid: string = payload.sessionId;
      if (typeof payload.epoch === 'string') ptyOffsets.set(sid, { epoch: payload.epoch, units: 0 });
      if (listeners.get(`pty:output:${sid}`)?.size) dispatchEvent(`pty:reset:${sid}`);
      else backlogPty(sid, { kind: 'reset' });
      break;
    }
    case 'hook:event':
      // A native ask announces its resolution BEFORE replying, so hide the one for an answer this page has in
      // flight, or it reads "Answered on the computer".
      if (payload?.type === 'PermissionResolved' && answersInFlight.has(payload?.payload?._requestId)) break;
      dispatchEvent('hook:event', payload);
      break;
    case 'session:destroyed':
      forgetPtySession(payload?.sessionId || payload);
      // exitCode lets the reducer show 'session-died' mid-turn; 0 for older bridges.
      dispatchEvent(
        'session:destroyed',
        payload.sessionId || payload,
        typeof payload?.exitCode === 'number' ? payload.exitCode : 0,
        // What the desktop is showing, for a phone whose conversation went away.
        typeof payload?.focus?.sessionId === 'string' ? payload.focus.sessionId : null,
        // A crashed chat's ids, so Resume reopens it.
        ...(typeof payload?.chat === 'string' ? [payload.resume, payload.chat] : payload?.resume ? [payload.resume] : []),
      );
      break;
    case 'session:replaced':
      // One tab took another's place: a chat was taken to another device, or came back (never the desktop's focus, which session:destroyed's third value means here).
      if (typeof payload?.oldId === 'string' && typeof payload?.newId === 'string') dispatchEvent('session:replaced', payload.oldId, payload.newId, payload.chatId);
      break;
    case 'session:renamed':
      dispatchEvent('session:renamed', payload.sessionId, payload.name);
      break;
    case 'session:meta-changed':
      // set-note has no flag, so forward the raw payload, as preload does.
      dispatchEvent('session:meta-changed', payload.sessionId, { flag: payload.flag, value: payload.value, note: payload.note, title: payload.title });
      break;
    case 'tags:changed':
      dispatchEvent('tags:changed', undefined, payload || {});
      break;
    case 'session:permission-mode':
      // Corrects the optimistic Shift+Tab state; from the Android runtime or the computer's host.
      dispatchEvent('session:permission-mode', payload.sessionId, payload.mode);
      break;
    case 'session:live':
      // The record's shared lines and live facts. Older computers never send it.
      if (payload && typeof payload === 'object') dispatchEvent('session:live', payload);
      break;
    case 'status:data':
      dispatchEvent('status:data', payload);
      break;
    case 'attention:chime':
      dispatchEvent('attention:chime');
      break;
    case 'session:summary':
      // Kept so a late subscriber gets the latest at once.
      if (payload && typeof payload === 'object') { lastSessionSummaries = payload; dispatchEvent('session:summary', payload); }
      break;
    case 'ui:action':
      dispatchEvent('ui:action:received', payload);
      break;
    case 'theme:reload':
      // theme-context's onReload takes the slug alone.
      dispatchEvent('theme:reload', payload?.slug);
      break;
    case 'pages:socket-event':
      remotePages.push(payload);
      break;
    case 'wall:state':
      // The host's wall listener came up after this phone signed in; screens read capabilities on every call.
      applyWallState((window as any).claude, (payload as any)?.wall, wallHostEnv());
      break;
    default:
      if (PLAIN_PUSHES.has(type)) dispatchEvent(type, payload);
  }
}

export function connect(passwordOrToken: string, isToken = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const generation = ++connectionGeneration;
    // One socket at a time: a stale attempt's handlers would write through the shared `ws`. Each handler below
    // is bound to its own socket.
    if (ws) retireSocket(ws);
    setConnectionState('connecting');
    startConnection();
    sendBeforeSignIn = false;
    for (const sid of [...parked.keys()]) releaseParked(sid);   // an old connection's held pushes: the new one refills anyway
    // Decided now: by the time the close arrives the app may be back on its own runtime.
    const localBridge = isAndroidAppPage() && !targetUrl;
    // The local Android bridge's token comes in the page URL, available before JS runs.
    const bridgeToken = new URLSearchParams(location.search).get('bridgeToken');
    // refillPush: we refill on `session:refill`, so the host need not hang up. pieces: we reassemble
    // `remote:piece` frames.
    const authMsg = localBridge && bridgeToken
      ? { type: 'auth', token: bridgeToken, refillPush: true, pieces: true, binary: true }
      : isToken
        ? { type: 'auth', ...splitCredential(passwordOrToken), page: PAGE_LOAD, readyHandshake: true, refillPush: true, pieces: true, binary: true }
        : { type: 'auth', password: passwordOrToken, page: PAGE_LOAD, deviceName: describeThisDevice(), readyHandshake: true, refillPush: true, pieces: true, binary: true, previousDeviceId: deviceRowFor(getWsUrl()) };
    // A browser page came from the computer it talks to, so it may send early requests; the Android app waits
    // until a computer has said it holds them.
    const mayPipeline = !localBridge && (!targetUrl || hostPipelines(getWsUrl()));
    // A saved sign-in and those requests ride the socket's subprotocol names (shared/first-frames.ts), a round
    // trip sooner. Never the password. A computer that declines gets them from onopen.
    let firstFrames: string[] | null = null;
    if (isToken && !localBridge) {
      firstFrames = [JSON.stringify(authMsg)];
      if (mayPipeline) {
        sendBeforeSignIn = true;
        capturing = firstFrames;
        try { startEarlyRequests(generation); } finally { capturing = null; }
      }
    }
    const protocols = firstFrames && firstFrameProtocols(firstFrames);
    const socket = protocols ? new WebSocket(getWsUrl(), protocols) : new WebSocket(getWsUrl());
    ws = socket;
    // A WebView's default Blob cannot be read synchronously.
    socket.binaryType = 'arraybuffer';
    hostBinaryFrames = false;
    const isCurrent = () => generation === connectionGeneration && ws === socket;

    // Whether it ever opened: separates "couldn't reach host" from "closed without an auth reply".
    let didOpen = false;

    // Stuck CONNECTING (network unreachable).
    const connectTimeout = setTimeout(() => {
      if (isCurrent() && socket.readyState === WebSocket.CONNECTING) {
        console.error('[remote-shim] connect timeout to', getWsUrl());
        // Retired too, so its close handler does not also run.
        retireSocket(socket);
        ws = null;
        setConnectionState('disconnected');
        reject(signInError('Your computer took too long to answer.', { kind: 'unreachable' }));
      }
    }, 15_000);
    // An opened connection with no answer to the sign-in would otherwise say "Connecting" for good: nothing
    // else watches a connection in that state.
    let signInTimeout: ReturnType<typeof setTimeout> | undefined;

    socket.onopen = () => {
      if (!isCurrent()) return;
      didOpen = true;
      markConnection('open');
      clearTimeout(connectTimeout);
      signInTimeout = setTimeout(() => {
        if (!isCurrent()) return;
        console.error('[remote-shim] no answer to the sign-in from', getWsUrl());
        retireSocket(socket);
        ws = null;
        setConnectionState('disconnected');
        reject(signInError('Your computer didn’t answer the sign-in.', { kind: 'no-answer' }));
      }, SIGN_IN_TIMEOUT_MS);
      setConnectionState('authenticating');
      if (socket.protocol === TOOK_FRAMES_PROTOCOL) return;   // the computer took them from the opening request
      if (firstFrames) { for (const frame of firstFrames) socket.send(frame); return; }
      socket.send(JSON.stringify(authMsg));
      if (mayPipeline) { sendBeforeSignIn = true; startEarlyRequests(generation); }
    };

    let authResolved = false;
    // A refused credential must not reconnect: repeats trip the host's slowdown for every device.
    let refused = false;

    socket.onmessage = (event) => {
      if (!authResolved) {
        let msg: any;
        try { msg = JSON.parse(event.data); } catch { return; }

        if (msg.type === 'auth:ok') {
          // A late auth:ok from a replaced socket must not rebind the current one.
          if (!isCurrent()) return;
          myDeviceId = msg.deviceId ?? myDeviceId;
          if (typeof msg.deviceId === 'string' && msg.deviceId) rememberDeviceRow(getWsUrl(), msg.deviceId);
          authResolved = true;
          clearTimeout(signInTimeout);
          markConnection('signed-in');
          if (msg.pipelined === true) rememberPipelines(getWsUrl());
          hostBinaryFrames = msg.binaryFrames === true;
          const themeFiles = typeof msg.themeFiles === 'string' && msg.themeFiles.startsWith('/theme-files/') ? msg.themeFiles : null;
          // What this screen may do, before anything announces the connection. Replaced on EVERY auth:ok; an older
          // host gets conservative defaults.
          const bridge = window.claude;
          if (bridge) {
            bridge.capabilities = withWallForThisScreen(normalizeCapabilities(msg.capabilities), wallHostEnv());
            if (themeFiles) {
              bridge.capabilities.themePictures = true;
              // The Android app's page is on another address than the computer, where a mascot's drawing cannot be fetched.
              bridge.capabilities.themeRigs = !targetUrl;
            }
            bridge.protocolVersion = normalizeProtocolVersion(msg.protocolVersion);
          }
          setThemeFilesBase(themeFiles ? absoluteHostUrl(themeFiles) : null);
          // Read by App through `remote.focus`.
          hostFocusSessionId = typeof msg.focus?.sessionId === 'string' ? msg.focus.sessionId : null;
          reconnectDelay = 1000;
          reconnectAttempts = 0;
          // A later drop is the strip's to report.
          savedKeyListener = null;
          savedKeyStopped = false;
          console.log('[remote-shim] auth:ok from', getWsUrl());
          setConnectionState('connected');
          markConnectedForNotices();
          // Remote mode is declared here too, not only in connectToHost (the Android path): a phone browser connects
          // through connect(), and isRemoteMode() gates the classifier, wallpaper and Unpair. The test is the local
          // bridge, since the server tells every client 'desktop'. Static import: a dynamic one lands after mount and
          // makes everything list and fill twice.
          if (!isAndroidLocal()) setConnectionMode('remote');

          // Drain what queued during the cold start.
          flushSendQueue();
          // A different host's positions mean nothing: forget them BEFORE anything asks for a fill.
          readyReconnect = hasConnectedBefore && lastReadyHost === getWsUrl();
          // index.html: reload if the computer updated. A first connection asks only if the page's own check, made while
          // the network was still waking, got no answer. Never over unsaved edits (a parked draft would be lost).
          const checkPage = (window as any).__ycCheckPageVersion;
          if (checkPage && (readyReconnect || !checkPage.answered) && !unsavedEditsNow().length) checkPage();
          pieceParts.clear(); // a half-arrived answer from the last connection never completes
          openedHere.clear(); // every conversation is opened again on this connection
          ptyEarly.clear();
          if (!readyReconnect) { ptyOffsets.clear(); ptyBacklog.clear(); fillCursors.clear(); lastSessionSummaries = null; }
          lastReadyHost = getWsUrl();
          // "Restoring" until App reports; set before the reconnect event, whose listener fills at once.
          beginFillRound();
          if (hasConnectedBefore) rehydrate();
          // On reconnect App's listener is registered, so client:ready goes now; else addListener sends it.
          readySentThisGeneration = false;
          maybeSendClientReady();
          hasConnectedBefore = true;
          reconcileUnknownOutcomes();
          // The secret comes back only at pairing; keep the stored one otherwise.
          const token = msg.secret
            ? `${msg.deviceId}:${msg.secret}`
            : (localStorage.getItem('youcoded-remote-token') ?? msg.deviceId ?? '');
          if (token) localStorage.setItem('youcoded-remote-token', token);
          // The Android app stays 'android' even on its own backend or a computer (which says "electron"). A phone
          // browser becomes 'browser'; a mouse-first one keeps the host's answer.
          {
            const platform = platformAfterHandshake({
              current: (window as any).__PLATFORM__,
              inAndroidApp: isAndroidAppPage(),   // the app's page is https, so no file: test
              preserve: preservePlatform,
              touchFirst: isTouchFirstDevice(),
              hostPlatform: msg.platform,
            });
            if (platform) { (window as any).__PLATFORM__ = platform; markTerminalLayout(); }   // device.ts: styles learn the terminal layout
          }
          // No naming backend (an Android phone on its own) leaves naming controls hidden.
          const naming = (window as any).claude?.sessionNaming;
          if (naming) naming.available = msg.sessionNaming === true;
          resolve(token);
          socket.onmessage = (e) => handleMessage(e.data as string | ArrayBuffer, generation);
        } else if (msg.type === 'auth:failed') {
          if (!isCurrent()) return;
          authResolved = true;
          clearTimeout(signInTimeout);
          refused = true;
          const reason = String(msg.reason || 'refused');
          console.error('[remote-shim] auth:failed', reason);
          // Forget the saved key only if it was the one tried and can never work.
          if (isToken && KEY_IS_DEAD.has(reason)) localStorage.removeItem('youcoded-remote-token');
          setConnectionState('disconnected');
          reject(signInError(msg.reason || 'Sign-in failed', { kind: 'refused', reason, ...(msg.busy === true ? { busy: true } : {}) }));
          socket.close();
        }
        return;
      }

      handleMessage(event.data as string, generation);
    };

    socket.onclose = (event) => {
      clearTimeout(connectTimeout);
      clearTimeout(signInTimeout);
      // A replaced socket must not change the current one's state.
      if (!isCurrent()) return;
      if (!authResolved) {
        const url = getWsUrl();
        const code = event.code;
        const reason = event.reason;
        console.error('[remote-shim] ws closed before auth', { url, code, reason, didOpen });
        setConnectionState('disconnected');
        // didOpen=false usually means no TCP/upgrade handshake (cleartext policy, wrong host, firewall).
        let message: string;
        if (!didOpen && isAndroidAppPage() && !localBridge) {
          // An out-of-date computer refuses the app's page and looks unreachable; one answering a web request is just
          // too old.
          void computerAnswers(url).then((a) => reject(signInError(a ? PHONE_COMPUTER_TOO_OLD : PHONE_COMPUTER_UNREACHABLE, { kind: 'unreachable' }))); return;
        }
        if (!didOpen) {
          message = `Can’t reach your computer at ${url}. Check the address, the port number, and your network (VPN or firewall).`;
        } else if (code === 4029) {
          message = 'Too many failed attempts. Wait a minute and try again.';
        } else if (code === 4000) {
          message = reason || 'Your computer closed the connection during sign-in.';
        } else {
          message = `The connection closed before sign-in finished (code ${code}${reason ? `: ${reason}` : ''}).`;
        }
        reject(signInError(message, { kind: didOpen ? 'closed' : 'unreachable' }));
        return;
      }

      // The local bridge's refusal during start-up says nothing about a saved key.
      if (refused && !localBridge) {
        setConnectionState('disconnected');
        return;
      }

      // Another tab took over with the same key; reconnecting would loop. The Android app is one page, so it
      // reconnects.
      const replaced = event.code === CLOSE_REPLACED && !isAndroidPaired() && !localBridge;
      if (isTerminalClose(event.code) || replaced) suppressReconnectingPhase = true;
      setConnectionState('disconnected');
      suppressReconnectingPhase = false;
      if (localBridge) {
        retryLocalBridge();
      } else if (replaced) {
        takenOver = true;
        noteRefusedAfterConnecting('replaced');
      } else if (isTerminalClose(event.code)) {
        // Unpaired or retired: forget the key and ask once.
        localStorage.removeItem('youcoded-remote-token');
        console.warn('[remote-shim] host refused this device permanently:', event.code, event.reason);
        const why = event.code === 4003 ? 'revoked' : event.code === CLOSE_DEVICE_EXPIRED ? 'expired' : event.code === 4004 ? 'retired' : 'unsupported-version';
        noteRefusedAfterConnecting(why);
        // The phone app has no password screen to move to: without this it sits on the computer's dead screens.
        if (isAndroidAppPage() && targetUrl) fallBackToLocalRuntime(why);
      } else {
        const storedToken = localStorage.getItem('youcoded-remote-token');
        if (storedToken) {
          scheduleReconnect(storedToken);
        }
      }
    };

    socket.onerror = () => {
      // onclose will fire after this
    };
  });
}

/** Close codes meaning "do not come back with this credential"; retrying would trip the host's limiter. */
function isTerminalClose(code: number): boolean {
  return code === 4003 || code === 4004 || code === 4005 || code === CLOSE_DEVICE_EXPIRED; // 4006: signed out after 90 days unused
}

function scheduleReconnect(token: string): void {
  // Keep retrying slowly and keep the pairing, on the Android app too: a sleeping laptop must not unpair it.
  // Only a refusal or disconnectFromHost leaves.
  if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
    reconnectDelay = Math.min(reconnectDelay * 2, 60_000);
    reconnectAttempts = MAX_RECONNECT_ATTEMPTS;
  }

  if (reconnectTimer) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    reconnectAttempts++;
    try {
      await connect(token, true);
    } catch (err) {
      reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
      onSavedKeyAttemptFailed(err, token);
    }
  }, reconnectDelay);
}

function fallBackToLocalRuntime(reason: string): void {
  // Falling back is a settled decision (2026-10-22); doing it without a word is not.
  announce(droppedByComputerNotice(reason), { durationMs: 8000, untilClosed: true });
  // Queued messages were for the computer, and disconnect() is not on this path.
  if (pendingSendQueue.length > 0) {
    console.warn('[remote-shim] discarding', pendingSendQueue.length, 'queued messages on fallback to the local runtime');
    pendingSendQueue = [];
  }
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  reconnectAttempts = 0;
  reconnectDelay = 1000;
  targetUrl = null;
  localStorage.removeItem('youcoded-remote-target');
  localStorage.removeItem('youcoded-remote-token');
  forgetLastChat(true);
  forgetLastComputer();
  forgetConversationPhase();
  // Mode changes with capabilities, on the local runtime's auth:ok.
  // A slow sign-in is tried again (retryLocalBridge sets the mode too), or the phone sits on a dead screen.
  connect('android-local', false).then(() => import('./platform')).then(({ setConnectionMode }) => setConnectionMode('local')).catch(() => retryLocalBridge());
}

function onSavedKeyAttemptFailed(err: unknown, token: string): void {
  const failure = signInFailureOf(err);
  if (failure?.kind === 'refused') {
    savedKeyListener?.({ type: 'refused', reason: failure.reason });
    if (hasConnectedBefore) noteRefusedAfterConnecting(failure.reason);
    if (isAndroidAppPage() && targetUrl) {
      // Only a key that can never work sends the app home; other refusals (remote access off) keep the pairing.
      if (KEY_IS_DEAD.has(failure.reason)) fallBackToLocalRuntime(failure.reason);
      else scheduleReconnect(token);
    }
    return;
  }
  savedKeyListener?.({ type: 'failed', kind: failure?.kind ?? 'closed' });
  if (savedKeyStopped) return;
  scheduleReconnect(token);
}

/** Sign in with the saved key on page load; false = none. It lives here so a failed attempt never deletes
 * the key and is retried. */
export function startSavedKeySignIn(listener: (e: SavedKeySignInEvent) => void): boolean {
  const token = localStorage.getItem('youcoded-remote-token');
  if (!token) return false;
  savedKeyListener = listener;
  savedKeyStopped = false;
  connect(token, true).catch((err) => onSavedKeyAttemptFailed(err, token));
  return true;
}

/** "Try now": skip the backoff. */
export function retrySavedKeyNow(): void {
  const token = localStorage.getItem('youcoded-remote-token');
  if (!token || connectionState === 'connecting' || connectionState === 'authenticating') return;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  savedKeyStopped = false;
  connect(token, true).catch((err) => onSavedKeyAttemptFailed(err, token));
}

/** The key stays; a reload tries it. */
export function stopSavedKeySignIn(): void {
  savedKeyStopped = true;
  savedKeyListener = null;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
}

/** Silence allowed before the wake check calls it dead: a waking radio and tunnel take seconds. */
const WAKE_CHECK_TIMEOUT_MS = 10_000;
/** Away this long, the computer has likely closed the connection (~60 s of missed pings). */
const LONG_AWAY_MS = 45_000;
const HEARTBEAT_INTERVAL_MS = 10_000;
/** Longer than the interval, so a busy connection is never asked. */
const HEARTBEAT_IDLE_MS = 12_000;
/** 20 s, not 5: the computer's app freezes 10–50 s while awake, and reconnecting made sends look failed. A
 * truly lost connection is still replaced, sooner when the phone reports offline. */
const HEARTBEAT_REPLY_MS = 20_000;
/** When to say "Waiting for your computer…". */
const SLOW_AFTER_MS = 5_000;
/** Longer than a request: a send timing out at 30 s was reported failed, then accepted. */
const QUEUE_ACTION_TIMEOUT_MS = 60_000;
let wakeCheckInFlight = false;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

/** The phone woke, refocused or regained network: after sleep it can hold a socket the computer closed, or
 * sit in a long backoff, and every request times out. Down: reconnect now. Up: ask, and replace if silent. */
export function checkConnectionAfterWake(awayMs = 0): void {
  // The phone's own backend: down means start over now (iOS freezes timers); a live one is left alone.
  if (isAndroidLocal()) {
    if (connectionState === 'disconnected' && hasConnectedBefore) retryLocalBridgeNow();
    return;
  }
  if (takenOver) return;
  markWake();
  if (!hasConnectedBefore) {
    // Still on the sign-in screen: network back means try now.
    if (savedKeyListener && !savedKeyStopped && connectionState === 'disconnected') retrySavedKeyNow();
    return;
  }
  const token = localStorage.getItem('youcoded-remote-token');
  if (connectionState === 'connecting' || connectionState === 'authenticating') {
    // An attempt frozen with the page may hang 15 s: start over.
    if (awayMs >= LONG_AWAY_MS && token && !savedKeyStopped) reconnectNow(token);
    return;
  }
  if (connectionState === 'disconnected') {
    if (token && !savedKeyStopped) reconnectNow(token);
    return;
  }
  // Long away: reconnect without asking. The old connection is usually dead and asking costs seconds; a
  // healthy one shows a brief "reconnecting".
  if (awayMs >= LONG_AWAY_MS && ws) {
    abandonSocket(ws);
    if (token && !savedKeyStopped) reconnectNow(token);
    return;
  }
  // Short absence: ask first, the connection is usually still good.
  probeConnection(WAKE_CHECK_TIMEOUT_MS, 'after waking');
}

/** Ask one cheap question and replace the connection if nothing at all comes back in time. */
function probeConnection(timeoutMs: number, why: string): void {
  const socket = ws;
  if (!socket || wakeCheckInFlight) return;
  const token = localStorage.getItem('youcoded-remote-token');
  wakeCheckInFlight = true;
  const generation = connectionGeneration;
  const framesAtSend = framesReceived;
  // Bytes still waiting to leave (a file): the question queues behind them, so silence proves nothing while they move.
  const backlog = socket.bufferedAmount || 0;
  const id = makeRequestId(generation);
  const settle = () => { clearTimeout(timeout); clearTimeout(slowTimer); pending.delete(id); wakeCheckInFlight = false; };
  // Say we are waiting without touching the connection.
  const slowTimer = setTimeout(() => {
    if (generation === connectionGeneration && ws === socket && framesReceived === framesAtSend && !socket.bufferedAmount) setComputerSlow(true);
  }, SLOW_AFTER_MS);
  const timeout = setTimeout(() => {
    settle();
    if (generation !== connectionGeneration || ws !== socket || connectionState !== 'connected') return;
    if (framesReceived > framesAtSend) return;   // the computer is talking: the connection is alive
    if (backlog > 0 && (socket.bufferedAmount || 0) < backlog) uploadMovingAt = Date.now();
    if (Date.now() - uploadMovingAt < UPLOAD_TAIL_MS) return;   // a file is still going out
    console.warn(`[remote-shim] no answer ${why}; replacing the connection`);
    abandonSocket(socket);
    if (token) reconnectNow(token);
  }, timeoutMs);
  // Any answer counts, including "unsupported". Not invoke(): a timed-out check must not be reconciled later.
  pending.set(id, { resolve: settle, reject: settle, timeout, type: 'remote:ping' });
  try {
    socket.send(JSON.stringify({ type: 'remote:ping', id }));
  } catch {
    settle();
    abandonSocket(socket);
    if (token) reconnectNow(token);
  }
}

/** While in front, watch for a connection that stopped answering: taps would otherwise sit 30 s. A page
 * cannot send a protocol ping, so ask only when the computer has gone quiet. */
function startHeartbeat(): void {
  if (heartbeatTimer || isAndroidLocal() || typeof setInterval !== 'function') return;
  lastFrameAt = Date.now();
  heartbeatTimer = setInterval(() => {
    if (connectionState !== 'connected' || !ws) return;
    // A hidden page is the wake check's business.
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (Date.now() - lastFrameAt < HEARTBEAT_IDLE_MS) return;
    probeConnection(HEARTBEAT_REPLY_MS, 'from the computer');
  }, HEARTBEAT_INTERVAL_MS);
}

function stopHeartbeat(): void {
  if (!heartbeatTimer) return;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

/** Drop a dead socket now: handlers first, since closing a dead connection can take long. */
function abandonSocket(socket: WebSocket): void {
  retireSocket(socket);
  if (ws === socket) ws = null;
  setConnectionState('disconnected');
}

function retireSocket(socket: WebSocket): void {
  socket.onopen = null;
  socket.onmessage = null;
  socket.onclose = null;
  socket.onerror = null;
  try { socket.close(); } catch { /* already gone */ }
}

/** Connect now; whatever grew the backoff changed. */
function reconnectNow(token: string): void {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  reconnectDelay = 1000;
  reconnectAttempts = 0;
  connect(token, true).catch((err) => onSavedKeyAttemptFailed(err, token));
}

/** Retry the local bridge with backoff, without limit: it may not be listening yet, and a phone that slept
 * must not stay dead. */
const MAX_LOCAL_RETRY_DELAY_MS = 15_000;
let localRetryCount = 0;
let localRetryTimer: ReturnType<typeof setTimeout> | null = null;

export function retryLocalBridgeNow(): void {
  if (localRetryTimer) { clearTimeout(localRetryTimer); localRetryTimer = null; }
  localRetryCount = 0;
  if (targetUrl || connectionState === 'connected' || connectionState === 'authenticating') return;
  connect('android-local', false).catch(() => retryLocalBridge());
}

export function retryLocalBridge(): void {
  if (localRetryTimer) return;

  const delay = Math.min(500 * Math.pow(2, localRetryCount), MAX_LOCAL_RETRY_DELAY_MS);
  localRetryTimer = setTimeout(async () => {
    localRetryTimer = null;
    // Pointed at a computer since this was scheduled: the phone's own token must not be sent there.
    if (targetUrl) return;
    localRetryCount = Math.min(localRetryCount + 1, 10);
    try {
      await connect('android-local', false);
      localRetryCount = 0; // Reset on success
      // A retry after leaving a computer: the screen is still in that computer's mode.
      if (isAndroidAppPage()) setConnectionMode('local');
    } catch {
      retryLocalBridge(); // Schedule next attempt
    }
  }, delay);
}

function disconnect(): void {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  // A new generation drops frames still buffered from the closing socket.
  connectionGeneration++;
  suppressReconnectingPhase = true;
  if (ws) { ws.close(); ws = null; }
  setConnectionState('disconnected');
  suppressReconnectingPhase = false;
  forgetConversationPhase();
  localStorage.removeItem('youcoded-remote-token');
  // Drop queued messages on every disconnect(), or they flush to the next host. Callers still get their 30 s
  // timeout.
  if (pendingSendQueue.length > 0) {
    console.warn('[remote-shim] discarding', pendingSendQueue.length,
      'queued messages on disconnect');
    pendingSendQueue = [];
  }
}

/** Which connectToHost is current: two can be out to the same address. */
let hostAttempt = 0;

/** Connect to a remote desktop, disconnecting the current host. No Tailscale pre-check: the phone's backend
 * has no `tailscale` program, and an unreachable computer already fails the connect. */
export async function connectToHost(host: string, port: number, password: string): Promise<void> {
  // Checked before disconnecting: ws:// is allowed only to a Tailscale address. `cleartextRefused` stops the
  // sign-in gate retrying.
  if (!isConnectionAllowed(`ws://${host}:${port}/ws`)) throw Object.assign(new Error(TAILSCALE_ONLY_MESSAGE), { cleartextRefused: true });
  const { setConnectionMode } = await import('./platform');

  disconnect();

  for (const entry of pending.values()) {
    clearTimeout(entry.timeout);
    entry.reject(new Error('Server switched'));
  }
  pending.clear();

  // localStorage is written only after auth succeeds.
  targetUrl = `ws://${host}:${port}/ws`;
  const attempt = ++hostAttempt;
  preservePlatform = true;

  try {
    await connect(password, false);
    localStorage.setItem('youcoded-remote-target', targetUrl);
    rememberLastComputer(host, port);
    preservePlatform = false;
    setConnectionMode('remote');
  } catch (err) {
    console.error('[remote-shim] connectToHost failed:', (err as Error)?.message);
    // Clear the queue here: it holds messages for the failed target, queued while 'authenticating', and the
    // pre-auth close path never calls disconnect().
    if (pendingSendQueue.length > 0) {
      console.warn('[remote-shim] discarding', pendingSendQueue.length,
        'queued messages on connectToHost failure fallback');
      pendingSendQueue = [];
    }
    // Left for the phone, or tried again, meanwhile: that choice already connects, and its address must stand.
    if (attempt !== hostAttempt) throw err;
    targetUrl = null;
    preservePlatform = false;
    localStorage.removeItem('youcoded-remote-target');
    connect('android-local', false).catch(() => retryLocalBridge());
    throw err;
  }
}

/** Leave the remote desktop and reconnect to the local bridge. */
export async function disconnectFromHost(): Promise<void> {
  hostAttempt++;
  const { setConnectionMode } = await import('./platform');

  disconnect();

  for (const entry of pending.values()) {
    clearTimeout(entry.timeout);
    entry.reject(new Error('Server switched'));
  }
  pending.clear();

  // getWsUrl() falls back to localhost:9901.
  targetUrl = null;
  localStorage.removeItem('youcoded-remote-target');
  forgetLastChat(true);
  // The person chose to leave: don't return at next launch.
  forgetLastComputer();
  preservePlatform = false;

  try {
    await connect('android-local', false);
  } catch (err) {
    retryLocalBridge();
    throw err;
  }

  setConnectionMode('local');
}

/** Browser file picker; uploads each file to the desktop and returns the desktop paths. */
const canPickHostFiles = (): boolean => normalizeCapabilities(window.claude?.capabilities).pickHostFiles;

async function pickAndUploadFiles(onUploading?: () => void): Promise<string[]> {
  const paths: string[] = [];
  const files = await new Promise<FileList | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    // No `accept` on purpose: the picker must default to all file types.
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', () => {
      resolve(input.files);
      document.body.removeChild(input);
    });
    // WHY the browser's own 'cancel' event and not a focus timer: a browser may report the chosen file well after the
    // page has focus again (a big photo, a slow system picker), and a guess drops it without a word.
    input.addEventListener('cancel', () => {
      resolve(null);
      input.remove();
    });
    input.click();
  });

  if (!files || files.length === 0) return [];
  onUploading?.();

  for (const file of Array.from(files)) {
    const uploaded = await uploadFileToDesktop(file);
    if (uploaded) paths.push(uploaded);
  }
  return paths;
}

function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.onload = () => {
      const url = String(reader.result ?? '');
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** A file goes up as one frame, at whatever speed the link has: a minute, plus room for 25 kB a second. */
const uploadTimeoutMs = (chars: number) => 60_000 + Math.ceil(chars / 25);
/** The computer allows a conversion 60 s (x2t.ts X2T_TIMEOUT_MS) and may have one queued ahead. A dropped connection still
 *  ends the wait at once; giving up early only sent the same work again behind the first. */
function officeWait(cmd: string, args: unknown): { timeoutMs: number; sendWithinMs: number } | undefined {
  const data = (args as { data?: unknown } | null)?.data;
  if (cmd === 'write_editor_bin' && typeof data === 'string') return { timeoutMs: uploadTimeoutMs(data.length), sendWithinMs: REQUEST_TIMEOUT_MS };
  return cmd === 'open_file' || cmd === 'save_file' || cmd === 'recovery_load' ? { timeoutMs: 130_000, sendWithinMs: REQUEST_TIMEOUT_MS } : undefined;
}
/** After the last file byte left the page, how long the network's own buffer may still be emptying ahead of
 *  the heartbeat's question. */
const UPLOAD_TAIL_MS = 60_000;
let uploadMovingAt = 0;

/** Upload one File over 'file:upload'; returns the desktop path or null (a refusal is announced). Shared by
 * Attach and paste so both honour the size cap and remember the preview copy. */
async function uploadFileToDesktop(file: File): Promise<string | null> {
  try {
    // Size check first: reading a huge file freezes the page before the computer refuses it anyway.
    if (file.size > MAX_UPLOAD_BYTES) { announce(UPLOAD_TOO_LARGE_SENTENCE, { durationMs: 5000 }); return null; }
    // FileReader encodes off the script thread; the data: prefix is cut off.
    const base64 = await fileToBase64(file);
    // Longer for a bigger file: an ordinary request's 30 s is not enough to send 25 MB over weak mobile data.
    uploadMovingAt = Date.now();
    const result = await invoke('file:upload', {
      name: file.name,
      data: base64,
      size: file.size,
    }, { timeoutMs: uploadTimeoutMs(base64.length), sendWithinMs: REQUEST_TIMEOUT_MS });
    // A refusal comes back as a sentence; show it rather than drop the file silently.
    if (result?.path) { rememberAttachmentPreview(result.path, file); /* the browser's own copy, for the card's picture */ return result.path; }
    if (typeof result?.error === 'string') announce(result.error, { durationMs: 5000 });
  } catch (err) {
    announceFailed(`attach ${file.name}`, err);
  }
  return null;
}

/** A picture pasted on a phone (the desktop clipboard is unreachable): from the paste event or the browser
 * clipboard. Undefined = nothing to attach. */
async function uploadPastedImage(pasted?: File, onUploading?: () => void): Promise<string | undefined> {
  let file: File | undefined = pasted;
  if (!file) {
    try {
      const items = await navigator.clipboard?.read?.();
      for (const item of items ?? []) {
        const type = item.types.find((t) => t.startsWith('image/'));
        if (!type) continue;
        const blob = await item.getType(type);
        file = new File([blob], `pasted-image.${type.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png'}`, { type });
        break;
      }
    } catch { /* permission refused or unsupported: same as nothing to paste */ }
  }
  if (!file) return undefined;
  // Some browsers give a pasted File a generic name.
  const named = file.name && /\.[a-z0-9]+$/i.test(file.name) ? file : new File([file], `pasted-image.${(file.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '')}`, { type: file.type });
  onUploading?.();
  return (await uploadFileToDesktop(named)) ?? undefined;
}

export function installShim(): void {
  // The Android app's own pushes (voice words) arrive through its host object, not the socket.
  setAndroidHostEventSink((type, payload) => dispatchEvent(type, payload));
  // Wake checks: see checkConnectionAfterWake. Guarded for pages without a DOM.
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    // How long the page was hidden decides how long the wake check waits (LONG_AWAY_MS).
    let hiddenAt: number | null = null;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') { hiddenAt ??= Date.now(); return; }
      const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
      hiddenAt = null;
      checkConnectionAfterWake(away);
    });
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => checkConnectionAfterWake());
    // Network gone: say "Reconnecting" now and keep trying.
    window.addEventListener('offline', () => {
      if (connectionState !== 'connected' || !ws || isAndroidLocal()) return;
      abandonSocket(ws);
      const token = localStorage.getItem('youcoded-remote-token');
      if (token && !savedKeyStopped) scheduleReconnect(token);
    });
    // A back/forward-cache restore keeps the old socket.
    window.addEventListener('pageshow', (e) => { if ((e as PageTransitionEvent).persisted) checkConnectionAfterWake(); });
  }
  // Android (file://) always starts local: a stale remote target could point at a dead server.
  if (isAndroidAppPage()) {
    localStorage.removeItem('youcoded-remote-target');
    localStorage.removeItem('youcoded-remote-token');
  } else {
    // Restore the remote target after a reload.
    const savedTarget = localStorage.getItem('youcoded-remote-target');
    if (savedTarget) {
      targetUrl = savedTarget;
      preservePlatform = true; // Will be set on next auth:ok
      // Synchronous, for a correct first paint.
      import('./platform').then(({ setConnectionMode }) => setConnectionMode('remote'));
    }
  }

  const shared = bridgeMethods({ call: invoke });
  (window as any).claude = {
  setFavorites: shared.setFavorites,
  getIncognito: shared.getIncognito,
  setIncognito: shared.setIncognito,
    // Conservative until auth:ok says more.
    // The Android app draws setup before its own assistant can say what it offers.
    capabilities: { ...(startsOnSetup() ? ANDROID_LOCAL_CAPABILITIES : REMOTE_SCREEN_CAPABILITIES) },
    protocolVersion: 0,
    // Always null: the label describes the local dev instance.
    devLabel: null,
    // `available` starts FALSE until probed: a phone on its own has no naming backend, and controls that only
    // then fail are worse than none.
    sessionNaming: {
      ...shared.sessionNaming,
      available: false,
      set: (value: unknown) => unwrapRemote(invoke('session-naming:set', { value })),
      rename: (sessionId: string, title: string) =>
        unwrapRemote(invoke('session-naming:rename', { sessionId, title })),
    },
    session: {
      ...shared.session,
      // The Android router refuses these; a paired desktop admits them.
      handoff: shared.session.handoff,
      create: (opts: any) => invoke('session:create', withStartSize(opts)),   // the size it will keep: terminal-hidden-size.ts
      // The ONE way a conversation is filled (host: main/session-open.ts): sends `have` and the terminal position,
      // gets a page or the missed events; the caller applies it, then `play`s its pushes.
      open: (req: { sessionId: string; claudeSessionId?: string; projectSlug?: string; fresh?: boolean }) => openSessionRemote(req),
      // Ends an `open` watch; the position is kept so reopening resumes.
      unwatch: (sessionId: string) => {
        // Frames in flight are dropped too.
        openedHere.delete(sessionId);
        ptyEarly.delete(sessionId);
        return invoke('session:unwatch', { sessionId });
      },
      play: (pushes: Array<{ type: string; payload: unknown }>) => playPushes(pushes),
      // Fires in the phone app too: its own backend watches chats your other devices run.
      onWatchState: (cb: (e: any) => void) => {
        const handler = addListener('session:watch-state', (p: any) => cb(p));
        return () => removeListener('session:watch-state', handler);
      },
      // `session:refill`: a fill never completed on the computer, so App fills again.
      onRefill: (cb: (sessionId: string) => void) => {
        const handler = addListener('session:refill', (p: { sessionId?: unknown }) => { if (typeof p?.sessionId === 'string') cb(p.sessionId); });
        return () => removeListener('session:refill', handler);
      },
      list: () => takeEarlyList() ?? invoke('session:list'),
      // Shape parity with preload; the host ignores it.
      noteSelected: (_sessionId: string | null) => {},
      canSend: () => ws?.readyState === WebSocket.OPEN && connectionState === 'connected',
      sendInput: (sessionId: string, text: string, notice?: 'model-switch', sendId?: string) => (noteSendEpoch(sessionId, sendId), fire('session:input', { sessionId, text, notice, sendId })),
      queue: { action: (sessionId: string, action: import('../shared/conversation-queue-channel-types').ConversationQueueAction) => {
        return (action.kind === 'enqueue' && noteSendEpoch(sessionId,action.payload.sendId), invoke('session:queue-action', { sessionId, action }, { timeoutMs: QUEUE_ACTION_TIMEOUT_MS }));
      } },
      control: (sessionId: string, request: import('../shared/claude-control-types').ClaudeControlRequest) => {
        if (request.kind === 'send-text') noteSendEpoch(sessionId, request.sendId);
        // /compact answers only when the summary is written, so wait out the computer's backstop plus queueing.
        const compact = request.kind === 'command' && request.command === 'compact';
        return invoke('session:claude-control', { sessionId, request }, compact ? { timeoutMs: COMPACT_CONTROL_TIMEOUT_MS + 2 * 60_000 } : undefined);
      },
      // Ask under the epoch each message was SENT with (`sendEpochs`): after a restart the current epoch would
      // wrongly say "not received".
      sendOutcomes: async (sessionId: string, ids: string[]) => {
        // An id with no recorded epoch gets "unknown".
        const groups = new Map<string | undefined, string[]>();
        for (const id of ids) { const e = sendEpochs.get(id); groups.set(e, [...(groups.get(e) ?? []), id]); }
        let epoch: string | null = null; const outcomes: Record<string, 'received' | 'not-received' | 'unknown'> = {};
        const replies = await Promise.all([...groups].map(([e, group]) => invoke('session:send-outcomes', { sessionId, ids: group, ...(e ? { epoch: e } : {}) })));
        for (const r of replies) { epoch = r?.epoch ?? epoch; Object.assign(outcomes, r?.outcomes ?? {}); }
        return { epoch, outcomes };
      },
      resize: (sessionId: string, cols: number, rows: number) => fire('session:resize', { sessionId, cols, rows }),
      signalReady: (sessionId: string) => fire('session:terminal-ready', { sessionId }),
      noteSendRefused: (_sessionId: string, _reason: string) => {},
      // No-op: flow control belongs to the desktop's own window; a slow phone must not stall it.
      ackOutput: (_sessionId: string, _chars: number) => {},
      // A phone must not resize the desktop's terminal.
      requestRepaint: (_sessionId: string) => {},
      // Only somebody at the computer counts as looking at the computer's terminal.
      terminalLooked: (_sessionId: string) => {},
      // Tracked so its own resolution is not shown as "answered elsewhere" (see hook:event).
      respondToPermission: (requestId: string, decision: object) => {
        answersInFlight.add(requestId);
        return invoke('permission:respond', { requestId, decision }).finally(() => { answersInFlight.delete(requestId); });
      },
    },
    // Args are wrapped as objects for this transport; preload passes them positionally.
    tags: shared.tags,
    on: {
      sessionCreated: (cb: Callback) => addListener('session:created', cb),
      sessionDestroyed: (cb: Callback) => addListener('session:destroyed', cb),
      sessionReplaced: (cb: Callback) => addListener('session:replaced', cb),
      ptyOutput: (cb: Callback) => addListener('pty:output', cb),
      ptyOutputForSession: (sessionId: string, cb: (data: string) => void) => {
        const channel = `pty:output:${sessionId}`;
        const handler = addListener(channel, cb);
        return () => removeListener(channel, handler);
      },
      // Register BEFORE ptyOutputForSession: the backlog drains on the output listener.
      ptyResetForSession: (sessionId: string, cb: () => void) => {
        const channel = `pty:reset:${sessionId}`;
        const handler = addListener(channel, cb);
        return () => removeListener(channel, handler);
      },
      // A late subscriber is told the current phase at once.
      remoteConversationStatus: (cb: Callback) => {
        const handler = addListener('remote:conversation-status', cb);
        if (conversationPhase) cb({ phase: conversationPhase });
        return () => removeListener('remote:conversation-status', handler);
      },
      hookReplayComplete: subscribe('hook:replay-complete'),
      hookEvent: (cb: Callback) => addListener('hook:event', cb),
      statusData: (cb: Callback) => addListener('status:data', cb),
      // A phone draws dots and sounds from these, having no events for unwatched conversations. A late subscriber
      // gets the latest.
      attentionChime: subscribe('attention:chime'),
      sessionSummary: (cb: Callback) => {
        const handler = addListener('session:summary', cb);
        if (lastSessionSummaries) cb(lastSessionSummaries);
        return () => removeListener('session:summary', handler);
      },
      sessionRenamed: (cb: Callback) => addListener('session:renamed', cb),
      // Returns the cb so off() can remove it.
      sessionMoved: (cb: Callback) => addListener('session:moved', cb),
      // Return unsubscribe fns so off() cleanup works, as in preload.
      sessionMetaChanged: subscribe('session:meta-changed'),
      tagsChanged: subscribe('tags:changed'),
      specialistEvent: subscribe('specialists:event'),
      shellEvent: subscribe('native:shell-event'),
      agySideUpdate: subscribe('agy:side-update'),
      sessionPermissionMode: (cb: Callback) => addListener('session:permission-mode', cb),
      sessionLive: subscribe('session:live'),
      uiAction: (cb: Callback) => addListener('ui:action:received', cb),
      transcriptEvent: (cb: (event: import('../shared/types').TranscriptEvent) => void) => addListener('transcript:event', cb),
    },
    skills: shared.skills,
    commands: shared.commands,
    integrations: shared.integrations,
    // Android wraps the platform in {platform}; normalize to one union.
    getPlatform: async (): Promise<'darwin' | 'win32' | 'linux' | 'android'> => {
      const result = await invoke('platform:get');
      if (typeof result === 'string') return result as any;
      if (result && typeof result === 'object' && 'platform' in result) {
        return (result as any).platform;
      }
      return 'linux'; // degenerate fallback; shouldn't hit in practice
    },
    marketplace: shared.marketplace,
    // Account: same shape as preload, args wrapped. signedIn/user/signOut have no ApiResult wrapper.
    account: shared.account,
    // Every method returns ApiResult so the renderer sees .status.
    social: {
      ...shared.social,
      onPresenceEvent: subscribe('social:presence-event'),
    },
    marketplaceApi: shared.marketplaceApi,
    // Theme: marketplace methods only.
    theme: {
      ...shared.theme,
      list: () => invoke('theme:list').catch(() => []),
      readFile: (slug: string) => invoke('theme:read-file', { slug }).catch(() => null),
      writeFile: (slug: string, content: string) => invoke('theme:write-file', { slug, content }).catch(() => {}),
      // theme-context calls this with the slug to refresh when a theme changes.
      onReload: subscribe('theme:reload'),
      marketplace: {
        ...shared.theme.marketplace,
        // On IPC failure degrade to unknown, so the UI shows "couldn't verify".
        resolvePublishState: (slug: string) =>
          invoke('theme-marketplace:resolve-publish-state', { slug })
            .catch((err: any) => ({ kind: 'unknown', reason: err?.message ?? 'IPC failed' })),
        refreshRegistry: () =>
          invoke('theme-marketplace:refresh-registry').catch(() => null),
      },
    },
    dialog: {
      // WHY `|| !isAndroidAppPage()`: a browser opened straight on the computer's address never has a targetUrl,
      // and must not ask the computer to open its own picker (refused).
      openFile: (anchor?: Element | null, onUploading?: () => void) => (targetUrl || !isAndroidAppPage())
        // Remote: this device's files (uploaded) or the computer's own. An older computer cannot list its files.
        ? (canPickHostFiles() ? requestHostPick({ kind: 'files', anchor, fromDevice: () => pickAndUploadFiles(onUploading) }) : pickAndUploadFiles(onUploading))
        // The phone's backend has no screen (its dialog always cancels); the app owns the system picker.
        // A failure rejects, so the caller says Attach did not work; cancelling answers with nothing.
        : hasAndroidHost() ? invokeAndroidHost('android:pick-files').then((r: any) => r?.paths ?? [])
        : invoke('dialog:open-file')             // Local Android — native file picker
            .then((r: any) => r?.paths ?? r ?? []),
      // A file dropped on the box: a browser File has no path to hand over, so it is uploaded like an attached one.
      uploadFile: uploadFileToDesktop,
      // Only ever the computer's folders: a project lives there.
      openFolder: () => canPickHostFiles()
        ? requestHostPick({ kind: 'folder' }).then((picked) => picked[0] ?? null)
        : invoke('dialog:open-folder').catch(() => null),
      openSound: () => invoke('dialog:open-sound').catch(() => null),
      // Over remote, upload the pasted picture. `
      // 
      //  !isAndroidAppPage()`: a phone browser with no saved target is
      // remote too. Local Android has no upload route.
      saveClipboardImage: async (file?: File, onUploading?: () => void): Promise<string | null | undefined> => (targetUrl || !isAndroidAppPage()) ? uploadPastedImage(file, onUploading) : undefined,
    },
    shell: {
      // Same URL as desktop's OPEN_CHANGELOG. Through the bridge: the iPhone shell drops window.open.
      openChangelog: async () => {
        await (window as any).claude.shell.openExternal('https://github.com/itsdestin/youcoded/blob/master/CHANGELOG.md');
      },
      // In the Android app go through the bridge: window.open from a promise callback is a no-op there. Elsewhere
      // open the tab directly, with nothing awaited first, or the browser blocks it.
      openExternal: async (url: string) => {
        if (isAndroidLocal()) {
          try {
            await invoke('shell:open-external', { url });
            return;
          } catch { /* fall through — an older host without the handler */ }
        }
        openTab(url);
      },
      showItemInFolder: async () => {},
      // A phone cannot read the computer's clipboard or pick a save place.
      pictureAction: async () => ({ ok: false, reason: 'not-on-this-device' }),
      openPath: async () => '',
    },
    update: {
      ...shared.update,
      // Stubs for preload's update channels. tests/update-install-ipc.test.ts reads these names from this
      // comment: 'update:download', 'update:cancel', 'update:launch', 'update:progress',
      // 'update:get-cached-download', 'update:restart-to-update'.
      download: async () => {
        throw new Error('remote-unsupported');
      },
      cancel: async (_jobId: string) => ({ success: false }),
      launch: async (_jobId: string, _filePath: string) => ({
        success: false as const,
        error: 'remote-unsupported' as const,
      }),
      getCachedDownload: async (_version: string) => null,
      // Installs on THIS computer, never from a phone or browser.
      restartToUpdate: async () => ({ restarting: false }),
      // update:install-progress is desktop-only.
      onInstallProgress: (_handler: (ev: import('../shared/update-install-types').UpdateInstallProgressEvent) => void) => () => {},
      onProgress: (_handler: (ev: any) => void) => {
        return () => {};
      },
    },
    remote: {
      ...shared.remote,
      // No push channel yet, so the unsubscribe is a no-op.
      onStatus: () => () => {},
      devices: {
        ...shared.remote.devices,
        list: () => invoke('remote:devices:list').then((r: { devices?: unknown[] }) => r?.devices ?? []),
      },
      broadcastAction: (action: any) => fire('ui:action', action),
      // Refresh, and App's fill report.
      rehydrate: () => requestRehydrate(),
      focus: () => hostFocusSessionId,
      reportFill: (report: { round?: number; failed?: number }) => reportFill(report),
    },
    model: shared.model,
    appearance: {
      ...shared.appearance,
      getFavoriteThemes: () => invoke('appearance:get-favorite-themes', {}),
      // A phone is one more window on the computer's appearance: changes go there, and come back as
      // appearance:sync.
      broadcast: (prefs: Record<string, any>) => { fire('appearance:broadcast', prefs); },
      onSync: subscribe('appearance:sync'),
    },
    defaults: shared.defaults,
    analytics: shared.analytics,
    settings: {
      ...shared.settings,
      takeRepairNotice: () => invoke('settings:repair-notice').catch(() => null), // an older computer refuses it, which reads as no notice
    },
    modes: shared.modes,
    sync: {
      ...shared.sync,
      // Full sync over cellular: 10 min.
      force: () => invoke('sync:force', undefined, { timeoutMs: 10 * 60_000 }),
      setup: {
        ...shared.sync.setup,
        // OAuth waits on the user; 4 min so this does not cut Android's own timeout short.
        authGdrive: (existingRemote?: string) => invoke('sync:setup:auth-gdrive', existingRemote ? { existingRemote } : undefined, { timeoutMs: 4 * 60_000 }),
        authGithub: () => invoke('sync:setup:auth-github', undefined, { timeoutMs: 4 * 60_000 }),
      },
    },
    // Same shape as preload; onEvent returns an unsubscribe.
    syncSpaces: {
      ...shared.syncSpaces,
      onEvent: subscribe('syncspaces:event'),
    },
    // Device-flow auth runs on the host; the token never crosses the socket.
    github: {
      ...shared.github,
      onConnectDone: subscribe('github:connect-done'),
    },
    folders: shared.folders,
    artifacts: {
      ...shared.artifacts,
      listProjectsIndex: (opts?: { withCounts?: boolean }) =>
        invoke('artifacts:list-projects-index', opts ?? {}),
      // Over the phone's preview ceiling the host answers too-large. `opts.raw`: a host that said `binaryFrames`
      // returns bytes; others are not asked and return base64.
      readBinary: (absolutePath: string, opts?: { raw?: boolean; attachment?: boolean }) =>
        invoke('artifacts:read-binary', opts?.attachment === true ? { absolutePath, raw: opts.raw === true && hostBinaryFrames, attachment: true }
          : opts?.raw === true && hostBinaryFrames ? { absolutePath, raw: true } : { absolutePath }),
      // The host mints a link bound to this socket; <a download> saves it without displaying. A refusal is data,
      // so not in REJECT_ON_NOT_OK.
      download: async (absolutePath: string, opts?: { projectRoot?: string; artifactId?: string }) => {
        const res = await invoke('artifacts:download', { absolutePath, ...opts });
        if (!res || res.ok !== true || typeof res.url !== 'string') return res;
        // WHY not a browser download on the phone alone: the page cannot say when one ends. The app reads the same
        // link from its own backend (so the same rules decide) and streams it into Downloads.
        if (isAndroidLocal() && phoneOs() === 'android') {
          const saved = await invokeAndroidHost('android:save-download', { url: `${localBridgeUrl().replace(/^ws/, 'http')}${res.url}` }, SAVE_TIMEOUT_MS);
          return { ...res, name: saved?.name ?? res.name };
        }
        const url = absoluteHostUrl(res.url);
        openAsDownload(url, typeof res.name === 'string' ? res.name : '');
        return { ...res, url };
      },
      onChanged: subscribe('artifacts:changed'),
    },
    pages: remotePages.bridge,
    pageShare: remotePageShare,
        // Task 20: a phone's browser and the Android app's own backend frame the host's second-port listener (remote-wall.ts).
    wall: makeRemoteWallBridge(invoke, wallHostEnv),
    // Automations (pages-finish step 4) — the same shape as preload.ts's `automations`.
    automations: {
      // WHY the array check: a host that refuses these (a paired phone, for now) answers with a small
      // object, and the screens read a list. An empty list is the honest "nothing to show here".
      list: () => invoke('automations:list').then((r) => (Array.isArray(r) ? r : [])),
      runs: (id: string) => invoke('automations:runs', { id }).then((r) => (Array.isArray(r) ? r : [])),
      save: (job: any) => invoke('automations:save', { job }),
      setEnabled: (id: string, enabled: boolean) => invoke('automations:set-enabled', { id, enabled }),
      runNow: (id: string) => invoke('automations:run-now', { id }),
      stop: (id: string) => invoke('automations:stop', { id }),
      answer: (id: string, allow: boolean, note?: string, fromNowOn?: boolean, question?: string) => invoke('automations:answer', { id, allow, note, fromNowOn, question }),
      remove: (id: string) => invoke('automations:remove', { id }),
      transcript: (id: string, runId: string, before?: number) => invoke('automations:transcript', { id, runId, before }),
      pageStart: (pageId: string, how: { job?: string; event?: string; data?: string }) => invoke('automations:page-start', { pageId, ...how }),
      onChanged: (cb: (jobs: any[]) => void) => {
        const handler = addListener('automations:changed', (jobs: any) => cb(jobs));
        return () => removeListener('automations:changed', handler);
      },
      onProposed: (cb: (draft: any) => void) => {
        const handler = addListener('automations:proposed', (draft: any) => cb(draft));
        return () => removeListener('automations:proposed', handler);
      },
    },
    // Same shape as preload's docComments.
    docComments: {
      ...shared.docComments,
      onChanged: subscribe('docComments:changed'),
    },
    git: {
      ...shared.git,
      onChanged: subscribe('git:changed'),
    },
    // A paired phone edits files; the other members still invoke, so the call is refused rather than "not a function".
    office: {
      ...shared.office,
      ...officeAtHost({ ...shared.office, invoke: (token, cmd, args) => invoke('office:invoke', { token, cmd, args }, officeWait(cmd, args)), onChanged: subscribe('office:changed') }, () => (targetUrl ? new URL(targetUrl).hostname : location.hostname)),
      onCommentsRequest: subscribe('office:comments-request'),
      commentsAnswer: (id: string, result: unknown, token: string) => { fire('office:comments-answer', { id, result, token }); },
      commentsChanged: (token: string) => { fire('office:comments-changed', { token }); },
    },
    // Literal 'project:*' strings are required by the IPC parity test.
    project: shared.project,
    // Refused on a phone: the file and the folder are the computer's.
    chatImport: shared.chatImport,
    // The server reads named fields, never positional arguments.
    chatsearch: shared.chatsearch,
    // Voice typing, the PHONE's half. Written unconditionally at this indentation because the contract scan
    // (tests/mock-shim-window.test.ts) looks for it; it is DELETED at the end when not in the Android app. No `sendAudio` / `micAccess` on purpose: Android owns the microphone and its permission, so callers
    // check `typeof bridge.sendAudio` (.claude/rules/ipc-bridge.md).
    voiceVocabulary: {
      get: (): Promise<string[]> => Promise.reject(new Error('Custom voice vocabulary is only available on the desktop.')),
      save: (_phrases: string[]): Promise<void> => Promise.reject(new Error('Custom voice vocabulary is only available on the desktop.')),
    },
    voice: {
      // The phone's own speech engine through its host object, never the socket: paired to a computer or not, it only
      // puts words in this screen's message box.
      status: (): Promise<VoiceReadiness> => invokeAndroidHost('voice:status'),
      download: (): Promise<void> => invokeAndroidHost('voice:download'),
      cancelDownload: (): Promise<void> => invokeAndroidHost('voice:download', { cancel: true }),
      start: (): Promise<void> => invokeAndroidHost('voice:start'),
      stop: (): Promise<void> => invokeAndroidHost('voice:stop'),
      cancel: (): Promise<void> => invokeAndroidHost('voice:cancel'),
      onEvent: (cb: (e: unknown) => void) => {
        const handler: Callback = (payload: any) => cb(payload);
        addListener('voice:event', handler);
        return () => removeListener('voice:event', handler);
      },
    },
    // Android hardware back: notifyStackState says whether anything can be dismissed; onBack returns an
    // unsubscribe.
    system: {
      notifyStackState: (empty: boolean) => {
        // The back button is the app's, so it goes to the app, not the backend.
        if (hasAndroidHost()) void invokeAndroidHost('system:notify-stack-state', { empty }).catch(() => {});
      },
      onBack: (cb: () => void) => {
        const handler: Callback = () => cb();
        addListener('system:back', handler);
        return () => removeListener('system:back', handler);
      },
    },
    // Mirrors preload's dev namespace; DevelopmentPopup crashes without it.
    dev: shared.dev,
    // A browser never runs the computer's setup: COMPLETE. The Android app's backend is on the phone, so its
    // setup is real.
    firstRun: {
      getState: () => isAndroidLocal() ? invoke('first-run:state') : Promise.resolve({ currentStep: 'COMPLETE' }),
      retry: () => isAndroidLocal() ? invoke('first-run:retry') : Promise.resolve(),
      // Same widened type as preload's (FirstRunState['authMode']).
      startAuth: (mode: FirstRunState['authMode']) => isAndroidLocal() ? invoke('first-run:start-auth', { mode }) : Promise.resolve(),
      submitApiKey: (key: string, service?: string) => isAndroidLocal() ? invoke('first-run:submit-api-key', { key, service }) : Promise.resolve(),
      cancelAuth: () => isAndroidLocal() ? invoke('first-run:cancel-auth') : Promise.resolve(),
      skip: () => isAndroidLocal() ? invoke('first-run:skip') : Promise.resolve(),
      continueWithoutGit: () => isAndroidLocal() ? invoke('first-run:continue-without-git') : Promise.resolve(),
      // The band describes the host's first download, which a phone cannot read.
      localSetup: () => Promise.resolve(null),
      connectLocalApp: (_baseUrl: string, _name: string) => Promise.resolve({ ok: false, message: 'Setup runs on the computer itself.' }),
      localDownload: () => Promise.resolve(null),
      resumeLocalDownload: () => Promise.resolve(),
      onStateChanged: (cb: Callback) => {
        if (!isAndroidLocal()) return () => {};
        addListener('first-run:state', cb);
        return () => removeListener('first-run:state', cb);
      },
    },
    // The phone's own business (saved computers, camera, version), so it goes to the app, never the socket. A
    // browser tab gets defaults.
    android: {
      getAbout: () => hasAndroidHost() ? invokeAndroidHost('android:get-about') : Promise.resolve({ version: '', build: '' }),
      getPairedDevices: () => hasAndroidHost() ? invokeAndroidHost('android:get-paired-devices') : Promise.resolve([]),
      savePairedDevice: (device: { name: string; host: string; port: number; password: string }) =>
        hasAndroidHost() ? invokeAndroidHost('android:save-paired-device', device) : Promise.resolve(),
      removePairedDevice: (host: string, port: number) =>
        hasAndroidHost() ? invokeAndroidHost('android:remove-paired-device', { host, port }) : Promise.resolve(),
      scanQr: () => hasAndroidHost() ? invokeAndroidHost('android:scan-qr') : Promise.resolve(null),
      // Android's share sheet for one of the phone's own files (components/artifact-views/download-file.ts).
      shareFile: (path: string): Promise<{ ok: boolean; reason?: string }> => hasAndroidHost() ? invokeAndroidHost('android:share-file', { path }) : Promise.resolve({ ok: false }),
      // What another app shared into this one, once (hooks/use-shared-into-app.ts).
      takeShared: (): Promise<SharedIn | null> => hasAndroidHost() ? invokeAndroidHost('android:take-shared') : Promise.resolve(null),
      // Paths the message box can send. Connected to a computer, the phone's own paths mean nothing there, so the
      // bytes go up the same way Attach's do.
      sharedPaths: async (files: SharedFile[]): Promise<string[]> => {
        const list = Array.isArray(files) ? files : [];
        if (!targetUrl) return list.map((f) => f.path);
        const paths: string[] = [];
        for (const f of list) {
          try {
            const res = await fetch(f.url);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const blob = await res.blob();
            const uploaded = await uploadFileToDesktop(new File([blob], f.name, { type: blob.type }));
            if (uploaded) paths.push(uploaded);
          } catch (err) {
            announceFailed(`attach ${f.name}`, err);
          }
        }
        return paths;
      },
      // Ask the app: the backend looks for a `tailscale` program the phone lacks. `on: null` = unknown.
      tailscaleStatus: (): Promise<{ on: boolean | null }> => hasAndroidHost() ? invokeAndroidHost('android:tailscale-status') : Promise.resolve({ on: null }),
      openTailscale: (): Promise<{ opened: boolean }> => hasAndroidHost() ? invokeAndroidHost('android:open-tailscale') : Promise.resolve({ opened: false }),
    },
    off: (channel: string, handler: Callback) => removeListener(channel, handler),
    getFavorites: () => invoke('favorites:get'),
    // Paired: the desktop's Electron zoom; otherwise CSS.
    zoom: (() => {
      let cssZoomLevel = 0; // Electron's logarithmic scale
      const STEP = 0.5;
      const MIN = -3;
      const MAX = 5;
      const toPercent = (level: number) => Math.round(Math.pow(1.2, level) * 100);
      const applyCSS = (level: number) => {
        const scale = Math.pow(1.2, level);
        document.documentElement.style.transform = level === 0 ? '' : `scale(${scale})`;
        document.documentElement.style.transformOrigin = 'top left';
        document.documentElement.style.width = level === 0 ? '' : `${100 / scale}%`;
        document.documentElement.style.height = level === 0 ? '' : `${100 / scale}%`;
      };
      return {
        zoomIn: () => {
          if (targetUrl) return invoke('zoom:in');
          cssZoomLevel = Math.min(cssZoomLevel + STEP, MAX);
          applyCSS(cssZoomLevel);
          return Promise.resolve(toPercent(cssZoomLevel));
        },
        zoomOut: () => {
          if (targetUrl) return invoke('zoom:out');
          cssZoomLevel = Math.max(cssZoomLevel - STEP, MIN);
          applyCSS(cssZoomLevel);
          return Promise.resolve(toPercent(cssZoomLevel));
        },
        reset: () => {
          if (targetUrl) return invoke('zoom:reset');
          cssZoomLevel = 0;
          applyCSS(0);
          return Promise.resolve(100);
        },
        get: () => {
          if (targetUrl) return invoke('zoom:get');
          return Promise.resolve(toPercent(cssZoomLevel));
        },
      };
    })(),
    // Detach is desktop-only: no-op stubs; dropResolve null falls through to local reorder.
    detach: {
      getDirectory: () => Promise.resolve({ leaderWindowId: -1, windows: [] }),
      onDirectoryUpdated: (_cb: (dir: any) => void) => () => {},
      onLeaderChanged: (_cb: (id: number) => void) => () => {},
      onOwnershipAcquired: (_cb: (p: any) => void) => () => {},
      onOwnershipLost: (_cb: (p: any) => void) => () => {},
      onCrossWindowCursor: (_cb: (p: any) => void) => () => {},
      detachStart: (_p: any) => {},
      dragStarted: (_p: any) => {},
      dragEnded: () => {},
      dragDropped: (_p: any) => {},
      dragAdopt: (_p: any) => {},
      releaseStuckDrag: () => {},
      focusAndSwitch: (_p: any) => {},
      openDetached: (_p: any) => {},
      // No second window here, but App calls it on mount, so the key must exist.
      claimPending: () => Promise.resolve([] as any[]),
      // A REAL call: paging is the only way back through a long conversation.
      requestTranscriptPage: (req: { sessionId: string; beforeCursor?: unknown; claudeSessionId?: string; projectSlug?: string; toEnd?: boolean }) =>
        invoke('transcript:page', {
          sessionId: req.sessionId,
          beforeCursor: req.beforeCursor ?? null,
          ...(req.toEnd ? { toEnd: true } : {}),
          claudeSessionId: req.claudeSessionId,
          projectSlug: req.projectSlug,
        }),
      dropResolve: () => Promise.resolve({ targetWindowId: null as number | null }),
    },
    // The buddy is desktop-only: actions throw so a stray remote call is loud (guard new shared call sites);
    // listeners are no-ops.
    buddy: {
      show: () => { throw new Error('Buddy is desktop-only in this version'); },
      hide: () => { throw new Error('Buddy is desktop-only in this version'); },
      toggleChat: () => { throw new Error('Buddy is desktop-only in this version'); },
      setSession: () => { throw new Error('Buddy is desktop-only in this version'); },
      toggleChatSize: () => { throw new Error('Buddy is desktop-only in this version'); },
      getViewedSession: () => { throw new Error('Buddy is desktop-only in this version'); },
      // No-op: drag handlers fire constantly.
      moveMascot: (_t: { localDx: number; localDy: number }) => { /* desktop-only */ },
      onAttentionSummary: () => () => { /* no-op unsubscribe */ },
      // No-ops: these fire from pointer handlers.
      dragEnded: () => { /* desktop-only */ },
      mascotHit: () => { /* desktop-only — fires from pointer moves, so never throws */ },
      openMain: () => { throw new Error('Buddy is desktop-only in this version'); },
      dismiss: () => { throw new Error('Buddy is desktop-only in this version'); },
      getStatus: () => { throw new Error('Buddy is desktop-only in this version'); },
      onStatusChanged: () => () => { /* no-op unsubscribe */ },
      onBarState: () => () => { /* no-op unsubscribe */ },
      onMascotState: () => () => { /* no-op unsubscribe */ },
      onChatState: () => () => { /* no-op unsubscribe */ },
      onChatSize: () => () => { /* no-op unsubscribe */ },
      onFocusSession: () => () => { /* no-op unsubscribe */ },
      onSeenInBuddy: () => () => { /* no-op unsubscribe: the buddy is a desktop window */ },
      // Linux/KDE buddy helper: answered locally, since asking the desktop would describe its screen and offer to
      // change a machine the user is not looking at. needed:false hides the UI; the two writes throw.
      helperStatus: async () => ({ needed: false, supported: false, installed: false }),
      installHelper: () => { throw new Error('Buddy is desktop-only in this version'); },
      removeHelper: () => { throw new Error('Buddy is desktop-only in this version'); },
    },
    attention: {
      report: () => { /* no-op: buddy attention summary is desktop-only */ },
      // Resolves empty, not throws: App calls it on mount; dots come from status:data.
      presence: (payload: unknown) => { fire('attention:presence', payload); },
      getSummary: () => Promise.resolve({ anyNeedsAttention: false, perSession: {} }),
    },
    // The Browser's window, sign-ins and settings are desktop-only and reject.
    browser: {
      ...shared.browser,
      ackFrame: (sessionId: string) => { fire('browser:frame-ack', { sessionId }); },
      input: (sessionId: string, event: unknown) => { fire('browser:input', { sessionId, event }); },
      viewSize: (sessionId: string, width: number, height: number, phone?: boolean) => { fire('browser:view-size', { sessionId, width, height, ...(phone ? { phone } : {}) }); },
      onState: subscribe('browser:state-changed'),
      onFrame: subscribe('browser:frame'),
      onInfoChanged: subscribe('browser:info-changed'),
    },
    media: {
      ...shared.media,
      saveRecording: (sessionId: string, bytes: Uint8Array) => wavToText(bytes).then((wav) => invoke('recording:save', { sessionId, wav })),
      get recordingAvailable() { return hasAndroidHost() && targetUrl === null; },
    },
    tts: createRemoteTtsBridge({ invoke, addListener, removeListener }),
    performance: {
      ...shared.performance,
      // Fixed, not invoke: the host's answer is about its own screen.
      drawing: async (_opts?: { claim?: boolean }) => ({ withoutGpu: false, claimed: false }),
      onDrawingChanged: (_cb: (state: { withoutGpu: boolean }) => void) => () => {},
    },
    // 'app:restart', so any restart-required setting can reuse it.
    app: shared.app,
    alerts: shared.alerts,
    native: {
      ...shared.native,
      get supported(): boolean { return window.claude?.capabilities?.nativeSessions === true; },
      // invoke, so remote UI gets {status,reason}.
      send: (sessionId: string, text: string, attachments?: string[], sendId?: string) => (noteSendEpoch(sessionId, sendId), invoke('native:send', { sessionId, text, attachments, sendId })),
      interrupt: (sessionId: string) => fireOrSay('native:interrupt', { sessionId }),
      // Fire-and-forget.
      retry: (sessionId: string) => fireOrSay('native:retry', { sessionId }),
      continueTurn: (sessionId: string) => {
        // Said here and never sent: an ordinary request would sit until it timed out.
        if (ws?.readyState !== WebSocket.OPEN || connectionState !== 'connected') { announce(NOT_CONNECTED); return Promise.resolve(undefined); }
        return invoke('native:continue-turn', { sessionId });
      },
      onSessionContext: subscribe('native:session-context'),
      onModelState: subscribe('native:model-state'),
      onPermissionMode: subscribe('native:permission-mode'),
    },
    // upsert sends the config as the whole payload; remove/test read payload.id.
    providers: {
      ...shared.providers,
      test: (id: string, key?: string) => invoke('provider:test', key === undefined ? { id } : { id, key }),
      refreshAgyUsage: () => invoke('provider:agy-refresh-usage', undefined, { timeoutMs: 2 * 60_000 }), // a phone is answered at once inside the minute (last numbers); otherwise a running or fresh read, up to 30 s
    },
    // Host-derived: visiting clients see the host's account; openExternal gates sign-in, whose callback stays
    // on the host.
    chatgpt: {
      get supported(): boolean { return window.claude?.capabilities?.chatgptAccount === true; },
      status: () => invoke('chatgpt:status'),
      signIn: () => invoke('chatgpt:sign-in'),
      cancelSignIn: () => invoke('chatgpt:cancel-sign-in'),
      signOut: () => { forgetLastChat(true); return invoke('chatgpt:sign-out'); },
    },
    // The browser round-trip lives on the desktop: supported:false hides the button. Invokes exist for parity.
    openrouter: {
      supported: false,
      status: () => invoke('openrouter:sign-in-status'),
      signIn: () => invoke('openrouter:sign-in'),
      cancelSignIn: () => invoke('openrouter:cancel-sign-in'),
    },
    // Computer only: supported:false keeps the phone's usage chips as they are. Invokes exist for parity.
    usage: {
      supported: false,
      history: () => invoke('usage:history'),
      accounts: () => invoke('usage:accounts'),
    },
    // A visiting phone may read status; the verbs answer false, as the page opens on the computer.
    antigravity: {
      ...shared.antigravity,
      signIn: () => invoke('antigravity:sign-in'),
      cancelSignIn: () => invoke('antigravity:cancel-sign-in'),
      signOut: () => { forgetLastChat(true); return invoke('antigravity:sign-out'); },
    },
    // The computer's probe: that is where sessions run.
    claudeCode: {
      ...shared.claudeCode,
      onInstallProgress: subscribe('claude-code:install-progress'),
      // Refused over remote access; invokes exist for parity.
      signIn: () => invoke('claude-code:sign-in'),
      cancelSignIn: () => invoke('claude-code:cancel-sign-in'),
    },
    // Refused to a visiting phone (main/ipc/network.ts).
    network: shared.network,
    mcp: shared.mcp,
    // The Mesh's Devices screens. Refused to a visiting browser (main/ipc/mesh.ts says why): `state` then reads as "off" so the row never shows;
    // the Android app's own screen, the backend's owner, gets the real answers.
    mesh: {
      ...shared.mesh,
      // WHY longer than the usual 30 s: the other computer's answer can be in line behind a copy on a slow link, and the press keeps waiting for it (main/mesh/files/fetch.ts askMaxMs)
      fetchProjectFacts: (req: unknown) => invoke('mesh:fetch-project-facts', req, { timeoutMs: PROJECT_PRESS_TIMEOUT_MS }),
      fetchProject: (req: unknown) => invoke('mesh:fetch-project', req, { timeoutMs: PROJECT_PRESS_TIMEOUT_MS }),
      state: () => invoke('mesh:state').then((r: any) => (r && typeof r === 'object' && typeof r.on === 'boolean' ? r : { on: false }), () => ({ on: false })),
      notices: () => invoke('mesh:notices').then((r: any) => (Array.isArray(r) ? r : []), () => []), // refused to a visiting browser: no notices
      chats: (chatId?: string) => invoke('mesh:chats', chatId ? { chatId } : undefined).then((r: any) => (Array.isArray(r) ? r : []), () => []), // refused to a visiting browser: no chats from other devices
      watchedFiles: (req: { chatId: string; paths: string[] }) => invoke('mesh:watched-files', req).then((r: any) => (r && typeof r === 'object' && 'ok' in r ? r : { ok: false })),
      projectFiles: (req: { folder: string }) => invoke('mesh:project-files', req).then((r: any) => (r && typeof r === 'object' && 'ok' in r ? r : { ok: false, failure: { reason: 'off' } }), () => ({ ok: false, failure: { reason: 'off' } })),
      getProjectFile: (req: { folder: string; path: string }) => invoke('mesh:project-file-get', req).then((r: any) => ({ ok: r?.ok === true }), () => ({ ok: false })),
      stopProjectFile: (req: { folder: string; path: string }) => invoke('mesh:project-file-stop', req).then((r: any) => ({ ok: r?.ok === true }), () => ({ ok: false })),
      trashList: () => invoke('mesh:trash-list', {}).then((r: any) => (r && typeof r === 'object' && 'ok' in r ? r : { ok: true, projects: [] }), () => ({ ok: true, projects: [] })),
      batteryExemptionStatus: () => invoke('mesh:battery-exemption-status', {}).then((r: any) => (r && typeof r.available === 'boolean' ? r : { available: false, on: false }), () => ({ available: false, on: false })),
      batteryAskShown: () => invoke('mesh:battery-ask-shown', {}).then((r: any) => ({ shown: r?.shown === true }), () => ({ shown: true /* a visiting browser is never asked */ })),
      directGet: () => invoke('mesh:direct-get'),
      directAskShown: () => invoke('mesh:direct-ask-shown'),
      onSyncProblemsChanged: (cb: () => void) => { const handler = () => cb(); addListener('mesh:sync-problems-changed', handler); return () => removeListener('mesh:sync-problems-changed', handler); },
      onFetchProjectEvent: (cb: (e: unknown) => void) => { const handler = (p: unknown) => cb(p); addListener('mesh:fetch-project-event', handler); return () => removeListener('mesh:fetch-project-event', handler); },
      onStateChanged: (cb: (state: unknown) => void) => { const handler = (p: unknown) => cb(p); addListener('mesh:state-changed', handler); return () => removeListener('mesh:state-changed', handler); },
      onSettingsArrived: (cb: (rows?: string[] | null) => void) => { const handler = (rows?: string[] | null) => cb(rows); addListener('mesh:settings-arrived', handler); return () => removeListener('mesh:settings-arrived', handler); },
      onNoticesChanged: (cb: () => void) => { const handler = () => cb(); addListener('mesh:notices-changed', handler); return () => removeListener('mesh:notices-changed', handler); },
    },
    search: shared.search,
    // Object payloads (payload.slug / payload.rule). Not gated on native.supported.
    // The read-head below takes payload.filePath / maxBytes, with desktop's clamp and deny list.
    fs: {
      ...shared.fs,
      // A phone or browser cannot write the computer's paste folder: the text goes up as an attachment.
      savePastedText: async (text: string): Promise<string | null> =>
        uploadFileToDesktop(new File([text], `${PASTED_TEXT_PREFIX}.txt`, { type: 'text/plain' })),
    },
    arcade: shared.arcade,
    permissions: shared.permissions,
    assistants: shared.assistants,
    // Object payloads; preload is positional.
    linkedAgents: shared.linkedAgents,
    specialists: {
      ...shared.specialists,
      list: (opts?: { cwd?: string; ensurePersonalFolder?: boolean }) => invoke('specialists:list', opts ?? {}),
    },
    engine: {
      ...shared.engine,
      onInstallProgress: subscribe('engine:install-progress'),
      onStatusChanged: subscribe('engine:status-changed'),
    },
    models: {
      ...shared.models,
      onDownloadProgress: subscribe('models:download-progress'),
    },
    // `satisfies`: compile-time check against preload's members (SharedBridge, shared/backend-contract.ts).
  } satisfies RemoteBridge;

  // Voice exists only in the Android app and on desktop: browsers give the microphone only to encrypted pages, and
  // remote access is plain http. Deleted here, not left unwritten, so the contract scan sees it.
  if (!isAndroidAppPage()) delete window.claude.voice;
}
