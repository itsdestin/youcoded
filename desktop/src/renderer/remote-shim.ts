/**
 * WebSocket-backed implementation of window.claude for browser (non-Electron) access.
 * Provides the same API surface as the Electron preload bridge.
 */

// Type-only, plus table-error-flag (one tiny value; imported from backend-contract it would pull the whole contract into the Android bundle — WHY 2026-09-30 one-core R3-3).
import { rememberAttachmentPreview } from './utils/remote-attachment-previews';
import { decodeBinaryFrame } from '../shared/binary-frame';
import { MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE_SENTENCE } from '../shared/upload-limits';
import type { VoiceReadiness } from '../shared/voice-types';
import { isAndroidAppPage } from './android-page';
import { isConnectionAllowed, TAILSCALE_ONLY_MESSAGE } from '../shared/cleartext-hosts';
import type { RemoteBridge } from '../shared/backend-contract';
import { TABLE_ERROR_FLAG } from '../shared/table-error-flag';

// ── Marketplace types re-declared locally ─────────────────────────────────────
// WHY: remote-shim.ts lives in renderer/ and cannot import from main/ (Node.js
import { REMOTE_UNSUPPORTED_EVENT, hasFeatureName, remoteFeatureName, remoteUnsupportedMessage, saidInPlace } from './remote-unsupported';
import { REMOTE_RECONNECTED_EVENT, REMOTE_REFRESH_EVENT, OUTCOME_UNKNOWN_EVENT } from './remote-events';
import { FILL_PROTOCOL_VERSION } from '../shared/fill-protocol';
import { COMPACT_CONTROL_TIMEOUT_MS } from '../shared/claude-control-types';
import { CLOSE_REPLACED, CLOSE_DEVICE_EXPIRED } from '../shared/remote-close-codes';
import { firstFrameProtocols, TOOK_FRAMES_PROTOCOL } from '../shared/first-frames';
import { markPage, startConnection, markConnection, markWake, takeReport } from './remote-timings';
import { readRemotePlace, remotePlaceStorages, remotePlaceHost } from './state/remote-place';
import { markScreensReady } from './state/screens-ready';
import { setConnectionMode, platformAfterHandshake } from './platform';
import { markTerminalLayout } from './device';
markPage('connection-code'); // this module's code has arrived and run (remote-timings.ts)
import { announce } from './utils/announce';
import { openTab } from './utils/open-tab';
import { REMOTE_SCREEN_CAPABILITIES, normalizeCapabilities, normalizeProtocolVersion } from '../shared/capabilities';
// The phone's own backend (localBridgeUrl) and the Android app itself (invokeAndroidHost) — WHY there.
import { localBridgeUrl, invokeAndroidHost, hasAndroidHost, setAndroidHostEventSink } from './android-local-bridge';
import { rememberLastComputer, forgetLastComputer } from './last-computer';
import type { FirstRunState } from '../shared/first-run-types';
import { createRemotePagesBridge } from './remote-pages-bridge';
import { createRemoteTtsBridge } from './remote-tts-bridge';
import { wavToText } from './recording/wav-text';
import { withStartSize } from './components/terminal-hidden-size';
import { computerAnswers, PHONE_COMPUTER_TOO_OLD, PHONE_COMPUTER_UNREACHABLE } from './computer-answers';
// boundary). These interfaces mirror marketplace-auth-store.ts and
// marketplace-api-handlers.ts exactly — keep in sync if those change.
interface MarketplaceUser {
  id: string;       // github:<numeric id>
  login: string;
  avatar_url: string;
}

type ApiResult<T> = { ok: true; value: T } | { ok: false; status: number; message: string };

type Callback = (...args: any[]) => void;

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason: any) => void;
  timeout: ReturnType<typeof setTimeout>;
  type: string;
  /** Sent, no reply, timed out: it MAY have run. Asked about on reconnect, never retried. */
  outcomeUnknown?: boolean;
  /** The screen's id for a chat message this request carries (`native:send`), so the outcome event can name the message (one-core R5-4b). */
  sendId?: string;
}

/**
 * Ids whose fate the host could not tell us, announced as a window event: `{id, type, outcome, sendId?}` (the constant lives in remote-events.ts, which a renderer hook may import without pulling this file in).
 *
 * One-core R5-4b: a request that was a chat message (`native:send`) names it by `sendId`, and `hooks/useSendReconcile.ts` listens: it asks the
 * computer's record whether the message arrived and says so on the message ("Not sure this was sent", "Not sent", or nothing once it is confirmed).
 * A request is still never re-run: "Send again" is the person's decision. Every other request type has no screen for this yet and the event is ignored
 * for them (a permission answer keeps its own "couldn't confirm" note on its card).
 */
export { OUTCOME_UNKNOWN_EVENT };

export type RemoteConnectionState = 'disconnected' | 'connecting' | 'authenticating' | 'connected';

let ws: WebSocket | null = null;
let messageId = 0;
/**
 * Bumped on every socket. Request ids were `msg-N` from a per-page-load counter, so two
 * devices — or the same device after a reload — produced the same ids, and a host answering
 * "did this run?" could answer about somebody else's request.
 */
let connectionGeneration = 0;
/** Rehydration is for coming BACK: on a first connect the caller's own queued mount-time
 *  fetches already flush, and re-asking would double every connection's traffic. */
let hasConnectedBefore = false;
/** Set from auth:ok, so an id names the device it came from. */
let myDeviceId = '';
// WHY: messageId and connectionGeneration restart at 0 on every page load, so a reloaded phone
// page re-sent ids like "<device>:1:5" that the host still remembered as answered (it keeps them
// 10 minutes) and then hid a real failure reply. A random per-page tag makes every page's ids unique.
const pageNonce = Math.random().toString(36).slice(2, 10);
/** Builds a request id; the first ':' part stays the device id, which the host reads. */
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

/** Why a sign-in did not complete, attached to the error connect() rejects with.
 *
 * WHY the kinds (Destin, 2026-09-11: the password screen "flickering before loading back into
 * the thing without actually needing a password"): every failure used to look alike, so a page
 * load with no signal yet was treated like a computer that had unpaired the phone, and the
 * saved key was deleted. Only `refused` is the computer's answer about the key; the other
 * kinds say nothing about it. */
export type SignInFailure =
  | { kind: 'refused'; reason: string }
  | { kind: 'unreachable' | 'closed' };
export type SavedKeySignInEvent =
  | { type: 'refused'; reason: string }
  | { type: 'failed'; kind: 'unreachable' | 'closed' };

/** Refusals that mean the saved key can never sign in again. `no-password-configured` is not
 *  one: remote access is switched off on the computer, and the key works again once it is on. */
const KEY_IS_DEAD = new Set(['revoked', 'expired', 'unknown', 'invalid-credentials']);

/** Which row this browser has on each computer, kept apart from the key. WHY (Destin, 2026-09-11:
 *  "each sign in seems to create a new device entry in the remote access menu? even though all
 *  the same device"): the row id lived only inside the key, so losing the key lost the row, and
 *  the next password sign-in paired a new one. Keyed by computer, so no other computer is told. */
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

/** The sign-in screen, told how the saved key's attempts go until one succeeds. */
let savedKeyListener: ((e: SavedKeySignInEvent) => void) | null = null;
/** Set by "Enter password instead": no more automatic attempts with the saved key. */
let savedKeyStopped = false;

/** Told when the computer refuses this device AFTER it had connected (unpaired, or its key
 *  retired by a password change), so the page can leave the app for the password screen instead
 *  of saying "Reconnecting" forever (review of the 2026-09-11 fixes, finding 4). */
let credentialRefusedListener: ((reason: string) => void) | null = null;
export function onCredentialRefused(cb: (reason: string) => void): void {
  credentialRefusedListener = cb;
}

function noteRefusedAfterConnecting(reason: string): void {
  // The next sign-in is a new pairing whose terminals start empty: resuming the old terminal
  // positions would skip everything before them.
  lastReadyHost = null;
  credentialRefusedListener?.(reason);
}

/** Messages received from the computer. The wake check reads it: anything arriving after its
 *  question proves the connection is alive, even when the reply itself is queued behind it. */
let framesReceived = 0;
/** When the last one arrived. The heartbeat below reads it: silence is what earns a question. */
let lastFrameAt = 0;
/** A large answer arriving as `remote:piece` frames (remote-server sendAnswer): its parts so far, by piece id. Each piece is a
 *  complete frame, so a multi-MB load keeps proving the connection alive while it arrives instead of looking like silence. */
const pieceParts = new Map<number, string[]>();

// ── Requests sent right behind the sign-in (2026-10-22 phone speed) ──────────────────────────────────────────────────────────────
// WHY: a reopen waited for four answers in a row — connected, signed in, the session list, the conversation — at ~470 ms each on
// Destin's phone. A computer that says `pipelined` at sign-in (remote-server authOkMessage) holds requests sent before its answer
// and handles them after it, so the next connection to it sends the list and the conversation it will open with the sign-in.
// The answers wait here until the app asks for exactly them; the conversation's live pushes are parked until its page is applied.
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
/** WHY (2026-12-21): the host on the CURRENT connection said `binaryFrames` in its sign-in answer, so it can send file bytes as a
 *  binary frame. Per connection and never remembered: a reconnect to a computer that was downgraded must not keep asking. */
let hostBinaryFrames = false;
/** The current socket may send before its sign-in is answered (its computer said `pipelined` last time). */
let sendBeforeSignIn = false;
let early: { generation: number; list: Promise<any> | null; opens: Map<string, Promise<any>> } | null = null;
/** Live pushes for a conversation opened early, held until the app has applied its page (or 15 s, if it never asks). */
const parked = new Map<string, Array<() => void>>();

function releaseParked(sid: string): void {
  const held = parked.get(sid);
  parked.delete(sid);
  for (const run of held ?? []) run();
}

/** Ask for the session list and the conversation the app will open, once per connection, as early as this socket may. */
function startEarlyRequests(generation: number): void {
  if (early?.generation === generation) return;
  early = { generation, list: invoke('session:list'), opens: new Map() };
  early.list!.catch(() => { /* the app asks again (takeEarlyList) */ });
  // The app's next open of this conversation: a first load (fresh) on a new page, a catch-up (`have`) on a reconnect to the same computer.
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
/** Another tab of this browser took the connection (CLOSE_REPLACED). WHY a flag (branch review F4): the network coming back and
 *  the page being shown both reconnect a disconnected page, so a hidden tab could take the connection from the one in front, and
 *  the tab showing "Reload this tab" took it back on focus. Only the reload the card offers reconnects it. */
let takenOver = false;

function signInError(message: string, failure: SignInFailure): Error {
  return Object.assign(new Error(message), { signInFailure: failure });
}

function signInFailureOf(err: unknown): SignInFailure | null {
  return (err as { signInFailure?: SignInFailure } | null)?.signInFailure ?? null;
}

/** Override WebSocket target — set by connectToHost(), cleared by disconnectFromHost() */
let targetUrl: string | null = null;

// The readiness handshake (remote access batch 2, design §1 A; trimmed by one-core R5-2).
//
// The shim sends `client:ready` the FIRST time App's session listeners exist after auth:ok — that is the moment the page can apply
// what the host sends — and never twice per connection: App re-adds the listener on an effect re-run or a StrictMode double mount.
// The host answers with the global state (session list, topic names, last status). A session's CONTENT does not come from here:
// App fills each session with `session.open` (below).
let readySentThisGeneration = false;
/** Whether this client held state from THIS host before the current connection. Keyed on the host, not the shim's lifetime
 *  (review of T1, finding 1): an Android page connects to its local bridge first, and a later pairing to a desktop is a FIRST
 *  connect to that desktop, however many times the bridge was reached before — and the same in reverse on the fallback to local. */
let readyReconnect = false;
let lastReadyHost: string | null = null;

// Where this page's copy of the conversation stands (remote access batch 2 design §6, contract R13–R15). The shim alone knows the
// connection state; App says how its fills went (`remote.reportFill`) and only renders the strip.
type ConversationPhase = 'reconnecting' | 'restoring' | 'incomplete' | 'complete';
let conversationPhase: ConversationPhase | null = null;
/** Set around a close that is not a drop: leaving a paired computer, or a host that refused
 *  this device for good. Neither is "reconnecting" (T4 review, 3 and 13). */
let suppressReconnectingPhase = false;
let noFillTimer: ReturnType<typeof setTimeout> | null = null;
/** A fill that never reports must not leave the strip busy forever. */
const NO_FILL_MS = 10_000;
/** Bumped by each fill round (a connect, a reconnect, a Refresh); a report from an older round is ignored. */
let fillRound = 0;

function setConversationPhase(phase: ConversationPhase): void {
  // WHY not on the Android app's own backend (Destin, 2026-10-15: "this conversation may be out of date" banners for
  // conversations running on the phone): the strip describes a copy of a COMPUTER's conversation. On the phone's own
  // backend there is no copy — the app loads conversations the way a desktop window does and never reports a fill
  // round, so the 10 s no-report timer turned every connect into "may be out of date".
  if (isAndroidLocal()) {
    // WHY one narrow exception (iPhone lifecycle fix): when the phone's OWN backend drops (the phone slept, the backend restarted)
    // the page now keeps retrying, and the person must be able to see that instead of a chat that looks fine and swallows Send.
    // Only "reconnecting" and the all-clear that ends it pass: none of the computer-copy phases (restoring/incomplete) apply here.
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

/**
 * The connection is up but the computer has not answered a check for a while (2026-10-22 phone reliability, cause 2).
 * NOT a connection state: leaving 'connected' rejects every request in flight and stops the heartbeat, which is the very
 * churn this exists to avoid. The laptop's app freezes for 10–50 s at a time while awake; the page now waits it out
 * (HEARTBEAT_REPLY_MS) and says so, and a message sent meanwhile is delivered when the computer thaws.
 */
let computerSlow = false;
function setComputerSlow(slow: boolean): void {
  if (computerSlow === slow) return;
  computerSlow = slow;
  if (isAndroidLocal()) return;
  dispatchEvent('remote:conversation-status', { phase: conversationPhase ?? 'complete', slow });
}

/** This page no longer describes a computer's copy (it left the host): forget the phase so a
 *  late subscriber is not told a stale one. */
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

/** A new round of fills starts (a connect or reconnect, or Refresh): the strip says "restoring" until App reports. */
function beginFillRound(): number {
  const round = ++fillRound;
  setConversationPhase('restoring');
  armNoFillTimer();
  return round;
}

/** App's report after a round of `session.open` calls: how many failed. A failed fill leaves that conversation as the phone had it,
 *  so the strip says it may be behind (and offers Refresh), which is true. */
function reportFill(report: { round?: number; failed?: number } | undefined): void {
  if (report?.round !== undefined && report.round !== fillRound) return;   // an older round
  if (noFillTimer) { clearTimeout(noFillTimer); noFillTimer = null; }
  setConversationPhase((report?.failed ?? 0) > 0 ? 'incomplete' : 'complete');
  // One frame on, the conversations are on screen: the computer logs how long this connection took (remote-timings.ts).
  const frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb: () => void) => setTimeout(cb, 0);
  if (!isAndroidLocal()) frame(() => { const r = takeReport(); if (r) send({ type: 'remote:timings', payload: r }); });
  // The conversation is on screen: the screens the app loads on demand may now come down behind it (state/screens-ready.ts).
  frame(markScreensReady);
}

// Where each session stands on this page, as the host's own numbers: the epoch (which record) and the last event number applied.
// Every session-scoped push from the host carries them; `session.open` sends them back as `have`, and the host answers with exactly
// the events missed, or a fresh page when the epoch changed or the number is older than its ring holds (session-open.ts).
const fillCursors = new Map<string, { epoch: string; seq: number }>();
/** The session the computer was showing at sign-in (null from a host that does not say). */
let hostFocusSessionId: string | null = null;

/** Track the number on a live push, so a reconnect can say where it got to. */
function noteCursor(msg: { epoch?: unknown; seq?: unknown; payload?: { sessionId?: unknown } }): void {
  if (typeof msg.epoch !== 'string' || typeof msg.seq !== 'number') return;
  const sid = msg.payload?.sessionId;
  if (typeof sid !== 'string') return;
  const have = fillCursors.get(sid);
  if (!have) return; // not opened on this page yet: the host does not send it, and the open's answer will set the cursor
  // A different epoch means the host's record of this session is a new one (it was recreated): what this page holds is stale.
  // Forget the cursor so the next open asks for a fresh page.
  if (have.epoch !== msg.epoch) { fillCursors.delete(sid); return; }
  if (msg.seq > have.seq) have.seq = msg.seq;
}

/** Refresh (§6): every conversation is filled again from a fresh page. Done by App (it owns the chat state); the shim only
 *  starts the round and tells App. */
function requestRehydrate(): Promise<{ ok: boolean }> {
  // Not while the socket is down: the reconnect's own fill brings a fresh copy, and a queued Refresh would run a second one right behind it.
  if (connectionState !== 'connected') return Promise.resolve({ ok: false });
  const round = beginFillRound();
  // Refresh means "a fresh page for every conversation". The ones this page is watching are filled right now by App; the ones it is NOT
  // watching are not (nothing is sent for them), so forget where they got to: the next time one is opened it takes a fresh page too.
  for (const sid of [...fillCursors.keys()]) if (!openedHere.has(sid)) { fillCursors.delete(sid); ptyOffsets.delete(sid); }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') window.dispatchEvent(new CustomEvent(REMOTE_REFRESH_EVENT, { detail: { round } }));
  return Promise.resolve({ ok: true });
}

// Remote access batch 2 (design §7): how much of each session's terminal this page has
// drawn, as the host's own stream positions. Every pty:output from a batch-2 host carries
// the buffer's `epoch` and the chunk's `offset`; the end of the last chunk is what a
// reconnect reports, and the host answers with exactly the units past it — or, when the
// epoch changed (a host restart, a session recreated) or the offset is no longer held, a
// pty:reset followed by the whole buffer. An older host sends neither field; nothing is
// reported for it and a reconnect replays in full, as before.
const ptyOffsets = new Map<string, { epoch: string; units: number }>();
/** Sessions opened on THIS connection. A live terminal frame for any other session is dropped: until the open's answer lands, this
 *  page holds a position that is older than the frame (a reconnect) or none at all (a first connect), and drawing the frame
 *  would leave a hole. The answer carries the bytes up to the instant it was cut, and every frame after it is contiguous. */
const openedHere = new Set<string>();
/** Sessions whose terminal was drawn from a `ptyOnly` answer on THIS connection (one-core sync-fix2). Their live terminal frames are drawn too: the answer's
 *  cut and the frames after it are contiguous (the host joins the stream and cuts in one synchronous step), so the terminal works before the chat fill ends. */
const ptyEarly = new Set<string>();
/** The host's latest per-session summary (`session:summary`), for a screen that subscribes late. Forgotten on a first connect to a host. */
let lastSessionSummaries: { summaries?: Record<string, unknown> } | null = null;

// Remote access batch 2 (design §1 C): terminal frames that arrive before the terminal
// for that session has a listener. The restore sends the terminal replay the moment the
// phone says it is ready, and TerminalView's listener is a React effect that registers
// after commit — without a backlog the head of the replay was gone. Bounded per session
// in UTF-16 units; overflow drops the oldest, so a long-idle tab still draws the tail.
// `pty:raw-bytes` is deliberately not here: no desktop host emits it.
const PTY_BACKLOG_MAX_UNITS = 256 * 1024;
/** How far past the cut the trim looks for a line break before cutting where it is. An
 *  Ink redraw can run hundreds of KB without one (T2 re-review, 10). */
const LINE_BREAK_SEARCH_UNITS = 4096;
/** Permission answers sent from this page and not yet replied to (T2 review, 1). */
const answersInFlight = new Set<string>();
type PtyBacklogEntry = { kind: 'output'; data: string } | { kind: 'reset' };
const ptyBacklog = new Map<string, { entries: PtyBacklogEntry[]; units: number }>();

function backlogPty(sessionId: string, entry: PtyBacklogEntry): void {
  let b = ptyBacklog.get(sessionId);
  if (!b) { b = { entries: [], units: 0 }; ptyBacklog.set(sessionId, b); }
  b.entries.push(entry);
  if (entry.kind === 'output') b.units += entry.data.length;
  // Over the cap, trim the OLDEST output and keep its tail (T2 review, 5). Dropping whole
  // entries threw away a restore's entire replay — one frame of up to 4M units — the
  // moment one more frame arrived, while the saved offset already counted it as drawn,
  // so no later reconnect would ever send it again. A terminal needs the tail; the cut
  // moves forward to a line break when there is one, so it rarely lands mid-sequence.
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

/** Hand a session's backlog to the listener that just registered, in arrival order. */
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
/** Whether to preserve __PLATFORM__ on next auth:ok (prevents desktop overwriting 'android') */
let preservePlatform = false;

/** The one sentence shown when a voice call is refused because this device is
 *  paired to another computer.
 *
 *  WHO ACTUALLY READS THIS, which is not who the first draft addressed: a plain
 *  remote browser tab never gets the namespace at all (it is deleted below), so it
 *  draws no mic and reaches no sentence. The only reader is a PHONE that paired to
 *  a desktop mid-session — and for that reader the old wording, about browsers and
 *  encrypted connections, was an unverified cause for someone who is not in a
 *  browser. Their real reason is simpler: while paired, the phone talks to the
 *  desktop, and the desktop has no voice over that bridge. It is also actionable,
 *  which the old sentence was not — disconnecting brings the mic straight back.
 *  Found reviewing T7, 2026-09-05; see docs/error-message-standards.md.
 *
 *  (Why voice is off in a remote browser at all, for the reader of this file: a
 *  browser only hands a page the microphone on an encrypted connection, and remote
 *  access is still plain http. Destin decided on the voice questions deck, Q-7,
 *  that it stays off until that changes rather than shipping a button that fails.) */
const VOICE_REMOTE_REASON =
  'Voice typing is off while you are connected to another computer. '
  + "Disconnect to use this phone's microphone.";

/** Is this client the Android app talking to its OWN on-device bridge?
 *
 *  `file:` means the page was loaded out of the APK (a browser tab is http/https),
 *  and no `targetUrl` means it has not been pointed at someone's desktop. Both
 *  halves are needed: `!targetUrl` ALONE is also true of a plain remote browser
 *  tab, which is precisely where the microphone must not appear. */
function isAndroidLocal(): boolean {
  return isAndroidAppPage() && !targetUrl;
}

// Fix: queue application messages sent before the WS auth handshake completes,
// then flush on auth:ok. Without this, first-mount fetches (skills.list etc.)
// that race the auth handshake silently disappeared, leaving contexts empty
// for the app's lifetime. Visible on Android as "installed plugins never
// appear in the command drawer." Bound at MAX_QUEUE to prevent unbounded
// growth if a real flow ever fans out faster than the auth handshake.
const MAX_QUEUE = 256;
/** How long a request waits for an answer, and therefore how long a queued message can
 *  still have somebody waiting on it. The two must be the same number. */
const REQUEST_TIMEOUT_MS = 30_000;
/** WHY (iPhone sweep): a skill or theme install downloads and unpacks files and can take over 30 s on a phone, so the
 *  page gave up with a raw "Request skills:install timed out" while the install kept running. Installs wait this long. */
export const INSTALL_TIMEOUT_MS = 5 * 60_000;
const INSTALL = { timeoutMs: INSTALL_TIMEOUT_MS };
/**
 * Queued while the socket is down, with the time each was queued.
 *
 * WHY the timestamp: the queue is what makes a FIRST connect work — mount-time reads fire
 * before auth and would otherwise be lost — but it was also replaying requests whose caller
 * had already been told, thirty seconds earlier, that they failed. So an action you were
 * told did not happen could happen minutes later. Anything older than the request timeout
 * is dropped at flush instead: nobody is still waiting on it, and the honest outcome for a
 * caller that already gave up is nothing at all.
 */
let pendingSendQueue: { data: string; at: number }[] = [];

function setConnectionState(state: RemoteConnectionState) {
  const was = connectionState;
  connectionState = state;
  // A connection that is gone is not "slow": the reconnecting strip says what is happening now.
  if (state !== 'connected') setComputerSlow(false);
  // Batch 2 (§6): leaving `connected` after a first successful connect is a drop —
  // the strip says "reconnecting" and the phone keeps what it shows.
  if (was === 'connected' && state !== 'connected' && hasConnectedBefore && !suppressReconnectingPhase) setConversationPhase('reconnecting');
  if (was === 'connected' && state !== 'connected') { failRequestsCutOffByDrop(); remotePages.connectionLost(); }
  // The watch runs only while there is something to watch.
  if (state === 'connected') startHeartbeat(); else stopHeartbeat();
  stateChangeCallback?.(state);
}

/**
 * Requests sent on a connection that just dropped can never be answered: the host replies on the
 * socket a request came from. WHY fail them now (review of the 2026-09-11 fixes, finding 3): each
 * used to wait out its 30 s, by which time the reconnect had already asked the host about the
 * requests it knew were lost, so one that ran was reported as timed out and never checked. Marked
 * "may have run" here, so the reconnect's sign-in asks. The Android app's own bridge cannot
 * answer that question, so there they are simply dropped.
 */
function failRequestsCutOffByDrop(): void {
  for (const [id, entry] of pending) {
    if (entry.outcomeUnknown) continue;
    clearTimeout(entry.timeout);
    entry.outcomeUnknown = true;
    entry.reject(unknownOutcomeError('Lost the connection before the computer answered.'));
  }
}

/**
 * An error for a request that was SENT and never answered. `outcomeUnknown` lets a caller tell "the computer may have it" from "it was refused
 * before it left" (a send while disconnected), so a chat message in this state is shown with "Not sure this was sent" rather than as a failure
 * (one-core R5-4b).
 */
function unknownOutcomeError(message: string): Error & { outcomeUnknown: true } {
  return Object.assign(new Error(message), { outcomeUnknown: true as const });
}

export function onConnectionStateChange(cb: (state: RemoteConnectionState) => void) {
  stateChangeCallback = cb;
}

/** A screen whose PRIMARY pointer is a finger (a phone or tablet). */
function isTouchFirstDevice(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

/** The Android app, paired to a computer: its own runtime is only reachable on a side connection. */
function isAndroidPaired(): boolean {
  return isAndroidAppPage() && !!targetUrl;
}

function getWsUrl(): string {
  // If a remote host override is set, use it (connectToHost sets this)
  if (targetUrl) return targetUrl;
  // Android WebView loads from file:// — connect to local bridge server.
  if (isAndroidAppPage()) return localBridgeUrl();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

/**
 * What each outbound channel is, and therefore what happens to it while the socket is down.
 *
 * Contract row R2: a message typed while the connection is down waits as a draft until you
 * press Send yourself; nothing runs again on its own. The old behaviour was the opposite —
 * everything queued and the queue was flushed on the next auth:ok, so a request that had
 * already timed out and told the user it failed could execute minutes later.
 *
 *   'user-action' — something the person did. Refused while disconnected; the composer keeps
 *                   the text. NEVER queued, because queueing is what makes it run twice.
 *   'read'        — safe to SEND again, because sending it twice lands where sending it once
 *                   does. Usually because it asks rather than changes; `session:resize` is
 *                   the exception that made the older wording ("asking changes nothing")
 *                   false, since a resize does change the host and is still safe to repeat.
 *   'transport'   — the connection talking about itself.
 *
 * An unclassified channel fails remote-shim.test.ts. That is deliberate: the way
 * this goes wrong again is a new channel quietly defaulting to the queue.
 */
export const MESSAGE_KIND: Readonly<Record<string, 'user-action' | 'read' | 'transport'>> = {
  // WHY: never replay a stale attempt action on a newly authenticated connection.
  'handoff:begin': 'user-action', 'handoff:status': 'user-action', 'handoff:wait': 'user-action',
  'handoff:retry': 'user-action', 'handoff:saved-copy': 'user-action', 'handoff:force': 'user-action',
  'handoff:cancel': 'user-action', 'handoff:create-params': 'user-action',
  'session:input': 'user-action',
  'attention:presence': 'user-action', // WHY never replayed: "somebody is reading this" is only true now; the reconnect says it afresh
  'session:queue-action': 'user-action', // identity/edit/send tokens never replay after reconnect
  'session:input-blocked': 'transport', // Android's own runtime only; true only while connected, never replayed
  'session:resize': 'read',
  'session:terminal-ready': 'transport',
  'native:interrupt': 'user-action',
  'native:retry': 'user-action',
  'native:continue-turn': 'user-action',
  'ui:action': 'user-action',
  'system:notify-stack-state': 'transport',
  // Batch 2: the readiness handshake is the connection talking about itself. Sent only
  // while connected (maybeSendClientReady checks), so it is never queued anyway.
  'client:ready': 'transport',
  // A theme change made on this phone, told to the computer and other phones. The change is
  // already saved (appearance:set); a copy queued while offline could replay an old theme over
  // a newer one chosen on the computer meanwhile, so it is never queued.
  'appearance:broadcast': 'user-action',
};

/** While set, messages are collected for the next socket's opening request instead of sent (shared/first-frames.ts). */
let capturing: string[] | null = null;

function send(msg: any): boolean {
  const data = JSON.stringify(msg);
  if (capturing) { capturing.push(data); return true; }
  // Only send directly when both the socket is OPEN AND auth has completed.
  // If OPEN but still 'authenticating', the auth message has been sent but
  // 'auth:ok' hasn't arrived — the bridge rejects application messages here.
  if (ws?.readyState === WebSocket.OPEN && (connectionState === 'connected' || (sendBeforeSignIn && connectionState === 'authenticating'))) {
    ws.send(data);
    return true;
  }
  // A person's action is never held for later: the composer keeps the text and they send it
  // when they choose. Everything else waits for auth, which lands within the connect.
  if (MESSAGE_KIND[msg?.type] === 'user-action') return false;
  if (pendingSendQueue.length >= MAX_QUEUE) {
    console.warn('[remote-shim] send queue overflow — dropping oldest');
    pendingSendQueue.shift();
  }
  pendingSendQueue.push({ data, at: Date.now() });
  return true;
}

/**
 * The stored credential is `<deviceId>:<secret>`.
 *
 * WHY a value with no colon is sent as a device id with no secret: that is a credential from
 * the retired token file. The host answers "unknown", which is terminal, so the client stops
 * and asks for the password once rather than retrying a credential that can never work.
 */
function splitCredential(stored: string): { deviceId: string; secret?: string } {
  const at = stored.indexOf(':');
  return at === -1 ? { deviceId: stored } : { deviceId: stored.slice(0, at), secret: stored.slice(at + 1) };
}

/** A name for this device's row in the host's list — never its address. */
function describeThisDevice(): string {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad/i.test(ua) ? 'iPhone' : /Mac/i.test(ua) ? 'Mac' : /Windows/i.test(ua) ? 'Windows' : /Linux/i.test(ua) ? 'Linux' : '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return os ? `${browser} on ${os}` : browser;
}

/**
 * Ask the host whether the requests we lost the answers to actually ran.
 *
 * WHY it can answer "unknown" and that is not a bug: the host keeps a short ring of
 * completed ids, so anything older — or anything at all after the host restarted — is
 * genuinely not knowable. Saying so is the honest option; guessing "done" or silently
 * retrying are both worse.
 */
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

/**
 * A host-relative path made absolute on the host this client is paired to.
 * WHY not always location.origin (design R2-10): the Android app's page is
 * file:// and its host lives in the stored target (`ws://host:port/ws`); a
 * phone browser has no stored target and the page's own origin IS the host.
 */
function absoluteHostUrl(hostRelative: string): string {
  if (targetUrl) {
    const u = new URL(targetUrl);
    const proto = u.protocol === 'wss:' ? 'https:' : 'http:';
    return `${proto}//${u.host}${hostRelative}`;
  }
  return `${location.origin}${hostRelative}`;
}

/** Open a link the way a "Save" would: an anchor with `download`, clicked, removed. */
function openAsDownload(url: string, name: string): void {
  const a = document.createElement('a');
  a.href = url;
  // The attribute is honoured same-origin (the phone browser); cross-origin
  // (the Android app's own page) the host's Content-Disposition does the
  // same job, and the app's WebViewUrlRouter.kt routes /download/ to the download manager.
  a.setAttribute('download', name);
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  try { a.click(); } finally { a.remove(); }
}

/**
 * Tell the page a reconnect's sign-in is done. Screens that load data ask again for
 * themselves (useOnRemoteReconnect), and screens holding a per-SOCKET subscription on the
 * host (the project watcher) subscribe again on the new socket — the shim cannot do either
 * for them, because it does not know what they show. Only ever reached on a reconnect —
 * the caller guards on hasConnectedBefore.
 *
 * WHY the shim no longer re-asks anything itself (remote-access roadmap, "After a reconnect
 * the phone repeats a few requests … whose answers nothing on screen uses"): it used to
 * re-send skills, / commands, the remote settings and the file lists, but their answers
 * settled no caller and reached no screen, while each screen's own reconnect listener asked
 * the same questions — so skills and commands went twice on every reconnect.
 */
function rehydrate(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(REMOTE_RECONNECTED_EVENT));
  }
}

/** Fill one conversation from the computer's record: the ask is built from what THIS page holds (see fillCursors). */
/** Draw a terminal cut the host sent (a reset when it could not continue where this page was, then the bytes). */
function applyPtyCut(sid: string, pty: any): void {
  if (!pty || typeof pty.epoch !== 'string') return;
  if (pty.reset) routePush('pty:reset', { sessionId: sid, epoch: pty.epoch });
  if (typeof pty.data === 'string' && pty.data.length > 0) routePush('pty:output', { sessionId: sid, data: pty.data, epoch: pty.epoch, offset: pty.offset });
}

/**
 * The terminal first, on its own (one-core sync-fix2). WHY: the terminal used to ride the same answer as the chat page, so after a reconnect or a switch the terminal
 * view stayed dead until the whole open ("loading") finished — Destin, 2026-10-02. This small ask is answered at once with the terminal's cut and joins the phone to the
 * terminal stream; the ordinary open below still fills the chat. If this answer is lost, late, or from an older host, nothing changes: the ordinary open carries the
 * terminal too, as before, and whichever answer comes first draws it (the other is ignored).
 */
async function openPtyEarly(sid: string): Promise<void> {
  try {
    const reply = await invoke('session:open', { sessionId: sid, ptyOnly: true, pty: ptyOffsets.has(sid) ? { ...ptyOffsets.get(sid)! } : {} });
    markConnection('terminal');
    // Only this small answer qualifies (an older host answers a full open); and not once the ordinary answer has drawn the terminal.
    if (!reply?.ok || reply.ptyOnly !== true || openedHere.has(sid) || ptyEarly.has(sid)) return;
    ptyEarly.add(sid);
    applyPtyCut(sid, reply.pty);
  } catch { /* the ordinary open carries the terminal too */ }
}

/** The app's open of a conversation: the answer to the one asked with the sign-in when it is exactly this, else a new request. */
function openSessionRemote(req: { sessionId: string; claudeSessionId?: string; projectSlug?: string; fresh?: boolean }): Promise<any> {
  const key = `${req.sessionId}|${!!req.fresh}`;
  const ready = early?.generation === connectionGeneration ? early.opens.get(key) : undefined;
  if (!ready) return openSessionRemoteNow(req);
  early!.opens.delete(key);
  // Its parked pushes follow once the app has applied the page: the app's own continuation runs before this timer.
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
    // The terminal rides the same answer: how far this page has drawn (empty = send all of it).
    pty: ptyOffsets.has(sid) ? { ...ptyOffsets.get(sid)! } : {},
  });
  markConnection('conversation');
  if (reply?.ok) {
    // Set BEFORE anything else runs: the host sends this session's held pushes right after this answer, and each one moves the cursor on.
    fillCursors.set(sid, { epoch: reply.epoch, seq: reply.headSeq });
    openedHere.add(sid);
    // The terminal first, exactly as the old restore did. Skipped when the early answer already drew it (this answer was cut from the same position, so it would only redraw it).
    if (!ptyEarly.has(sid)) applyPtyCut(sid, reply.pty);
  }
  return reply;
}

/** The record epoch a page held when it sent each message (bounded): the lost-send check must ask under THAT epoch (one-core R5-4b review). */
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

// Flush queued application messages once auth:ok has resolved.
// Called ONLY from inside the auth:ok branch — never from ws.onopen, since
// the bridge rejects application traffic before auth completes.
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

// Default 30s is fine for anything interactive, but long-running sync
// operations (rclone copy of 100s of files over cellular, git push of a large
// repo, etc.) can legitimately take minutes. Callers pass a larger timeoutMs
// for those — see `sync.force` below.
// Mirror of preload's `unwrap`: main answers {ok:false,error} and never throws
// across the bridge, but the naming UI shows its ErrorState from a caught
// error and keeps the last saved value.
async function unwrapRemote(p: Promise<any>): Promise<void> {
  const r = await p;
  if (!r || r.ok !== true) throw new Error(r?.error || 'That could not be saved.');
}

function invoke(type: string, payload?: any, opts?: { timeoutMs?: number }): Promise<any> {
  const timeoutMs = opts?.timeoutMs ?? REQUEST_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const id = makeRequestId(connectionGeneration);
    const timeout = setTimeout(() => {
      const entry = pending.get(id);
      if (!entry) return;
      // WHY the entry stays: the request was SENT, so it may have run. Dropping it here is
      // what let the app tell you an action failed when it had actually succeeded and only
      // the reply was lost. It is now marked, asked about on reconnect, and never retried.
      entry.outcomeUnknown = true;
      reject(unknownOutcomeError(`Request ${type} timed out`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timeout, type, ...(typeof payload?.sendId === 'string' ? { sendId: payload.sendId } : {}) });
    // (Combined branch: bugfix-remote removed the reconnect replay list, so only
    // master's handoff send-failure path remains here.)
    // WHY: user actions are never queued; reject immediately and forget their
    // timeout instead of leaving a phantom pending action for reconnect.
    if (!send({ type, id, payload }) && (type.startsWith('handoff:') || type === 'session:queue-action')) {
      clearTimeout(timeout);
      pending.delete(id);
      reject(new Error('The connection is unavailable. Try again when connected.'));
    }
  });
}

// ── "Not available over remote access" reporting ──────────────────────────────
// Many window.claude channels aren't bridged to the remote WebSocket server
// yet. They now answer immediately instead of hanging for 30s, but the answer
// lands in call sites that mostly don't check it, so the user just sees an
// empty panel. Announce it in plain language instead.
//
// Names/event live in ./remote-unsupported so the UI can import them without
// dragging this whole module into the desktop bundle (see that file).

// Announce each FEATURE at most once per page load. Deduping by feature rather
// than by channel matters because some of these are called on a loop —
// useAttentionClassifier polls terminal:get-screen-text every second — and a
// toast per poll would be unusable.
const announced = new Set<string>();

/**
 * When this connection finished authenticating, and how long after that we stay quiet.
 *
 * WHY a quiet window at all: connecting a phone announced TEN of these at once, because
 * mounting the app fetches skills, commands, themes, the marketplace, project files and
 * presence before the person has looked at anything. None of it was asked for, none of it
 * was actionable, and the first thing a new phone did was list what does not work.
 *
 * This notice earns its place LATER — when someone opens a panel and it is empty, the
 * explanation is worth having. So: the boot fetches go to the console, and anything after
 * the app has settled goes on screen, because by then it followed something the user did.
 */
let connectedAt = 0;
const BOOT_QUIET_MS = 4000;

/** Called when auth completes, so the quiet window is measured from a real connection
 *  rather than from page load — a slow tailnet hop would otherwise spend it waiting. */
export function markConnectedForNotices(): void {
  connectedAt = Date.now();
}

/** Channels whose `{ ok:false, error }` answer is a FAILURE to re-throw, not a
 *  value to hand back.
 *
 *  remote-server.ts answers `{ ok:false, error }` when a handler throws. On the
 *  desktop the SAME failure arrives as a thrown Error the caller catches and
 *  shows; over the remote link, resolving it hands the caller a success — so
 *  the click does nothing, with no message, no retry and no clue. Worse for a
 *  channel whose answer gets rendered: the failure object has none of the real
 *  fields, so the component falls back to its defaults and redraws a screen the
 *  user believes is true.
 *
 *  MEMBERSHIP RULE: a channel belongs here when its SUCCESS shape is a plain
 *  object or record that can never itself be `{ ok:false }`. A channel that
 *  legitimately RETURNS `{ ok:false }` as data must stay out, or a real answer
 *  would be thrown away as an error.
 *
 *  Exported and hoisted to module scope on purpose: pinned by
 *  tests/remote-shim-refusals.test.ts, because deleting an entry restores a bug
 *  no other test in the suite can see.
 *
 *  KNOWN GAP, filed rather than fixed here: `models:installed` answers the same
 *  `{ ok:false }` object and is NOT in this list, and LocalModelsSection casts
 *  its answer straight to an array and filters it. That predates this list. */
export const REJECT_ON_NOT_OK: ReadonlySet<string> = new Set([
  // Startup errors reject; a structured lease-denied result remains data.
  'session:create',
  // WHY: Android-local's unsupported response and host failures must reject, not masquerade as statuses.
  'handoff:begin', 'handoff:status', 'handoff:wait', 'handoff:retry',
  'handoff:saved-copy', 'handoff:force', 'handoff:cancel', 'handoff:create-params',
  // Reads a phone loads at start, answered by the host since 2026-09-11. A failure there comes
  // back as { ok:false, error } and must reach the caller's catch, not land as a "list".
  'theme:list',
  'commands:list',
  'appearance:get-favorite-themes',
  // "Check for new models" (custom providers): a failure must show the picker's error box, never
  // resolve as "the model list is up to date".
  'provider:refresh-catalog',
  // Installing Claude Code (first-run local models, F-5): open to a phone — the computer
  // runs the installer (table entry main/ipc/claude-code.ts, Node first). Listed here so a
  // refusal or failure `{ ok:false }` rejects instead of resolving as an install that finished.
  'claude-code:install',
  // Host administration is refused over the remote socket (desktop IPC only). Without
  // these the refusal `{ ok:false }` resolves as an ordinary value, so a phone that
  // tried to change the host password saw the field's success tick for a change that never
  // happened — a false success on the one surface where it matters most.
  'remote:set-password',
  'remote:set-config',
  // Same refusal, same reason: renaming and unpairing decide who may reach this computer.
  // Left out of this set, an unpair on a phone removed the row from the list while the
  // device kept full access — the false success this list exists to prevent, on the one
  // action where believing it is most dangerous.
  'remote:devices:rename',
  'remote:devices:unpair',
  // Success is `{ sessionId }`.
  'engine:run-in-terminal',
  // Success is the engine STATUS object. Without this a failed speed-switch
  // save redraws the card from a failure object: every field missing, so both
  // speed switches read ON and the faster-engine list reads empty, and the user
  // is told nothing went wrong.
  'engine:set-config',
  // Success is the PREREQUISITES object. Without this a failed check falls into
  // the card's remaining branch, which prints a specific diagnosis of the user's
  // machine ("AMD's software comes from AMD's own repository") for a check that
  // never reached a verdict — an error message guessing a cause, which
  // docs/error-message-standards.md forbids.
  'engine:prereqs',
  // Success is a settings record / a settings record / a { downloadId }. A
  // refused save — a context length under the floor, an engine option the
  // binary does not know — has to reach the dialog's error line.
  'models:settings', 'models:set-settings', 'models:add-vision',
  // Card #333: the three folder writes answer { ok:false } on a phone; it must reach the screen's error line.
  'models:add-folder', 'models:remove-folder', 'models:set-download-folder',
  'native:get-step-guard', 'native:set-step-guard',
  'native:get-context-preferences', 'native:set-context-preferences',
  // Document comments watch/unwatch (T3, design §1.6): new channels with no
  // existing caller convention to match (unlike artifacts:watch-project,
  // whose caller already tolerates {ok:false} itself). A failed watch must
  // reject to the comments pane's catch, never resolve as an ordinary value
  // it could misread as "subscribed, no changes yet" (review 1, F10).
  'docComments:watch', 'docComments:unwatch',
]);

/** What a `<channel>:response` payload MEANS, as one pure decision.
 *
 *  Extracted from handleMessage so it can be tested at all: the dispatcher
 *  needs a live socket and a pending request before it will run a line, so the
 *  rule that decides whether a user sees their error or a silent success had no
 *  reachable test. Anything that stops consulting REJECT_ON_NOT_OK now fails
 *  tests/remote-shim-refusals.test.ts.
 *
 *   'unsupported' — the host does not implement this channel at all.
 *   'failure'     — the host's handler threw; re-throw it to the caller.
 *   'value'       — an ordinary answer. */
export function responseOutcome(channel: string, payload: unknown): 'unsupported' | 'failure' | 'value' {
  if (!payload || typeof payload !== 'object') return 'value';
  if ((payload as { unsupported?: unknown }).unsupported === true) return 'unsupported';
  if (((payload as { ok?: unknown }).ok === false && REJECT_ON_NOT_OK.has(channel)) || (payload as Record<string, unknown>)[TABLE_ERROR_FLAG] === true) return 'failure'; // WHY (2026-09-30 one-core R3-2): TABLE_ERROR_FLAG marks a thrown table handler on ANY moved channel
  return 'value';
}

function noteUnsupported(channel: string): void {
  // WHY an unnamed channel says nothing at all: the fallback name IS the channel id, and a
  // toast reading "terminal:get-screen-text isn't available via remote access yet." tells a
  // non-developer nothing they can act on — it only says something is broken. The console
  // warning below still names it for whoever is fixing it.
  if (!hasFeatureName(channel)) {
    console.warn(`[remote-shim] not available over remote access (unnamed): ${channel}`);
    return;
  }
  // WHY: Office says this very sentence in its own pane (Task 5 fix round 2), so no toast.
  if (saidInPlace(channel)) { console.warn(`[remote-shim] not available here (said in place): ${channel}`); return; }
  const feature = remoteFeatureName(channel);
  if (announced.has(feature)) return;
  announced.add(feature);
  // WHY the host matters: the phone's own bridge answers `unsupported` too
  // (since 2026-09-10, for any channel it has no handler for), and a phone
  // doing no remote access must not be told "via remote access".
  const host = isAndroidLocal() ? 'phone' : 'remote';
  console.warn(`[remote-shim] not available on this host (${host}): ${channel}`);
  // The app's own boot fetches are not something the person did. Recorded, not announced.
  if (connectedAt === 0 || Date.now() - connectedAt < BOOT_QUIET_MS) return;
  window.dispatchEvent(new CustomEvent(REMOTE_UNSUPPORTED_EVENT, {
    detail: { channel, feature, message: remoteUnsupportedMessage(channel, host) },
  }));
}

/** Settle one pending request from the host's answer. THE only place a
 *  response resolves or rejects a caller's promise.
 *
 *  WHY this is exported and takes the entry, rather than the rule alone being
 *  extracted: a test over the RULE proves what the rule says, not what the
 *  dispatcher does with it. Both of these left the whole suite green while the
 *  original bug was fully restored — resolving in the `failure` arm, and
 *  resolving before the switch and leaving it dead. Settling here, and nowhere
 *  else in the response path, is what a test can actually hold. */
export function applyResponse(
  entry: { resolve: (value: unknown) => void; reject: (err: Error) => void },
  channel: string,
  payload: unknown,
): void {
  switch (responseOutcome(channel, payload)) {
    case 'unsupported':
      // WHY: the optional direct-control path can fall back only when the host explicitly has no handler.
      if (channel !== 'session:claude-control') noteUnsupported(channel);
      entry.reject(Object.assign(new Error(`remote-unsupported: ${channel}`), { code: 'REMOTE_UNSUPPORTED', channel }));
      return;
    // A handler that answered `{ ok:false, error }` is a FAILURE — resolving it
    // hands the caller a failure dressed as a success. See REJECT_ON_NOT_OK.
    case 'failure':
      entry.reject(new Error(String((payload as { error?: unknown })?.error ?? 'The request failed.')));
      return;
    default:
      entry.resolve(payload);
      return;
  }
}

/** Returns false when the action was refused because the connection is down, so the caller
 *  can keep what the person typed instead of clearing it. */
function fire(type: string, payload: any): boolean {
  return send({ type, payload });
}

// `function` declarations below hoist, so this can sit above them.
const remotePages = createRemotePagesBridge(invoke, addListener, removeListener);

function addListener(channel: string, cb: Callback): Callback {
  let set = listeners.get(channel);
  if (!set) {
    set = new Set();
    listeners.set(channel, set);
  }
  set.add(cb);
  // App's session listeners are what the host's hello (session list, topics, status) needs to land on.
  if (channel === 'session:created') maybeSendClientReady();
  // The terminal's first listener takes everything that arrived before it existed.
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

function removeAllListeners(channel: string): void {
  listeners.delete(channel);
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
  // WHY the stamp: the stale-socket guard used to cover auth:ok only. A late frame from a
  // socket the connect timeout abandoned — or one replaced by a reconnect — was still
  // dispatched into the page as if it came from the current host connection (R2-17).
  if (generation !== connectionGeneration) return;
  framesReceived++;
  lastFrameAt = Date.now();
  if (computerSlow) setComputerSlow(false); // it answered
  let msg: any;
  // WHY (2026-12-21): a file read answered as a BINARY frame (shared/binary-frame.ts) arrives as an ArrayBuffer (binaryType is set
  // where the socket is made); it is turned into the same {type, id, payload} a JSON answer has, with `payload.bytes` a view.
  if (typeof data !== 'string') { msg = decodeBinaryFrame(data); if (!msg) return; }
  else { try { msg = JSON.parse(data); } catch { return; } }

  if (msg?.type === 'remote:piece') {
    const { id: pieceId, i, n, data: part } = msg.payload ?? {};
    if (typeof pieceId !== 'number' || typeof i !== 'number' || typeof n !== 'number' || typeof part !== 'string') return;
    const parts = pieceParts.get(pieceId) ?? [];
    parts[i] = part;
    pieceParts.set(pieceId, parts);
    // The computer sends a large answer's pieces back to back, so the last one completes it.
    if (i === n - 1) { pieceParts.delete(pieceId); handleMessage(parts.join(''), generation); }
    return;
  }

  const { type, id, payload } = msg;

  // Auth responses are handled separately
  if (type === 'auth:ok' || type === 'auth:failed') return;

  // Response to a pending request
  if (type?.endsWith(':response') && id && pending.has(id)) {
    const entry = pending.get(id)!;
    clearTimeout(entry.timeout);
    pending.delete(id);
    if (entry.type === 'session:list') markConnection('list');
    // The host answered "I don't implement this channel" (remote-server's
    // default case). Surface it — otherwise the caller, which mostly doesn't
    // check, renders an empty panel with no explanation.
    //
    // REJECT, don't resolve. The original version resolved "so nothing
    // crashes", which was exactly backwards: callers expect the channel's real
    // return SHAPE, so handing them {ok:false,unsupported:true} substitutes an
    // object where an array belongs. marketplace-context does
    //   theme.marketplace.list().catch(() => [])   → object survives the ||
    // and the next `for (const theme of themeEntries)` threw "undefined is not
    // a function" on a phone, taking out the whole screen.
    //
    // Rejecting restores the contract every caller was already written
    // against: before the default case existed these channels were dropped and
    // invoke() rejected on its 30s timeout, which is why `.catch(() => [])` is
    // everywhere. Now they reject in milliseconds instead of 30 seconds — the
    // fast-fail we wanted, without changing the type callers receive.
    //
    // noteUnsupported still fires first, so the explanatory toast is unaffected.
    // The ONLY place a response settles a caller's promise — see applyResponse.
    applyResponse(entry, String(type).replace(/:response$/, ''), payload);
    return;
  }

  // Push events: note where this session stands (the host numbers every session-scoped push), then hand it to the listeners.
  // A live terminal frame for a session this connection has not opened yet is dropped (see openedHere).
  if (type === 'pty:output' && !openedHere.has(payload?.sessionId) && !ptyEarly.has(payload?.sessionId)) return;
  const held = typeof payload?.sessionId === 'string' ? parked.get(payload.sessionId) : undefined;
  if (held) { held.push(() => { noteCursor(msg); routePush(type, payload); }); return; }
  noteCursor(msg);
  routePush(type, payload);
}

/** One push, handed to the listeners that registered for it. Used for a live message and for every push a `session.open` answer
 *  replays, so a filled screen is drawn by the SAME handlers as a live one (one-core R5-2). */
function routePush(type: string, payload: any): void {
  switch (type) {
    case 'pty:output': {
      const sid: string = payload.sessionId;
      // A frame from a different stream than the one this terminal drew — the host
      // restarted, or the session was recreated — with no restore pass to say so: clear
      // the terminal first instead of appending the new stream to the old screen
      // (T2 review, 12).
      const drawn = ptyOffsets.get(sid);
      if (drawn && typeof payload.epoch === 'string' && drawn.epoch !== payload.epoch) {
        if (listeners.get(`pty:output:${sid}`)?.size) dispatchEvent(`pty:reset:${sid}`);
        else backlogPty(sid, { kind: 'reset' });
      }
      let data: string = payload.data;
      const stillDrawn = ptyOffsets.get(sid);
      // WHY trim an overlap (one-core R5-2): an open's answer is cut at the moment the host finished reading the page, so a frame
      // that arrived live while the page was being read can also be inside it. Draw only the part past what this page holds.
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
      // The host cannot continue this terminal from where we were: clear it, then the
      // full buffer follows on the same ordered channel (and the same backlog).
      const sid: string = payload.sessionId;
      if (typeof payload.epoch === 'string') ptyOffsets.set(sid, { epoch: payload.epoch, units: 0 });
      if (listeners.get(`pty:output:${sid}`)?.size) dispatchEvent(`pty:reset:${sid}`);
      else backlogPty(sid, { kind: 'reset' });
      break;
    }
    case 'hook:replay-complete':
      dispatchEvent('hook:replay-complete', payload);
      break;
    case 'pty:raw-bytes':
      // Per-session dispatch only — no global consumer (xterm is per-session).
      // Payload data is base64-encoded raw PTY bytes from Android's
      // RawByteListener (Tier 1). usePtyRawBytes decodes to Uint8Array.
      dispatchEvent(`pty:raw-bytes:${payload.sessionId}`, payload.data);
      break;
    case 'hook:event':
      // T2 review (1): for a NATIVE ask the host announces a resolution BEFORE it replies
      // to the answer that caused it, so the answering phone would hear "resolved" first
      // and mark its own answer "Answered on the computer". An answer this shim has in
      // flight is ours — hide that one resolution; every other device still gets it. (A
      // Claude Code ask replies first — the relay announces on a microtask — and the card
      // is already answered when the resolution lands, so the reducer ignores it.)
      if (payload?.type === 'PermissionResolved' && answersInFlight.has(payload?.payload?._requestId)) break;
      dispatchEvent('hook:event', payload);
      break;
    case 'session:created':
      dispatchEvent('session:created', payload);
      break;
    case 'session:destroyed':
      forgetPtySession(payload?.sessionId || payload);
      // Forward exitCode alongside id so the chat reducer can surface
      // 'session-died' when a turn was in flight. Default 0 for older bridges.
      dispatchEvent(
        'session:destroyed',
        payload.sessionId || payload,
        typeof payload?.exitCode === 'number' ? payload.exitCode : 0,
        // Batch 2 (§3): what the desktop is showing, so a phone whose conversation went
        // away can open it. Null from a host that does not send it.
        typeof payload?.focus?.sessionId === 'string' ? payload.focus.sessionId : null,
      );
      break;
    case 'session:renamed':
      dispatchEvent('session:renamed', payload.sessionId, payload.name);
      break;
    case 'session:moved':
      // Plan 2b — another device took over this session's lease. Forward the
      // whole payload ({ sessionId, device?, claudeSessionId?, projectSlug?,
      // projectPath? }) so App.tsx's MovedGate can show it and offer Resume
      // (parity with preload's enriched sessionMoved).
      dispatchEvent('session:moved', payload);
      break;
    case 'session:meta-changed':
      // Forward note too — set-note broadcasts {sessionId, note} (no flag), and
      // narrowing to {flag, value} silently dropped it. Preload forwards the
      // raw payload; this now matches.
      dispatchEvent('session:meta-changed', payload.sessionId, { flag: payload.flag, value: payload.value, note: payload.note });
      break;
    case 'tags:changed':
      dispatchEvent('tags:changed', undefined, payload || {});
      break;
    case 'session:permission-mode':
      // Corrects React's optimistic Shift+Tab cycling state. From the Android app's own runtime (it has no raw terminal bytes in the
      // renderer) AND, since one-core R5-4a, from the computer's host, which reads the mode footer off the terminal once for every screen.
      dispatchEvent('session:permission-mode', payload.sessionId, payload.mode);
      break;
    case 'session:live':
      // The shared lines and live facts the host's record publishes (one-core R5-4a): queue, model label, dividers, the compaction
      // spinner and prompt cards. An older computer never sends it.
      if (payload && typeof payload === 'object') dispatchEvent('session:live', payload);
      break;
    case 'status:data':
      dispatchEvent('status:data', payload);
      break;
    case 'attention:chime':
      dispatchEvent('attention:chime');
      break;
    case 'session:summary':
      // The small per-session facts every session's dot is drawn from (one-core R5-3). Kept so a screen that subscribes AFTER the
      // host's push (App mounts after auth:ok; the host pushes at connect) is handed the latest at once instead of waiting for a change.
      if (payload && typeof payload === 'object') { lastSessionSummaries = payload; dispatchEvent('session:summary', payload); }
      break;
    case 'ui:action':
      dispatchEvent('ui:action:received', payload);
      break;
    case 'transcript:event':
      dispatchEvent('transcript:event', payload);
      break;
    case 'transcript:shrink':
      dispatchEvent('transcript:shrink', payload);
      break;
    case 'prompt:show':
      dispatchEvent('prompt:show', payload);
      break;
    case 'prompt:dismiss':
      dispatchEvent('prompt:dismiss', payload);
      break;
    case 'prompt:complete':
      dispatchEvent('prompt:complete', payload);
      break;
    case 'syncspaces:event':
      // Cross-device sync-space engine events (synced/conflict/oversize/error)
      // flow to any listener registered via window.claude.syncSpaces.onEvent().
      // Broadcast (no sessionId).
      dispatchEvent('syncspaces:event', payload);
      break;
    case 'github:connect-done':
      // Connect-GitHub device flow settled on the host. Payload is
      // {ok, login?, error?} — the token NEVER travels over the WS. Flows to
      // window.claude.github.onConnectDone(). Broadcast (no sessionId).
      dispatchEvent('github:connect-done', payload);
      break;
    case 'appearance:sync':
      dispatchEvent('appearance:sync', payload);
      break;
    case 'theme:reload':
      // Fix: without this case, Android theme installs never refreshed the
      // appearance picker. SessionService broadcasts {type:'theme:reload',
      // payload:{slug}} after install + on file-watcher events; we unwrap
      // slug to match theme-context's onReload(slug) signature.
      dispatchEvent('theme:reload', payload?.slug);
      break;
    case 'dev:install-progress':
      // WHY: dev.onInstallProgress subscribers listen on this channel.
      // The server emits one line at a time (string payload) while cloning
      // the workspace. We forward the raw payload so the cb receives a string.
      dispatchEvent('dev:install-progress', payload);
      break;
    case 'engine:install-progress':
      dispatchEvent('engine:install-progress', payload);
      break;
    case 'engine:status-changed':
      dispatchEvent('engine:status-changed', payload);
      break;
    case 'models:download-progress':
      // WHY: models.onDownloadProgress subscribers listen on this channel.
      dispatchEvent('models:download-progress', payload);
      break;
    case 'engine:models-changed':
      // WHY: engine.onModelsChanged subscribers listen on this channel.
      dispatchEvent('engine:models-changed', payload);
      break;
    case 'native:model-state':
      // WHY: native.onModelState subscribers (ChatView banner) listen here.
      dispatchEvent('native:model-state', payload);
      break;
    case 'native:permission-mode':
      // WHY: native.onPermissionMode subscribers (the status-bar chip) listen here.
      dispatchEvent('native:permission-mode', payload);
      break;
    case 'system:back':
      // Android hardware back press → routed to useDismissTop via the
      // window.claude.system.onBack subscriber registered in App.tsx. No
      // payload is used — the event itself is the signal.
      dispatchEvent('system:back', payload);
      break;
    case 'pages:socket-event':
      // A live page socket's push, for the one client that owns it (remote-pages-bridge.ts).
      remotePages.push(payload);
      break;
    case 'pages:changed':
      // YouCoded Pages: the host's fresh page list after any change in a home.
      dispatchEvent('pages:changed', payload);
      break;
    case 'artifacts:changed':
      // Artifact viewer update event — dispatched when artifacts are added,
      // modified, or excluded. The payload contains change metadata.
      dispatchEvent('artifacts:changed', payload);
      break;
    case 'git:changed':
      dispatchEvent('git:changed', payload);
      break;
    case 'docComments:changed':
      // Document comments (T3): {path} of the source file whose comments
      // changed — client re-lists, no diff payload (design §1.6). Un-filtered
      // broadcast (§1.5 "Broadcast scope"): a window not showing that path
      // ignores it cheaply, same as pages:changed above.
      dispatchEvent('docComments:changed', payload);
      break;
    case 'specialists:event':
      // Task 8 — push-only (see ipc-handlers.ts's nativeHost.on('specialists-
      // event', ...) forwarder). window.claude.on.specialistEvent subscribers
      // receive the SpecialistsEvent payload verbatim.
      dispatchEvent('specialists:event', payload);
      break;
    case 'agy:side-update':
      // Push-only (ipc-handlers.ts agy publishers). window.claude.on.agySideUpdate subscribers get the event verbatim.
      dispatchEvent('agy:side-update', payload);
      break;
    case 'native:shell-event':
      // G-1 — push-only (ipc-handlers.ts's nativeHost.on('shell-event', …)
      // forwarder). window.claude.on.shellEvent subscribers get the ShellEvent.
      dispatchEvent('native:shell-event', payload);
      break;
    case 'native:session-context':
      // "What the assistant was given" — push-only (ipc-handlers.ts's
      // nativeHost.on('session-context', …) forwarder). A client that connects LATER is handed it by session.open.
      dispatchEvent('native:session-context', payload);
      break;
    case 'voice:event':
      // Voice typing push events from the ANDROID host (readiness / level /
      // partial words / final / heartbeat / error). window.claude.voice.onEvent
      // subscribers get the payload verbatim. Broadcast — no sessionId, because
      // there is one microphone on the device, not one per conversation.
      dispatchEvent('voice:event', payload);
      break;
    case 'social:presence-event':
      // Presence relay (Task 6). The host forwards one presence event (server
      // protocol frame or synthetic connection-state event). window.claude.social
      // .onPresenceEvent subscribers registered via addListener receive the
      // payload object verbatim; the renderer (Task 7) interprets it.
      dispatchEvent('social:presence-event', payload);
      break;
    case 'first-run:state':
      // The phone's own backend runs setup (sign-in) for this device: its wizard's progress (firstRun.onStateChanged).
      dispatchEvent('first-run:state', payload);
      break;
  }
}

export function connect(passwordOrToken: string, isToken = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const generation = ++connectionGeneration;
    // One socket at a time. WHY retire the previous one (review of the 2026-09-11 fixes, finding
    // 2): an attempt left running — "Enter password instead" while offline, or the Android app
    // going back to its own runtime — kept its handlers, and they wrote through the shared `ws`.
    // Its late open set "authenticating" over a working connection and sent a second sign-in on
    // it; its late close set "disconnected". Every handler below is bound to its own socket.
    if (ws) retireSocket(ws);
    setConnectionState('connecting');
    startConnection();
    sendBeforeSignIn = false;
    for (const sid of [...parked.keys()]) releaseParked(sid);   // an old connection's held pushes: the new one refills anyway
    // Decided now, not when the close arrives: by then the Android app may already have gone back
    // to its own runtime, which changes the answer (finding 1).
    const localBridge = isAndroidAppPage() && !targetUrl;
    // Security: when connecting to the local Android bridge (file:// protocol),
    // use the auth token passed via URL query param by WebViewHost.
    // The token is in the URL so it's available before any JS runs (no race).
    const bridgeToken = new URLSearchParams(location.search).get('bridgeToken');
    // refillPush: this page refills one conversation on `session:refill`, so the computer need not hang up on it
    // when one fill never completes (remote-server dropAudience, 2026-10-22). pieces: it puts a large answer back together
    // from `remote:piece` frames, so a slow load never reads as silence (remote-server PIECE_CHARS).
    const authMsg = localBridge && bridgeToken
      ? { type: 'auth', token: bridgeToken, refillPush: true, pieces: true, binary: true }
      : isToken
        ? { type: 'auth', ...splitCredential(passwordOrToken), readyHandshake: true, refillPush: true, pieces: true, binary: true }
        : { type: 'auth', password: passwordOrToken, deviceName: describeThisDevice(), readyHandshake: true, refillPush: true, pieces: true, binary: true, previousDeviceId: deviceRowFor(getWsUrl()) };
    // A computer that holds early requests gets the list and the conversation with the sign-in, not a round trip later. A browser page
    // was served by the computer it talks to (no target), so it is that computer's own version and always may; the Android app's page
    // is its own build, so it waits until a computer has said so once.
    const mayPipeline = !localBridge && (!targetUrl || hostPipelines(getWsUrl()));
    // WHY in the opening request (2026-10-22 phone speed): a saved sign-in and those requests ride the socket's subprotocol names
    // (shared/first-frames.ts), so the computer answers them with its "connected" — one round trip (~470 ms on a phone) sooner. Not
    // the password (the gate's sign-in): that stays a message. A computer that does not take them picks the plain name, and onopen
    // sends the same messages itself.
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
    // WHY: a WebView's default is Blob, which cannot be read synchronously; ArrayBuffer is what the frame reader takes.
    socket.binaryType = 'arraybuffer';
    hostBinaryFrames = false;
    const isCurrent = () => generation === connectionGeneration && ws === socket;

    // Track whether the socket ever got to OPEN. Lets onclose tell the difference
    // between "couldn't reach host" (TCP refused, Android cleartext block,
    // firewall) and "reached server but it closed without a proper auth reply"
    // (rate limit 4029, server auth timeout 4000) — the previous generic
    // "Connection closed before auth" error hid both cases.
    let didOpen = false;

    // Timeout if WebSocket stays in CONNECTING state (network unreachable, etc.)
    const connectTimeout = setTimeout(() => {
      if (isCurrent() && socket.readyState === WebSocket.CONNECTING) {
        console.error('[remote-shim] connect timeout to', getWsUrl());
        // Retired, not only closed: its close event must not run the close handler below as well.
        retireSocket(socket);
        ws = null;
        setConnectionState('disconnected');
        reject(signInError('Connection timed out', { kind: 'unreachable' }));
      }
    }, 15_000);

    socket.onopen = () => {
      if (!isCurrent()) return;
      didOpen = true;
      markConnection('open');
      clearTimeout(connectTimeout);
      setConnectionState('authenticating');
      if (socket.protocol === TOOK_FRAMES_PROTOCOL) return;   // the computer took them from the opening request
      if (firstFrames) { for (const frame of firstFrames) socket.send(frame); return; }
      socket.send(JSON.stringify(authMsg));
      if (mayPipeline) { sendBeforeSignIn = true; startEarlyRequests(generation); }
    };

    let authResolved = false;
    // The computer answered auth:failed on THIS socket. Its close must not start a reconnect:
    // the same credential gets the same answer, and a loop of refusals is what trips the host's
    // slowdown for every other device.
    let refused = false;

    socket.onmessage = (event) => {
      if (!authResolved) {
        let msg: any;
        try { msg = JSON.parse(event.data); } catch { return; }

        if (msg.type === 'auth:ok') {
          // WHY the guard: without it a late auth:ok from a socket we already replaced
          // rebinds the CURRENT connection's handlers to the dead one.
          if (!isCurrent()) return;
          myDeviceId = msg.deviceId ?? myDeviceId;
          if (typeof msg.deviceId === 'string' && msg.deviceId) rememberDeviceRow(getWsUrl(), msg.deviceId);
          authResolved = true;
          markConnection('signed-in');
          if (msg.pipelined === true) rememberPipelines(getWsUrl());
          hostBinaryFrames = msg.binaryFrames === true;
          // WHY here (one-core R4-1, S7): the host says what this screen can do, before anything announces the connection. An
          // older computer sends nothing and gets the conservative defaults. Replaced on EVERY auth:ok: a reconnect or a
          // switch between the Android app's own runtime and a paired computer takes the new host's answer.
          const bridge = (window as any).claude;
          if (bridge) {
            bridge.capabilities = normalizeCapabilities(msg.capabilities);
            bridge.protocolVersion = normalizeProtocolVersion(msg.protocolVersion);
          }
          // What the computer is showing, for a phone with no place of its own (batch 2 §3; read by App through `remote.focus`).
          hostFocusSessionId = typeof msg.focus?.sessionId === 'string' ? msg.focus.sessionId : null;
          reconnectDelay = 1000; // Reset backoff on success
          reconnectAttempts = 0;
          // Signed in: the sign-in screen is gone, and a later drop is the strip's to report.
          savedKeyListener = null;
          savedKeyStopped = false;
          console.log('[remote-shim] auth:ok from', getWsUrl());
          setConnectionState('connected');
          markConnectedForNotices();
          // WHY remote mode is declared HERE and not only in connectToHost: that function is
          // the ANDROID pairing path, and it was the only thing that ever set 'remote'. A
          // plain phone BROWSER opening the host's address goes through connect() instead,
          // so isRemoteMode() stayed false on the one surface the flag exists to describe.
          //
          // Everything keyed on it was therefore inert there: the attention classifier kept
          // polling the host for terminal text (which is what still put a channel id on
          // Destin's screen after I had "fixed" it), the theme kept trying to load a
          // wallpaper that only exists on the host, and Unpair stayed enabled on a phone.
          //
          // The test is the local bridge, not the platform string: an Android WebView on
          // file:// talks to a runtime on the same device and is genuinely local, while the
          // server tells every client `platform: 'desktop'`, so getPlatform() cannot answer
          // this. connectToHost still declares it explicitly for the Android-paired case,
          // which IS file:// and IS remote.
          // WHY at once, not through a dynamic import (2026-10-22 phone speed): the import landed AFTER the app had mounted, so its
          // local→remote listener flushed everything — the session list, the open conversation, the fill already running — and
          // listed and filled again. Every phone-browser load paid that twice, and an early-answered conversation was thrown away.
          if (!isAndroidLocal()) setConnectionMode('remote');

          // Fix: drain any messages queued during the cold-start window
          // (mount-time fetches that fired before auth completed). Must be
          // here, not in ws.onopen — the bridge rejects pre-auth traffic.
          flushSendQueue();
          // Whether this connection continues the same host's session (a reconnect) or starts one: a different host's positions mean
          // nothing, so a first connect to it forgets the terminal's and every conversation's, BEFORE anything asks for a fill.
          readyReconnect = hasConnectedBefore && lastReadyHost === getWsUrl();
          pieceParts.clear(); // a half-arrived answer from the last connection never completes
          openedHere.clear(); // every conversation is opened again on this connection
          ptyEarly.clear();
          if (!readyReconnect) { ptyOffsets.clear(); ptyBacklog.clear(); fillCursors.clear(); lastSessionSummaries = null; }
          lastReadyHost = getWsUrl();
          // A new round of fills starts with this connection (a connect or a reconnect): the strip says "restoring" until App has filled
          // every conversation it holds and reports how it went. WHY before the reconnect event: App's listener starts filling at once.
          beginFillRound();
          // A reconnect: screens that load data ask again for themselves, and App fills each conversation again from where it left off.
          if (hasConnectedBefore) rehydrate();
          // Readiness (batch 2): a new connection generation may send client:ready once.
          // On a reconnect App's listener is still registered, so it goes out right here;
          // on a first connect App mounts after this, and addListener sends it.
          readySentThisGeneration = false;
          maybeSendClientReady();
          hasConnectedBefore = true;
          reconcileUnknownOutcomes();
          // The secret comes back exactly once, at pairing; later connections answer with
          // the device id alone, so keep what is already stored.
          const token = msg.secret
            ? `${msg.deviceId}:${msg.secret}`
            : (localStorage.getItem('youcoded-remote-token') ?? msg.deviceId ?? '');
          if (token) localStorage.setItem('youcoded-remote-token', token);
          // Keep __PLATFORM__ when the Android app connects to a computer: it answers "electron" but this is a phone.
          // WHY via platformAfterHandshake: the Android app's own page must stay 'android' even when it talks to its
          // own on-phone backend (preservePlatform is false then) — otherwise the phone got the desktop's settings.
          // A phone's plain web browser still becomes 'browser' (touch-first) so its terminal/keyboard behave; a
          // mouse-first browser keeps the host's answer. `(pointer: coarse)` is the PRIMARY pointer only.
          {
            const platform = platformAfterHandshake({
              current: (window as any).__PLATFORM__,
              inAndroidApp: isAndroidAppPage(),   // WHY not a file: test: the phone app's page is https since the 2026-10-30 security work
              preserve: preservePlatform,
              touchFirst: isTouchFirstDevice(),
              hostPlatform: msg.platform,
            });
            if (platform) { (window as any).__PLATFORM__ = platform; markTerminalLayout(); }   // device.ts: styles learn the terminal layout
          }
          // Naming capability, straight off the handshake — no extra round
          // trip, and settled before the first paint that could show a naming
          // control. Absent on a host that has no naming backend (an Android
          // phone running Claude Code locally), which leaves every naming
          // control hidden rather than broken.
          const naming = (window as any).claude?.sessionNaming;
          if (naming) naming.available = msg.sessionNaming === true;
          resolve(token);
          // Switch to normal message handling
          socket.onmessage = (e) => handleMessage(e.data as string | ArrayBuffer, generation);
        } else if (msg.type === 'auth:failed') {
          if (!isCurrent()) return;
          authResolved = true;
          refused = true;
          const reason = String(msg.reason || 'refused');
          console.error('[remote-shim] auth:failed', reason);
          // Forget the saved key only when the computer will never take it, and only when it was
          // the key that was tried: a mistyped password says nothing about the saved one.
          if (isToken && KEY_IS_DEAD.has(reason)) localStorage.removeItem('youcoded-remote-token');
          setConnectionState('disconnected');
          reject(signInError(msg.reason || 'Authentication failed', { kind: 'refused', reason }));
          socket.close();
        }
        return;
      }

      handleMessage(event.data as string, generation);
    };

    socket.onclose = (event) => {
      clearTimeout(connectTimeout);
      // A socket that is no longer the current one (disconnect() closed it, or a newer attempt
      // replaced it) must not change the state of the one that is.
      if (!isCurrent()) return;
      if (!authResolved) {
        const url = getWsUrl();
        const code = event.code;
        const reason = event.reason;
        console.error('[remote-shim] ws closed before auth', { url, code, reason, didOpen });
        setConnectionState('disconnected');
        // Translate WS close scenarios into messages the paired-device UI can
        // actually act on. didOpen=false almost always means the socket never
        // completed the TCP/HTTP-upgrade handshake — on Android that's usually
        // the cleartext-traffic policy or a wrong host/port/firewall.
        let message: string;
        if (!didOpen && isAndroidAppPage() && !localBridge) {
          // WHY a check first (Destin, 2026-11-18, wording deck W-1): an out-of-date computer refuses the phone app's
          // page and looks unreachable to the socket; one that answers a web request is there, just too old.
          void computerAnswers(url).then((a) => reject(signInError(a ? PHONE_COMPUTER_TOO_OLD : PHONE_COMPUTER_UNREACHABLE, { kind: 'unreachable' }))); return;
        }
        if (!didOpen) {
          message = `Cannot reach host at ${url}. Check the host, port, and network (VPN/firewall).`;
        } else if (code === 4029) {
          message = 'Too many failed attempts. Wait a minute and try again.';
        } else if (code === 4000) {
          message = reason || 'Server closed the connection during auth.';
        } else {
          message = `Connection closed before auth (code ${code}${reason ? `: ${reason}` : ''}).`;
        }
        reject(signInError(message, { kind: didOpen ? 'closed' : 'unreachable' }));
        return;
      }

      // The Android app's own bridge keeps its old retry: its token comes from the page address,
      // and a refusal there during start-up is not an answer about a saved key.
      if (refused && !localBridge) {
        setConnectionState('disconnected');
        return;
      }

      // Another tab of this browser signed in with the same saved key and took over (CLOSE_REPLACED). Coming back would
      // take it back again, forever; the key stays good for whichever tab the person uses. The Android app is one page,
      // so for it this can only be its own dead connection being cleared: it reconnects as usual.
      const replaced = event.code === CLOSE_REPLACED && !isAndroidPaired() && !localBridge;
      if (isTerminalClose(event.code) || replaced) suppressReconnectingPhase = true;
      setConnectionState('disconnected');
      suppressReconnectingPhase = false;
      // Attempt reconnection — local bridge uses its own retry (token comes
      // from the URL each time), remote connections use stored session tokens.
      if (localBridge) {
        retryLocalBridge();
      } else if (replaced) {
        takenOver = true;
        noteRefusedAfterConnecting('replaced');
      } else if (isTerminalClose(event.code)) {
        // Unpaired or retired: the credential can never work again. Forget it so the next
        // attempt asks for the password once, rather than retrying forever.
        localStorage.removeItem('youcoded-remote-token');
        console.warn('[remote-shim] host refused this device permanently:', event.code, event.reason);
        noteRefusedAfterConnecting(event.code === 4003 ? 'revoked' : event.code === CLOSE_DEVICE_EXPIRED ? 'expired' : event.code === 4004 ? 'retired' : 'unsupported-version');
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

/**
 * A close code the host uses to say "do not come back with this credential": unpaired,
 * retired, or a version it cannot serve. Retrying any of these is guaranteed to fail, and
 * on upgrade day every device retrying at once is what would trip the host's own limiter.
 */
function isTerminalClose(code: number): boolean {
  return code === 4003 || code === 4004 || code === 4005 || code === CLOSE_DEVICE_EXPIRED; // 4006: signed out after 90 days unused
}

function scheduleReconnect(token: string): void {
  // Keep retrying, slowly, and keep the pairing. Disconnected is a state to show, not a
  // reason to forget who you are.
  // WHY the Android app too (2026-10-22 phone reliability, cause 1): after ten failures it used
  // to delete the paired computer and drop to the phone's own runtime — 3.5 to 6 minutes of a
  // sleeping laptop, about six times a day — and nothing ever reconnected. Only a computer that
  // refuses this phone's key (onSavedKeyAttemptFailed) or the person (disconnectFromHost) leaves now.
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

/** The Android app leaves a computer that refused its key for good, and goes back to its own runtime. */
function fallBackToLocalRuntime(): void {
  // Queued messages were for the computer: on the phone's own runtime they are wrong-destination.
  // disconnect() is not on this path (onclose only schedules a retry), so drop them here.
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
  forgetLastComputer();
  forgetConversationPhase();
  // WHY the mode flips in the .then (R4-1): capabilities change on the local runtime's auth:ok, so the mode changes WITH them, as in disconnectFromHost.
  connect('android-local', false).then(() => import('./platform')).then(({ setConnectionMode }) => setConnectionMode('local')).catch(() => {});
}

/** One attempt with the saved key failed: tell the sign-in screen, then try again, unless the
 *  computer refused the key or the person chose to type the password instead. */
function onSavedKeyAttemptFailed(err: unknown, token: string): void {
  const failure = signInFailureOf(err);
  if (failure?.kind === 'refused') {
    savedKeyListener?.({ type: 'refused', reason: failure.reason });
    if (hasConnectedBefore) noteRefusedAfterConnecting(failure.reason);
    if (isAndroidAppPage() && targetUrl) {
      // The Android app paired to a computer that will never take its key goes back to its own
      // runtime now. Any other refusal (remote access switched off on the computer) keeps the
      // pairing and keeps trying slowly: deleting it would unpair the phone (finding 1).
      if (KEY_IS_DEAD.has(failure.reason)) fallBackToLocalRuntime();
      else scheduleReconnect(token);
    }
    return;
  }
  savedKeyListener?.({ type: 'failed', kind: failure?.kind ?? 'closed' });
  if (savedKeyStopped) return;
  scheduleReconnect(token);
}

/**
 * Sign in with the key this browser saved at pairing, when the page loads. Returns false when
 * there is none, so the page asks for the password.
 *
 * WHY here and not in the page (it was `connect(token).catch(() => removeItem(key))` in
 * index.tsx): that deleted the key on ANY failure and never tried again, so a phone whose
 * browser reloaded the tab before its network came back had to type the password.
 */
export function startSavedKeySignIn(listener: (e: SavedKeySignInEvent) => void): boolean {
  const token = localStorage.getItem('youcoded-remote-token');
  if (!token) return false;
  savedKeyListener = listener;
  savedKeyStopped = false;
  connect(token, true).catch((err) => onSavedKeyAttemptFailed(err, token));
  return true;
}

/** "Try now": attempt at once instead of waiting out the backoff. */
export function retrySavedKeyNow(): void {
  const token = localStorage.getItem('youcoded-remote-token');
  if (!token || connectionState === 'connecting' || connectionState === 'authenticating') return;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  savedKeyStopped = false;
  connect(token, true).catch((err) => onSavedKeyAttemptFailed(err, token));
}

/** "Enter password instead": no more automatic attempts. The key stays; a page reload tries it. */
export function stopSavedKeySignIn(): void {
  savedKeyStopped = true;
  savedKeyListener = null;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
}

/** How long the wake check waits, with nothing at all arriving, before calling the connection
 *  dead. 10 s, not 5: right after waking a phone's radio and tunnel can take several seconds to
 *  come back, and a reply can queue behind a catch-up already on its way (review finding 3). */
const WAKE_CHECK_TIMEOUT_MS = 10_000;
/** Away at least this long, the computer has usually already given up on this connection: it closes one whose
 *  pings go unanswered for ~60 s (remote-server MAX_MISSED_PINGS), and a phone's browser freezes a hidden page. */
const LONG_AWAY_MS = 45_000;
/** How often the page looks at whether the computer is still talking, while it is in front. */
const HEARTBEAT_INTERVAL_MS = 10_000;
/** Silence that earns a question. Longer than the interval so a busy connection is never asked. */
const HEARTBEAT_IDLE_MS = 12_000;
/** How long that question may go unanswered before the connection is replaced.
 *  WHY 20 s, not 5 (2026-10-22 phone reliability, cause 2): measured on Destin's laptop, its app freezes 10–50 s about
 *  twenty times a day while awake. 5 s turned every freeze over ~17 s into a reconnect, a refill and a blocked Send —
 *  and a message sent in it reported failed though it arrived. With 20 s a freeze up to ~32 s is waited out
 *  ("Waiting for your computer…" after SLOW_AFTER_MS). A connection the network really lost is still replaced: sooner
 *  when the phone reports going offline. */
const HEARTBEAT_REPLY_MS = 20_000;
/** How long the question goes unanswered before the page says it is waiting for the computer. */
const SLOW_AFTER_MS = 5_000;
/** A queued send waits longer than an ordinary request: the measured freezes reach ~50 s, and a send that
 *  timed out at 30 s was reported failed and put back in the box while the computer then accepted it. */
const QUEUE_ACTION_TIMEOUT_MS = 60_000;
let wakeCheckInFlight = false;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

/**
 * The phone just woke, came back to this tab, or regained its network: make sure the connection
 * is real before the screens it is about to open ask it for anything.
 *
 * WHY (Destin, 2026-09-11: the project list was empty, then "randomly popped back in"): after
 * sleep a phone can hold a socket the computer already closed, which only times out much later,
 * or sit out a reconnect backoff of up to 30 s. Every request made meanwhile timed out after
 * 30 s, and the screens that asked stayed empty. Down: reconnect now. Up: one quick question,
 * and a connection that cannot answer it is replaced at once rather than waited on.
 */
export function checkConnectionAfterWake(awayMs = 0): void {
  // The phone's own backend has no saved key or computer to ask: when its connection is down, start over now instead of waiting
  // out the backoff (the phone slept; iOS freezes timers). A live connection is left alone.
  // WHY (iPhone lifecycle fix, backend F-2): this used to return for the phone's own backend, so wake/online never recovered it.
  if (isAndroidLocal()) {
    if (connectionState === 'disconnected' && hasConnectedBefore) retryLocalBridgeNow();
    return;
  }
  if (takenOver) return;
  markWake();
  if (!hasConnectedBefore) {
    // Still on the sign-in screen, trying the saved key: the network coming back is the moment to
    // try again, not the end of a backoff of up to a minute (finding 6).
    if (savedKeyListener && !savedKeyStopped && connectionState === 'disconnected') retrySavedKeyNow();
    return;
  }
  const token = localStorage.getItem('youcoded-remote-token');
  if (connectionState === 'connecting' || connectionState === 'authenticating') {
    // An attempt started before a long absence was frozen with the page and may hang until its 15 s timeout: start over.
    if (awayMs >= LONG_AWAY_MS && token && !savedKeyStopped) reconnectNow(token);
    return;
  }
  if (connectionState === 'disconnected') {
    if (token && !savedKeyStopped) reconnectNow(token);
    return;
  }
  // Away a long time: replace the connection now, without asking. WHY (Destin, 2026-10-22, choosing between this and
  // asking first: "lets just reconnect right away"): after minutes away the old connection was usually dead, and asking
  // first spent seconds waiting for an answer that never came (10 s, then 2.5 s) before reconnecting — most of the wait he
  // saw on resume. A new connection takes ~1 s and fetches only what was missed. The cost, accepted: a connection that
  // was still fine is replaced too, with a brief "reconnecting".
  if (awayMs >= LONG_AWAY_MS && ws) {
    abandonSocket(ws);
    if (token && !savedKeyStopped) reconnectNow(token);
    return;
  }
  // A short absence: ask first. A backgrounded phone's browser keeps answering the computer's pings, so after a few
  // seconds away the connection is usually still good (2026-10-22 phone reliability, cause 3); a dead one fails this
  // question within WAKE_CHECK_TIMEOUT_MS.
  probeConnection(WAKE_CHECK_TIMEOUT_MS, 'after waking');
}

/**
 * Ask the computer one cheap question and replace the connection if nothing at all comes back in
 * time. Shared by the wake check and the heartbeat; only the deadline differs.
 */
function probeConnection(timeoutMs: number, why: string): void {
  const socket = ws;
  if (!socket || wakeCheckInFlight) return;
  const token = localStorage.getItem('youcoded-remote-token');
  wakeCheckInFlight = true;
  const generation = connectionGeneration;
  const framesAtSend = framesReceived;
  const id = makeRequestId(generation);
  const settle = () => { clearTimeout(timeout); clearTimeout(slowTimer); pending.delete(id); wakeCheckInFlight = false; };
  // Still no answer after a few seconds: say so, without touching the connection.
  const slowTimer = setTimeout(() => {
    if (generation === connectionGeneration && ws === socket && framesReceived === framesAtSend) setComputerSlow(true);
  }, SLOW_AFTER_MS);
  const timeout = setTimeout(() => {
    settle();
    if (generation !== connectionGeneration || ws !== socket || connectionState !== 'connected') return;
    if (framesReceived > framesAtSend) return;   // the computer is talking: the connection is alive
    console.warn(`[remote-shim] no answer ${why}; replacing the connection`);
    abandonSocket(socket);
    if (token) reconnectNow(token);
  }, timeoutMs);
  // Any answer proves the socket is alive, including an older computer's "unsupported" — so
  // both outcomes settle the same way. Not invoke(): a check that timed out must not be kept
  // and asked about after the reconnect like a request the person made.
  pending.set(id, { resolve: settle, reject: settle, timeout, type: 'remote:ping' });
  try {
    socket.send(JSON.stringify({ type: 'remote:ping', id }));
  } catch {
    settle();
    abandonSocket(socket);
    if (token) reconnectNow(token);
  }
}

/**
 * While the page is in front, watch for a connection that stopped answering.
 *
 * WHY (Destin, 2026-09-11: buttons "feel unresponsive", and the dev log showed his phone's
 * socket dying every 55-90 s): the computer notices a dead connection within about a minute, but
 * the page noticed nothing at all until the person switched away and back. A tap meanwhile went
 * into a socket that no longer existed and said nothing for the full 30 s request timeout. The
 * page cannot send a protocol ping from a browser, so it asks the same cheap question the wake
 * check does — and only when the computer has gone quiet, so a busy connection costs nothing.
 */
function startHeartbeat(): void {
  if (heartbeatTimer || isAndroidLocal() || typeof setInterval !== 'function') return;
  lastFrameAt = Date.now();
  heartbeatTimer = setInterval(() => {
    if (connectionState !== 'connected' || !ws) return;
    // A hidden page is the wake check's business: browsers freeze its timers anyway, and a
    // phone in a pocket has nothing to feel slow about.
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

/** Stop listening to a socket that is dead or about to be, and report the drop. Its handlers go
 *  first: a closing handshake on a dead connection can take far longer than the check did, and
 *  a late frame or close from it must not reach the page or the connection that replaces it. */
function abandonSocket(socket: WebSocket): void {
  retireSocket(socket);
  if (ws === socket) ws = null;
  setConnectionState('disconnected');
}

/** Detach a socket's handlers and close it, so nothing it does afterwards reaches the page. */
function retireSocket(socket: WebSocket): void {
  socket.onopen = null;
  socket.onmessage = null;
  socket.onclose = null;
  socket.onerror = null;
  try { socket.close(); } catch { /* already gone */ }
}

/** Connect with the saved key now, dropping any backoff: the conditions that made it grow changed. */
function reconnectNow(token: string): void {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  reconnectDelay = 1000;
  reconnectAttempts = 0;
  connect(token, true).catch((err) => onSavedKeyAttemptFailed(err, token));
}

/**
 * Retry connecting to the local Android bridge server with exponential backoff.
 * Unlike scheduleReconnect (which uses stored tokens for remote servers), this
 * retries the local bridge auth flow — the bridge token comes from the URL each
 * time. Needed because the bridge server may not be listening yet when the
 * WebView first loads (race between onCreate and WebView render).
 */
// WHY no retry limit any more (iPhone lifecycle fix, backend F-2): after 5 tries (~16 s) the page gave up for good, so a phone
// that slept longer than that stayed silently dead until force-quit. It now keeps trying, slowly, and wake/online retry at once.
const MAX_LOCAL_RETRY_DELAY_MS = 15_000;
let localRetryCount = 0;
let localRetryTimer: ReturnType<typeof setTimeout> | null = null;

/** Try the phone's own backend again right now, dropping any backoff (wake, back online). */
export function retryLocalBridgeNow(): void {
  if (localRetryTimer) { clearTimeout(localRetryTimer); localRetryTimer = null; }
  localRetryCount = 0;
  connect('android-local', false).catch(() => retryLocalBridge());
}

export function retryLocalBridge(): void {
  if (localRetryTimer) return;

  // Backoff: 500ms, 1s, 2s, 4s, 8s, then every 15 s
  const delay = Math.min(500 * Math.pow(2, localRetryCount), MAX_LOCAL_RETRY_DELAY_MS);
  localRetryTimer = setTimeout(async () => {
    localRetryTimer = null;
    localRetryCount = Math.min(localRetryCount + 1, 10);
    try {
      await connect('android-local', false);
      localRetryCount = 0; // Reset on success
    } catch {
      retryLocalBridge(); // Schedule next attempt
    }
  }, delay);
}

function disconnect(): void {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  // A new generation, so a frame still buffered from the socket being closed is dropped by
  // handleMessage's stamp instead of landing in the page between here and the next connect.
  connectionGeneration++;
  suppressReconnectingPhase = true;
  if (ws) { ws.close(); ws = null; }
  setConnectionState('disconnected');
  suppressReconnectingPhase = false;
  forgetConversationPhase();
  localStorage.removeItem('youcoded-remote-token');
  // Drop any pre-auth queued messages on every disconnect() path. Covered
  // paths: explicit disconnect() calls, connectToHost (calls disconnect
  // first), and disconnectFromHost. In all cases the queue would otherwise
  // leak across hosts and flush to the wrong server on the next auth:ok.
  // Brief reconnect to the SAME host also loses the queue, but caller-side
  // invoke() 30s timeout still surfaces a clean error, and renderer
  // mount-time fetches re-issue idempotently on retry.
  // (MAX_RECONNECT_ATTEMPTS fallback in scheduleReconnect AND the
  //  catch block in connectToHost both clear the queue inline.)
  if (pendingSendQueue.length > 0) {
    console.warn('[remote-shim] discarding', pendingSendQueue.length,
      'queued messages on disconnect');
    pendingSendQueue = [];
  }
}

/**
 * Connect to a remote desktop server. Disconnects from the current server first.
 * __PLATFORM__ is preserved as 'android' so touch adaptations stay active.
 *
 * WHY no Tailscale pre-check any more (2026-10-22 phone reliability): it asked the phone's OWN
 * backend `remote:detect-tailscale`, which runs a `tailscale` program that does not exist inside
 * the Android app — so it could only ever answer "not connected". A computer that cannot be
 * reached already fails the connect with "Can't reach your computer".
 */
export async function connectToHost(host: string, port: number, password: string): Promise<void> {
  // WHY first, before disconnecting anything (2026-10-30 audit A1): plain ws:// is allowed only to a Tailscale address; a refused
  // address leaves the current connection alone. `cleartextRefused` lets the sign-in gate stop retrying (it can never succeed).
  if (!isConnectionAllowed(`ws://${host}:${port}/ws`)) throw Object.assign(new Error(TAILSCALE_ONLY_MESSAGE), { cleartextRefused: true });
  const { setConnectionMode } = await import('./platform');

  // Disconnect from current server (local bridge or previous remote)
  disconnect();

  // Reject any pending requests from the old server
  for (const entry of pending.values()) {
    clearTimeout(entry.timeout);
    entry.reject(new Error('Server switched'));
  }
  pending.clear();
  // Note: pre-auth send queue was already cleared inside disconnect() above.

  // Point at the desktop server (defer localStorage until auth succeeds)
  targetUrl = `ws://${host}:${port}/ws`;
  preservePlatform = true;

  try {
    await connect(password, false);
    // Connection succeeded — persist remote target for session restore
    localStorage.setItem('youcoded-remote-target', targetUrl);
    rememberLastComputer(host, port);
    preservePlatform = false;
    setConnectionMode('remote');
  } catch (err) {
    console.error('[remote-shim] connectToHost failed:', (err as Error)?.message);
    // Same leak class as scheduleReconnect's MAX_RECONNECT branch:
    // queue may hold messages bound for the failed remote target. They
    // were enqueued during the 'authenticating' window after disconnect()
    // already cleared the queue at the top of connectToHost. ws.onclose's
    // pre-auth path doesn't call disconnect(), so we must clear here
    // before falling back to the local bridge — otherwise stale messages
    // would flush to the local bridge on its auth:ok.
    if (pendingSendQueue.length > 0) {
      console.warn('[remote-shim] discarding', pendingSendQueue.length,
        'queued messages on connectToHost failure fallback');
      pendingSendQueue = [];
    }
    // Reset remote state and reconnect to local bridge
    targetUrl = null;
    preservePlatform = false;
    localStorage.removeItem('youcoded-remote-target');
    connect('android-local', false).catch(() => {});
    throw err;
  }
}

/**
 * Disconnect from a remote desktop and reconnect to the local bridge server.
 */
export async function disconnectFromHost(): Promise<void> {
  const { setConnectionMode } = await import('./platform');

  disconnect();

  for (const entry of pending.values()) {
    clearTimeout(entry.timeout);
    entry.reject(new Error('Server switched'));
  }
  pending.clear();
  // Note: pre-auth send queue was already cleared inside disconnect() above.

  // Clear remote target — getWsUrl() falls back to localhost:9901
  targetUrl = null;
  localStorage.removeItem('youcoded-remote-target');
  // The person chose to leave this computer: do not go back to it at the next launch.
  forgetLastComputer();
  preservePlatform = false;

  // Reconnect to local bridge
  await connect('android-local', false);

  setConnectionMode('local');
}

/**
 * Opens a browser file picker, reads selected files as base64,
 * uploads each to the remote desktop via WebSocket, and returns
 * the desktop-side file paths.
 */
async function pickAndUploadFiles(): Promise<string[]> {
  // Create a hidden file input and trigger the native picker
  const paths: string[] = [];
  const files = await new Promise<FileList | null>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    // No `accept` attribute on purpose — the attachment picker must default to
    // ALL file types (Destin's 2026-08-12 request). The old whitelist here made
    // mobile browsers open a media-biased picker and desktop browsers preselect
    // a "Custom Files" filter. Browsers can't offer a multi-category filter
    // dropdown like Electron's native dialog, so "no accept" IS the whole fix.
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', () => {
      resolve(input.files);
      document.body.removeChild(input);
    });
    // WHY the browser's own 'cancel' event (2026-12-22): the old code guessed "cancelled" 300 ms after the page got focus
    // back, but a browser may report the chosen file later than that (a big photo, a slow system picker), and the file was
    // then dropped without a word.
    input.addEventListener('cancel', () => {
      resolve(null);
      input.remove();
    });
    input.click();
  });

  if (!files || files.length === 0) return [];

  // Read each file as base64 and upload to the desktop
  for (const file of Array.from(files)) {
    const uploaded = await uploadFileToDesktop(file);
    if (uploaded) paths.push(uploaded);
  }
  return paths;
}

/** A File as base64 text, encoded by the browser itself (see uploadFileToDesktop). */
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

/**
 * Uploads one browser File to the remote desktop (base64 over the 'file:upload' route) and returns the
 * desktop-side path, or null if it did not arrive (a refusal sentence is announced here).
 * WHY extracted (card #134): the Attach button and a pasted picture must share one upload route, so both
 * honour the same size-cap refusal and remember the same preview copy.
 */
async function uploadFileToDesktop(file: File): Promise<string | null> {
  try {
    // WHY the size check FIRST (2026-12-21): the computer refuses anything over the cap anyway, but the old code read the whole
    // file and built a character string out of it before it found out — seconds of frozen page for a video the computer was
    // always going to refuse. Same sentence as the computer's.
    if (file.size > MAX_UPLOAD_BYTES) { announce(UPLOAD_TOO_LARGE_SENTENCE, { durationMs: 5000 }); return null; }
    // WHY the browser's own encoder (FileReader.readAsDataURL) instead of a per-character loop: it runs natively, off the page's
    // script thread, and never builds the intermediate string. The "data:…;base64," prefix is cut off.
    const base64 = await fileToBase64(file);
    const result = await invoke('file:upload', {
      name: file.name,
      data: base64,
      size: file.size,
    });
    // WHY (2026-10-01 one-core R3-SEC): a refusal (file over the size cap) now comes back as a sentence; show it instead of dropping the file silently.
    if (result?.path) { rememberAttachmentPreview(result.path, file); /* card #194: the browser's own copy, for the card's picture */ return result.path; }
    if (typeof result?.error === 'string') announce(result.error, { durationMs: 5000 });
  } catch (err) {
    console.error('Failed to upload file:', file.name, err);
  }
  return null;
}

/**
 * Card #134: a picture pasted on a phone. The desktop's own clipboard is unreachable from a phone, so the picture
 * comes from the paste itself (`pasted`) or, for the right-click Paste route, the browser's clipboard if it allows
 * reading one. Returns the desktop path, or undefined for every "nothing to attach" case (nothing there, reading
 * not allowed, or an upload that already announced its own refusal) so the composer stays silent.
 */
async function uploadPastedImage(pasted?: File): Promise<string | undefined> {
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
  // A pasted File from some browsers has an empty or generic name; give it one so the desktop copy is recognisable as a picture.
  const named = file.name && /\.[a-z0-9]+$/i.test(file.name) ? file : new File([file], `pasted-image.${(file.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '')}`, { type: file.type });
  return (await uploadFileToDesktop(named)) ?? undefined;
}

/** Install the window.claude shim. Call once on app startup in browser mode. */
export function installShim(): void {
  // The Android app's own pushes (voice words) arrive through its host object, not the socket.
  setAndroidHostEventSink((type, payload) => dispatchEvent(type, payload));
  // Wake checks (2026-09-11): see checkConnectionAfterWake. Guarded for pages without a DOM.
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
    // The phone says its network is gone: the connection is too. Say "Reconnecting" now instead of after the
    // heartbeat's longer wait (2026-10-22), and keep trying; 'online' tries again at once.
    window.addEventListener('offline', () => {
      if (connectionState !== 'connected' || !ws || isAndroidLocal()) return;
      abandonSocket(ws);
      const token = localStorage.getItem('youcoded-remote-token');
      if (token && !savedKeyStopped) scheduleReconnect(token);
    });
    // A page restored from the browser's back/forward cache kept its old socket object.
    window.addEventListener('pageshow', (e) => { if ((e as PageTransitionEvent).persisted) checkConnectionAfterWake(); });
  }
  // Android WebView (file://) always starts in local mode — clear any stale remote target
  // that could redirect connect('android-local') to a dead remote server
  if (isAndroidAppPage()) {
    localStorage.removeItem('youcoded-remote-target');
    localStorage.removeItem('youcoded-remote-token');
  } else {
    // Browser: restore remote target from previous session (e.g., page reload while in remote mode)
    const savedTarget = localStorage.getItem('youcoded-remote-target');
    if (savedTarget) {
      targetUrl = savedTarget;
      preservePlatform = true; // Will be set on next auth:ok
      // Restore connection mode synchronously so components render correctly on first paint
      import('./platform').then(({ setConnectionMode }) => setConnectionMode('remote'));
    }
  }

  (window as any).claude = {
    // Conservative until the host's auth:ok says more (see the auth:ok branch).
    capabilities: { ...REMOTE_SCREEN_CAPABILITIES },
    protocolVersion: 0,
    // Parity with preload's devLabel. Always null here: a remote/Android client
    // has no process env, and the label describes the DEV INSTANCE you're sitting
    // in front of, not the host it happens to be talking to.
    devLabel: null,
    // Session naming. `available` starts FALSE and is set by the one-time probe
    // below, because a phone running Claude Code locally has no naming backend
    // at all — no provider registry, no ownership store — and the UI decides
    // whether the feature exists by asking this object. Painting the settings
    // card and the rename pencil and only then failing would be worse than not
    // offering them: naming-api.ts treats available:false exactly like a host
    // that never heard of naming, which is today's behaviour there.
    sessionNaming: {
      available: false,
      get: () => invoke('session-naming:get'),
      set: (value: unknown) => unwrapRemote(invoke('session-naming:set', { value })),
      title: (sessionId: string, fallback: string) =>
        invoke('session-naming:title', { sessionId, fallback }),
      rename: (sessionId: string, title: string) =>
        unwrapRemote(invoke('session-naming:rename', { sessionId, title })),
    },
    session: {
      // WHY: the Android-local router explicitly refuses these; a paired desktop uses its real admission owner.
      handoff: {
        begin: (conversationId: string, provider: 'claude' | 'native', create?: import('../shared/types').HandoffCreateParams) => invoke('handoff:begin', { conversationId, provider, create }),
        status: (id: string) => invoke('handoff:status', { id }),
        wait: (id: string) => invoke('handoff:wait', { id }),
        retry: (id: string) => invoke('handoff:retry', { id }),
        savedCopy: (id: string, consent: boolean) => invoke('handoff:saved-copy', { id, consent }),
        force: (id: string, consent: boolean, expectedHolderId: string) => invoke('handoff:force', { id, consent, expectedHolderId }),
        cancel: (id: string) => invoke('handoff:cancel', { id }),
        setCreateParams: (id: string, create: import('../shared/types').HandoffCreateParams) => invoke('handoff:create-params', { id, create }),
      },
      create: (opts: any) => invoke('session:create', withStartSize(opts)),   // the size it will keep: terminal-hidden-size.ts
      // The ONE way a conversation is filled (one-core R5-2; the host half is main/session-open.ts). Sends where this page got to (`have`,
      // and how far the terminal drew) and answers with a page or just the events it missed; the caller applies the answer and then
      // calls `play` for the pushes in it. The phone's own backend is the same desktop backend, so it fills the same way (2026-10-14).
      open: (req: { sessionId: string; claudeSessionId?: string; projectSlug?: string; fresh?: boolean }) => openSessionRemote(req),
      // Stop being sent ONE conversation (one-core R5-3). `open` starts a watch, this ends it. What the page has drawn stays, and so does
      // its position (`fillCursors`), so opening it again resumes with just what happened meanwhile.
      unwatch: (sessionId: string) => {
        // The terminal frames of an unwatched session are dropped from this moment, even one already on the wire.
        openedHere.delete(sessionId);
        ptyEarly.delete(sessionId);
        return invoke('session:unwatch', { sessionId });
      },
      peerTitles: () => invoke('session:peer-titles') as Promise<Record<string, string>>,
      stopWorkflow: (sessionId: string, name?: string) => invoke('session:workflow-stop', { sessionId, name }),
      // Hand a list of pushes (an open's `before` / `after`) to the same listeners a live push reaches.
      play: (pushes: Array<{ type: string; payload: unknown }>) => playPushes(pushes),
      // The host asks a PHONE to fill again by closing its connection (the reconnect fills everything), so this never fires here.
      // The computer's fill of one conversation never completed (its hold expired): App fills that one again.
      onRefill: (cb: (sessionId: string) => void) => {
        const handler = addListener('session:refill', (p: { sessionId?: unknown }) => { if (typeof p?.sessionId === 'string') cb(p.sessionId); });
        return () => removeListener('session:refill', handler);
      },
      destroy: (sessionId: string) => invoke('session:destroy', { sessionId }),
      list: () => takeEarlyList() ?? invoke('session:list'),
      // includeOpen: also list the chats open right now, marked `open` (a page's chat list; the Resume list leaves them out).
      browse: (opts?: { includeOpen?: boolean }) => invoke('session:browse', opts?.includeOpen ? { includeOpen: true } : undefined),
      // Fix: parameter order MUST match preload.ts — (sessionId, projectSlug, count, all).
      // The shim previously declared (sessionId, count, all, projectSlug), so every
      // caller's project slug landed in `count` and 10 landed in `all` (truthy),
      // making the host return the ENTIRE transcript on every remote/Android
      // initial history load (tens of MB over the WS for large conversations).
      // `count || 10` / `all || false` mirror preload so the wire always carries
      // real number/boolean types (Android's optInt/optBoolean and the server's
      // slice(-count) both need them). Guard: SessionBridge.loadHistory (shared/backend-contract.ts,
      // parameter types) + remote-shim.test.ts (the order on the wire).
      loadHistory: (sessionId: string, projectSlug: string, count?: number, all?: boolean) =>
        invoke('session:history', { sessionId, projectSlug, count: count || 10, all: all || false }),
      switch: (sessionId: string) => invoke('session:switch', { sessionId }),
      // Shape parity with preload (batch 2 §2). A phone or browser has no desktop window
      // whose selection main could cache, and the host ignores the channel anyway.
      noteSelected: (_sessionId: string | null) => {},
      // Set a named flag on a past session (complete, priority; helpful retired).
      setFlag: (sessionId: string, flag: string, value: boolean) =>
        invoke('session:set-flag', { sessionId, flag, value }),
      // The host's per-session answer lock (menu-answer-lock.ts, review F4).
      menuLock: (sessionId: string, holder: string, action: 'acquire' | 'release'): Promise<boolean> =>
        invoke('session:menu-lock', { sessionId, holder, action }),
      // Toggle a custom user tag on a past session.
      setTag: (sessionId: string, tagId: string, value: boolean) =>
        invoke('session:set-tag', { sessionId, tagId, value }),
      // Set the freeform note on a past session.
      setNote: (sessionId: string, note: string) =>
        invoke('session:set-note', { sessionId, note }),
      // Read a session's applied tag ids + note (used by the in-session Tag chip).
      getMeta: (sessionId: string) => invoke('session:get-meta', { sessionId }),
      // Welcome back (design §3): implemented for SharedBridge parity, but the
      // renderer's own gating (App.tsx, T4) never calls this off-desktop —
      // remote browsers and Android don't show the Welcome back screen (S-phone).
      reopenList: () => invoke('session:reopen-list'),
      forgetReopen: (ids: string[]) => invoke('session:forget-reopen', { ids }),
      canSend: () => ws?.readyState === WebSocket.OPEN && connectionState === 'connected',
      sendInput: (sessionId: string, text: string, notice?: 'model-switch', sendId?: string) => (noteSendEpoch(sessionId, sendId), fire('session:input', { sessionId, text, notice, sendId })),
      queue: { action: (sessionId: string, action: import('../shared/conversation-queue-channel-types').ConversationQueueAction) => {
        return (action.kind === 'enqueue' && noteSendEpoch(sessionId,action.payload.sendId), invoke('session:queue-action', { sessionId, action }, { timeoutMs: QUEUE_ACTION_TIMEOUT_MS }));
      } },
      control: (sessionId: string, request: import('../shared/claude-control-types').ClaudeControlRequest) => {
        if (request.kind === 'send-text') noteSendEpoch(sessionId, request.sendId);
        // WHY: the computer answers /compact only when the summary is written (often over a minute), so the ordinary 30 s
        // limit made a phone report "can't tell" for a compaction that worked. Wait out the computer's own backstop, plus room
        // for the minute it may sit before Claude Code picks it up.
        const compact = request.kind === 'command' && request.command === 'compact';
        return invoke('session:claude-control', { sessionId, request }, compact ? { timeoutMs: COMPACT_CONTROL_TIMEOUT_MS + 2 * 60_000 } : undefined);
      },
      // WHY a no-op (2026-10-14, Android clean rebuild): only the old Kotlin runtime needed the page to read its terminal for it;
      // every host now runs the desktop backend, which reads the terminal itself (session-screens.ts).
      reportInputBlocked: (_sessionId: string, _blocked: boolean) => {},
      // What the computer noted for these send ids (one-core R5-4b), asked about with the record epoch each message was SENT under (`sendEpochs`),
      // never the one the page holds now: after a computer restart and a refill the new epoch would say "not received" about a message the old
      // computer did receive.
      sendOutcomes: async (sessionId: string, ids: string[]) => {
        // Group by the epoch each message was sent under; an id this page never sent (or lost on reload) has none, and the computer answers "unknown".
        const groups = new Map<string | undefined, string[]>();
        for (const id of ids) { const e = sendEpochs.get(id); groups.set(e, [...(groups.get(e) ?? []), id]); }
        let epoch: string | null = null; const outcomes: Record<string, 'received' | 'not-received' | 'unknown'> = {};
        const replies = await Promise.all([...groups].map(([e, group]) => invoke('session:send-outcomes', { sessionId, ids: group, ...(e ? { epoch: e } : {}) })));
        for (const r of replies) { epoch = r?.epoch ?? epoch; Object.assign(outcomes, r?.outcomes ?? {}); }
        return { epoch, outcomes };
      },
      resize: (sessionId: string, cols: number, rows: number) => fire('session:resize', { sessionId, cols, rows }),
      signalReady: (sessionId: string) => fire('session:terminal-ready', { sessionId }),
      // WHY a no-op and not a message to the host: flow control belongs to the desktop's OWN window.
      // A phone or browser paired to the desktop must never brake the program (a slow phone would stall the
      // desktop), and the phone app's own PTY runtime has no worker to brake. The host also ignores the
      // message, so this sends nothing at all.
      ackOutput: (_sessionId: string, _chars: number) => {},
      // Same reason: only the desktop's own window may nudge the PTY size (a phone must not resize the desktop's terminal).
      requestRepaint: (_sessionId: string) => {},
      // Tracked while in flight so the host's resolution of THIS answer is not shown as
      // "answered elsewhere" (see the hook:event case). Cleared when the reply settles.
      respondToPermission: (requestId: string, decision: object) => {
        answersInFlight.add(requestId);
        return invoke('permission:respond', { requestId, decision }).finally(() => { answersInFlight.delete(requestId); });
      },
    },
    // Tag registry CRUD (custom user-defined tags shared across sessions).
    // Args wrapped as objects to match this transport's handler read-shape
    // (preload passes them positionally — intentional, mirrors setFlag).
    tags: {
      list: () => invoke('tags:list'),
      create: (label: string, color: string) => invoke('tags:create', { label, color }),
      update: (id: string, patch: object) => invoke('tags:update', { id, patch }),
      delete: (id: string) => invoke('tags:delete', { id }),
    },
    on: {
      sessionCreated: (cb: Callback) => addListener('session:created', cb),
      sessionDestroyed: (cb: Callback) => addListener('session:destroyed', cb),
      ptyOutput: (cb: Callback) => addListener('pty:output', cb),
      ptyOutputForSession: (sessionId: string, cb: (data: string) => void) => {
        const channel = `pty:output:${sessionId}`;
        const handler = addListener(channel, cb);
        return () => removeListener(channel, handler);
      },
      ptyRawBytesForSession: (sessionId: string, cb: (data: string) => void) => {
        const channel = `pty:raw-bytes:${sessionId}`;
        const handler = addListener(channel, cb);
        return () => removeListener(channel, handler);
      },
      // Batch 2 (§7): "clear the terminal, a full redraw follows". Register it BEFORE
      // ptyOutputForSession — the backlog drains on the output listener.
      ptyResetForSession: (sessionId: string, cb: () => void) => {
        const channel = `pty:reset:${sessionId}`;
        const handler = addListener(channel, cb);
        return () => removeListener(channel, handler);
      },
      // Batch 2 (§6): where this page's copy stands. A late subscriber (App mounts after
      // auth:ok) is told the current phase at once — it missed the push.
      remoteConversationStatus: (cb: Callback) => {
        const handler = addListener('remote:conversation-status', cb);
        if (conversationPhase) cb({ phase: conversationPhase });
        return () => removeListener('remote:conversation-status', handler);
      },
      // Batch 2 (§7): the asks still open after a reconnect's hook replay.
      hookReplayComplete: (cb: Callback) => {
        const handler = addListener('hook:replay-complete', cb);
        return () => removeListener('hook:replay-complete', handler);
      },
      hookEvent: (cb: Callback) => addListener('hook:event', cb),
      statusData: (cb: Callback) => addListener('status:data', cb),
      // Per-session summaries (one-core R5-3): a phone draws its dots and attention sound from these, because it no longer receives the
      // events of conversations it is not watching. A late subscriber is told the latest at once (it missed the push).
      attentionChime: (cb: Callback) => {
        const handler = addListener('attention:chime', cb);
        return () => removeListener('attention:chime', handler);
      },
      sessionSummary: (cb: Callback) => {
        const handler = addListener('session:summary', cb);
        if (lastSessionSummaries) cb(lastSessionSummaries);
        return () => removeListener('session:summary', handler);
      },
      sessionRenamed: (cb: Callback) => addListener('session:renamed', cb),
      // Plan 2b Task 10 — "this conversation moved to <device>" push (parity
      // with preload's sessionMoved). Returns the cb so off() can remove it.
      sessionMoved: (cb: Callback) => addListener('session:moved', cb),
      // Return UNSUBSCRIBE fns (not the raw cb) so the tag hooks' off() cleanup
      // actually removes the listener — parity with preload, prevents leaks.
      sessionMetaChanged: (cb: Callback) => { addListener('session:meta-changed', cb); return () => removeListener('session:meta-changed', cb); },
      // Pushed when the tag registry changes (create/update/delete).
      tagsChanged: (cb: Callback) => { addListener('tags:changed', cb); return () => removeListener('tags:changed', cb); },
      // Specialists 1c (Task 8) — one hire's ledger record changed. Unsubscribe
      // fn, matching preload's specialistEvent (both keep window.claude.on's
      // shape consistent for the specialists card's cleanup effects).
      specialistEvent: (cb: Callback) => { addListener('specialists:event', cb); return () => removeListener('specialists:event', cb); },
      // G-1: background command run records — mirrors preload's on.shellEvent.
      shellEvent: (cb: Callback) => { addListener('native:shell-event', cb); return () => removeListener('native:shell-event', cb); },
      agySideUpdate: (cb: Callback) => { addListener('agy:side-update', cb); return () => removeListener('agy:side-update', cb); },
      // See remote-shim handleMessage above: the Android app's own runtime and the computer's host both push it.
      sessionPermissionMode: (cb: Callback) => addListener('session:permission-mode', cb),
      // The shared lines and live facts the host's record publishes (one-core R5-4a).
      sessionLive: (cb: Callback) => { addListener('session:live', cb); return () => removeListener('session:live', cb); },
      uiAction: (cb: Callback) => addListener('ui:action:received', cb),
      transcriptEvent: (cb: (event: import('../shared/types').TranscriptEvent) => void) => addListener('transcript:event', cb),
      transcriptShrink: (cb: Callback) => addListener('transcript:shrink', cb),
      promptShow: (cb: Callback) => addListener('prompt:show', cb),
      promptDismiss: (cb: Callback) => addListener('prompt:dismiss', cb),
      promptComplete: (cb: Callback) => addListener('prompt:complete', cb),
      // Full chat state snapshot received from host on connect (remote browsers only).
    },
    skills: {
      list: () => invoke('skills:list'),
      listMarketplace: (filters?: any) => invoke('skills:list-marketplace', filters),
      getDetail: (id: string) => invoke('skills:get-detail', { id }),
      search: (query: string) => invoke('skills:search', { query }),
      install: (id: string) => invoke('skills:install', { id }, INSTALL),
      uninstall: (id: string) => invoke('skills:uninstall', { id }),
      getFavorites: () => invoke('skills:get-favorites'),
      setFavorite: (id: string, favorited: boolean) => invoke('skills:set-favorite', { id, favorited }),
      getChips: () => invoke('skills:get-chips'),
      setChips: (chips: any[]) => invoke('skills:set-chips', { chips }),
      getOverride: (id: string) => invoke('skills:get-override', { id }),
      setOverride: (id: string, override: any) => invoke('skills:set-override', { id, override }),
      createPrompt: (skill: any) => invoke('skills:create-prompt', skill),
      deletePrompt: (id: string) => invoke('skills:delete-prompt', { id }),
      publish: (id: string) => invoke('skills:publish', { id }),
      getShareLink: (id: string) => invoke('skills:get-share-link', { id }),
      importFromLink: (encoded: string) => invoke('skills:import-from-link', { encoded }),
      getCuratedDefaults: () => invoke('skills:get-curated-defaults'),
      getFeatured: () => invoke('skills:get-featured'),
      // Decomposition v3 §9.9: shim parity for integration badges
      getIntegrationInfo: (id: string) => invoke('skills:get-integration-info', { id }),
      // Decomposition v3 §9.10: shim parity for onboarding helpers
      installMany: (ids: string[]) => invoke('skills:install-many', { ids }, INSTALL),
      // Phase 3b: update a plugin (re-installs at the same path)
      update: (id: string) => invoke('skills:update', { id }, INSTALL),
    },
    commands: {
      list: () => invoke('commands:list'),
    },
    // Marketplace redesign Phase 3 — integrations namespace.
    integrations: {
      list: () => invoke('integrations:list'),
      install: (slug: string) => invoke('integrations:install', { slug }),
      uninstall: (slug: string) => invoke('integrations:uninstall', { slug }),
      status: (slug: string) => invoke('integrations:status', { slug }),
      configure: (slug: string, settings: Record<string, any>) =>
        invoke('integrations:configure', { slug, settings }),
      connect: (slug: string) => invoke('integrations:connect', { slug }),
    },
    // Platform detection for renderer-level UI gating. Desktop returns the
    // raw string; Android wraps in {platform}. Normalize both here so callers
    // see a consistent union type.
    getPlatform: async (): Promise<'darwin' | 'win32' | 'linux' | 'android'> => {
      const result = await invoke('platform:get');
      if (typeof result === 'string') return result as any;
      if (result && typeof result === 'object' && 'platform' in result) {
        return (result as any).platform;
      }
      return 'linux'; // degenerate fallback; shouldn't hit in practice
    },
    // Phase 3: unified marketplace (packages map + per-entry config)
    marketplace: {
      getPackages: () => invoke('marketplace:get-packages'),
      invalidateCache: () => invoke('marketplace:invalidate-cache'),
      readComponent: (args: { pluginId: string; kind: 'skill' | 'command' | 'agent'; name: string }) =>
        invoke('marketplace:read-component', args),
    },
    // YouCoded account (device-code OAuth) — same shape as preload.ts. The
    // phone runs the same main-process handlers. The shim wraps args in objects; start/poll/updateProfile/setHandle/deleteAccount
    // return ApiResult. signedIn is a pure local read; user may lazily heal via
    // /auth/me; signOut best-effort revokes server-side. No ApiResult wrapper on those.
    account: {
      start: (): Promise<ApiResult<unknown>> => invoke('account:start'),
      poll: (deviceCode: string): Promise<ApiResult<unknown>> =>
        invoke('account:poll', { deviceCode }),
      signedIn: (): Promise<boolean> => invoke('account:signed-in'),
      user: (): Promise<MarketplaceUser | null> => invoke('account:user'),
      // Force a /auth/me round-trip; returns the fresh profile or null (401-cleared).
      refresh: (): Promise<MarketplaceUser | null> => invoke('account:refresh'),
      signOut: (): Promise<void> => invoke('account:sign-out'),
      signOutAll: (): Promise<ApiResult<unknown>> => invoke('account:sign-out-all'),
      updateProfile: (displayName: string): Promise<ApiResult<unknown>> =>
        invoke('account:update-profile', { displayName }),
      setHandle: (handle: string): Promise<ApiResult<unknown>> =>
        invoke('account:set-handle', { handle }),
      deleteAccount: (): Promise<ApiResult<unknown>> => invoke('account:delete'),
      // Export account data. On a remote browser the SAVE DIALOG opens on the
      // HOST desktop (the file is written host-side) — a browser can't drive a
      // native save dialog; acceptable pre-existing remote-host pattern. On
      // Android the SessionService handler writes to the public Downloads folder.
      exportData: (): Promise<unknown> => invoke('account:export'),
    },
    // Social graph (accounts Phase 2) — friends / requests / blocks. Same shape
    // as preload.ts; args are object-wrapped so the Android SessionService
    // handlers read them via optString. Every method returns ApiResult so the
    // renderer sees .status (404 unknown/blocked handle, 429 caps, 400 self-request).
    social: {
      lookupHandle: (handle: string): Promise<ApiResult<unknown>> => invoke('social:lookup-handle', { handle }),
      sendRequest: (handle: string): Promise<ApiResult<unknown>> => invoke('social:send-request', { handle }),
      listRequests: (): Promise<ApiResult<unknown>> => invoke('social:list-requests'),
      acceptRequest: (id: string): Promise<ApiResult<unknown>> => invoke('social:accept-request', { id }),
      declineRequest: (id: string): Promise<ApiResult<unknown>> => invoke('social:decline-request', { id }),
      cancelRequest: (id: string): Promise<ApiResult<unknown>> => invoke('social:cancel-request', { id }),
      listFriends: (): Promise<ApiResult<unknown>> => invoke('social:list-friends'),
      unfriend: (userId: string): Promise<ApiResult<unknown>> => invoke('social:unfriend', { userId }),
      block: (userId: string): Promise<ApiResult<unknown>> => invoke('social:block', { userId }),
      unblock: (userId: string): Promise<ApiResult<unknown>> => invoke('social:unblock', { userId }),
      listBlocks: (): Promise<ApiResult<unknown>> => invoke('social:list-blocks'),
      // Presence socket (Task 6). connect/disconnect/send resolve to { ok:true };
      // events flow back via the 'social:presence-event' push (handleMessage below).
      // message is object-wrapped as { message } so the Android SessionService
      // reads it via msg.payload.getJSONObject("message").
      presenceConnect: (opts?: { hidden?: boolean }): Promise<{ ok: true }> => invoke('social:presence-connect', opts ?? {}), // hidden: SessionService reads payload.hidden
      presenceDisconnect: (): Promise<{ ok: true }> => invoke('social:presence-disconnect'),
      // presenceSend returns an honest receipt: { ok:false, status:0, message }
      // when the platform socket isn't connected (frame would silently drop).
      presenceSend: (message: Record<string, unknown>): Promise<{ ok: true } | { ok: false; status: number; message: string }> =>
        invoke('social:presence-send', { message }),
      onPresenceEvent: (cb: (ev: Record<string, unknown>) => void) => {
        const handler = addListener('social:presence-event', cb as Callback);
        return () => removeListener('social:presence-event', handler);
      },
    },
    // Marketplace write endpoints — same shape as preload.ts.
    marketplaceApi: {
      install: (pluginId: string): Promise<ApiResult<unknown>> =>
        invoke('marketplace:install', { pluginId }, INSTALL),
      // WHY: pass input flat so Android handler reaches payload.plugin_id directly,
      // not payload.input.plugin_id — consistent with all other shim call sites.
      rate: (input: { plugin_id: string; stars: 1 | 2 | 3 | 4 | 5; review_text?: string }): Promise<ApiResult<unknown>> =>
        invoke('marketplace:rate', input),
      deleteRating: (pluginId: string): Promise<ApiResult<unknown>> =>
        invoke('marketplace:rate:delete', { pluginId }),
      likeTheme: (themeId: string): Promise<ApiResult<unknown>> =>
        invoke('marketplace:theme:like', { themeId }),
      // WHY: pass input flat — same rationale as rate above.
      thumb: (input: { plugin_id: string; value: 'up' | 'down' | null }): Promise<ApiResult<unknown>> =>
        invoke('marketplace:thumb', input),
      // WHY the object wrapper: every shim call sends an OBJECT payload, and the
      // Android arm reads `msg.payload.optString("plugin_id")`. A bare string
      // makes `payload` not a JSON object, so Android reads an empty id and the
      // thumb never lights up on a phone — silently, with no error either side.
      myThumb: (pluginId: string): Promise<ApiResult<unknown>> =>
        invoke('marketplace:thumb:get', { plugin_id: pluginId }),
      comment: (input: { plugin_id: string; text: string }): Promise<ApiResult<unknown>> =>
        invoke('marketplace:comment', input),
      // WHY: pass input flat — same rationale as rate above.
      report: (input: { rating_user_id: string; rating_plugin_id: string; reason?: string }): Promise<ApiResult<unknown>> =>
        invoke('marketplace:report', input),
      reportItem: (input: { item_kind: 'plugin' | 'theme'; item_id: string; reason?: string }): Promise<ApiResult<unknown>> =>
        invoke('marketplace:report-item', input),
    },
    // Phase 3: theme namespace (stub + marketplace endpoints) so the unified
    // Marketplace modal can reach theme install/uninstall/update on Android.
    // Only marketplace methods are exposed — native theme editor lives elsewhere.
    theme: {
      list: () => invoke('theme:list').catch(() => []),
      readFile: (slug: string) => invoke('theme:read-file', { slug }).catch(() => null),
      writeFile: (slug: string, content: string) => invoke('theme:write-file', { slug, content }).catch(() => {}),
      // Fix: previously a no-op stub, which silently dropped theme:reload
      // events from the Android file-watcher and post-install broadcasts.
      // theme-context calls this with (slug) => readFile(slug) to refresh the
      // appearance picker when a theme is installed/edited externally.
      onReload: (cb: Callback) => {
        const handler = addListener('theme:reload', cb);
        return () => removeListener('theme:reload', handler);
      },
      marketplace: {
        list: (filters?: any) => invoke('theme-marketplace:list', filters),
        detail: (slug: string) => invoke('theme-marketplace:detail', { slug }),
        install: (slug: string) => invoke('theme-marketplace:install', { slug }, INSTALL),
        uninstall: (slug: string) => invoke('theme-marketplace:uninstall', { slug }),
        update: (slug: string) => invoke('theme-marketplace:update', { slug }, INSTALL),
        publish: (slug: string) => invoke('theme-marketplace:publish', { slug }),
        generatePreview: (slug: string) => invoke('theme-marketplace:generate-preview', { slug }),
        // Publish-lifecycle: read-side APIs work on Android (registry fetch + gh PR lookup)
        // if gh is installed. If IPC itself fails, degrade to unknown so the UI shows the
        // same "couldn't verify" state as a gh auth failure rather than crashing.
        resolvePublishState: (slug: string) =>
          invoke('theme-marketplace:resolve-publish-state', { slug })
            .catch((err: any) => ({ kind: 'unknown', reason: err?.message ?? 'IPC failed' })),
        refreshRegistry: () =>
          invoke('theme-marketplace:refresh-registry').catch(() => null),
      },
    },
    dialog: {
      // WHY `|| !isAndroidAppPage()` (2026-12-22): a browser opened straight on the computer's address never has a targetUrl,
      // so Attach asked the COMPUTER to open its own picker, was refused, and the button did nothing.
      openFile: () => (targetUrl || !isAndroidAppPage())
        ? pickAndUploadFiles()                   // Remote — pick on device, upload to desktop
        // WHY: on the phone the backend has no screen, so its dialog always answers "cancelled"; the Android app
        // owns the system picker and hands back readable copies of the chosen files (HostJsBridge android:pick-files).
        : hasAndroidHost() ? invokeAndroidHost('android:pick-files').then((r: any) => r?.paths ?? []).catch(() => [] as string[])
        : invoke('dialog:open-file')             // Local Android — native file picker
            .then((r: any) => r?.paths ?? r ?? [])
            .catch(() => [] as string[]),
      openFolder: () => invoke('dialog:open-folder').catch(() => null),
      openSound: () => invoke('dialog:open-sound').catch(() => null),
      readTranscriptMeta: (p: string) => invoke('transcript:read-meta', { path: p }),
      // Card #134: over remote, upload the picture from the paste event (or the browser clipboard) to the desktop.
      // Local Android has no paste-upload route in its host, so it stays silent (undefined) as before.
      // WHY `|| !isAndroidAppPage()`: a phone browser opened straight on the computer's address has no saved target yet is still remote.
      saveClipboardImage: async (file?: File): Promise<string | null | undefined> => (targetUrl || !isAndroidAppPage()) ? uploadPastedImage(file) : undefined,
    },
    shell: {
      // Matches the URL hardcoded in desktop's ipc-handlers.ts OPEN_CHANGELOG
      // handler. On Android, WebViewHost.shouldOverrideUrlLoading intercepts
      // the non-file:// URL and launches an Intent.ACTION_VIEW — same net
      // effect as Electron's shell.openExternal.
      // WHY the bridge: window.open is dropped by the iPhone shell (only <a> links open there), so this was a dead button.
      openChangelog: async () => {
        await (window as any).claude.shell.openExternal('https://github.com/itsdestin/youcoded/blob/master/CHANGELOG.md');
      },
      // On the ANDROID host, go through the bridge: React runs under file://
      // there, and window.open from a promise callback is a no-op (a trap the
      // old restore wizard's browse-url handler hit first, 2026-05) — a
      // link tile in the Deliverables card would be a dead button. The bridge
      // fires Intent.ACTION_VIEW, which always works. Everywhere else (a visiting
      // browser, the Android app showing a computer) the page opens the tab itself.
      // WHY at once, with nothing asked first: a browser may block a tab that does
      // not open directly from the tap, and the computer refuses the request anyway.
      openExternal: async (url: string) => {
        if (isAndroidLocal()) {
          try {
            await invoke('shell:open-external', { url });
            return;
          } catch { /* fall through — an older host without the handler */ }
        }
        openTab(url);
      },
      // No-op on remote/Android — a browser can't reveal a file in the host's
      // file manager. The artifact panel hides the button on touch anyway.
      showItemInFolder: async () => {},
      // A phone's browser cannot read the computer's clipboard or pick a save place on it; the picture menu does its own copy there.
      pictureAction: async () => ({ ok: false, reason: 'not-on-this-device' }),
      // No-op on remote/Android — a browser can't launch the host's default app
      // for a local path. The "Open externally" button is desktop-gated, so this
      // only exists to keep the window.claude shape symmetric.
      openPath: async () => '',
    },
    update: {
      changelog: async (opts: { forceRefresh: boolean }) =>
        invoke('update:changelog', opts),
      // Mirrors main-side IPC channels for parity (see tests/update-install-ipc.test.ts):
      //   'update:download'           — stub below (throws remote-unsupported)
      //   'update:cancel'             — stub below (returns { success: false })
      //   'update:launch'             — stub below (returns remote-unsupported)
      //   'update:get-cached-download'— stub below (returns null)
      //   'update:progress'           — never fires on remote (no-op subscribe)
      download: async () => {
        throw new Error('remote-unsupported');
      },
      cancel: async (_jobId: string) => ({ success: false }),
      launch: async (_jobId: string, _filePath: string) => ({
        success: false as const,
        error: 'remote-unsupported' as const,
      }),
      getCachedDownload: async (_version: string) => null,
      // Unlike download/launch, the channel is a HOST setting, not a local
      // process — a paired desktop can answer both, so these go over the socket
      // instead of stubbing. Android has no in-app updater and no branch for
      // them, so it answers `{ok:false, unsupported:true}`; the About toggle is
      // desktop-gated and never calls them there.
      getBetaChannel: (): Promise<{ betaChannel: boolean | null; effective: boolean; unsupported?: true }> =>
        invoke('update:get-beta-channel'),
      setBetaChannel: (enabled: boolean): Promise<{ betaChannel: boolean | null; effective: boolean }> =>
        invoke('update:set-beta-channel', { enabled }),
      // Same reasoning as the beta channel: a HOST setting, so a paired phone reads and writes the
      // computer's. Android's own backend answers {supported:false} (no in-app updater).
      getAutoInstall: (): Promise<import('../shared/update-install-types').UpdateAutoInstallState> =>
        invoke('update:get-auto-install'),
      setAutoInstall: (enabled: boolean): Promise<import('../shared/update-install-types').UpdateAutoInstallState> =>
        invoke('update:set-auto-install', { enabled }),
      // 'update:restart-to-update' installs and reopens THIS computer: never from a phone or a browser
      // (desktopOnly in the channel table), so this is a stub like launch.
      restartToUpdate: async () => ({ restarting: false }),
      // WHY no socket listener: update:install-progress is desktop-only, just like launch.
      onInstallProgress: (_handler: (ev: import('../shared/update-install-types').UpdateInstallProgressEvent) => void) => () => {},
      onProgress: (_handler: (ev: any) => void) => {
        // No-op on remote browsers — they never emit progress.
        return () => {};
      },
    },
    remote: {
      getConfig: () => invoke('remote:get-config'),
      setPassword: (password: string) => invoke('remote:set-password', password),
      setConfig: (updates: { enabled?: boolean }) =>
        invoke('remote:set-config', updates),
      detectTailscale: () => invoke('remote:detect-tailscale'),
      getClientCount: () => invoke('remote:get-client-count'),
      getClientList: () => invoke('remote:get-client-list'),
      getStatus: () => invoke('remote:status'),
      // No push channel over the socket yet: a remote client reads the state when it opens
      // the panel. Returning a no-op unsubscribe keeps the caller's cleanup honest.
      onStatus: () => () => {},
      // Renaming and unpairing are refused over this socket by design; list is read-only.
      devices: {
        list: () => invoke('remote:devices:list').then((r: { devices?: unknown[] }) => r?.devices ?? []),
        rename: (deviceId: string, name: string) => invoke('remote:devices:rename', { deviceId, name }),
        unpair: (deviceId: string) => invoke('remote:devices:unpair', { deviceId }),
      },
      broadcastAction: (action: any) => fire('ui:action', action),
      // Batch 2 (§6): Refresh on the may-be-behind strip, and App's report of how a round of fills went (the shim
      // derives incomplete/complete from it; one-core R5-2).
      rehydrate: () => requestRehydrate(),
      focus: () => hostFocusSessionId,
      reportFill: (report: { round?: number; failed?: number }) => reportFill(report),
    },
    model: {
      getPreference: () => invoke('model:get-preference'),
      setPreference: (model: string) => invoke('model:set-preference', { model }),
      // Desktop's handler returns the last-used model name from a JSONL
      // transcript file. Android's SessionService mirrors the read; we wrap
      // the path in an object because the WebSocket protocol's payload
      // field is always parsed as a JSON object on the Kotlin side.
      readLastModel: (transcriptPath: string) => invoke('model:read-last', { transcriptPath }),
    },
    appearance: {
      get: () => invoke('appearance:get'),
      set: (prefs: Record<string, any>) => invoke('appearance:set', prefs),
      // Parity with preload.ts — theme favorites stored in appearance prefs.
      favoriteTheme: (slug: string, favorited: boolean) =>
        invoke('appearance:favorite-theme', { slug, favorited }),
      getFavoriteThemes: () => invoke('appearance:get-favorite-themes', {}),
      // WHY these are real now (Destin, 2026-09-11: the phone kept an old theme until it was
      // reloaded): a phone is one more window on the computer's appearance. A change here
      // goes to the computer to pass on; a change there arrives as appearance:sync.
      // tests/remote-shim.test.ts.
      broadcast: (prefs: Record<string, any>) => { fire('appearance:broadcast', prefs); },
      onSync: (cb: (prefs: Record<string, any>) => void) => {
        const handler = addListener('appearance:sync', cb);
        return () => removeListener('appearance:sync', handler);
      },
    },
    defaults: {
      get: () => invoke('defaults:get'),
      set: (updates: Record<string, any>) => invoke('defaults:set', updates),
    },
    // Anonymous analytics opt-out — mirror of preload.ts. Android handlers
    // land in Phase 7; until then the remote-shim path resolves via the
    // WebSocket once the Kotlin side dispatches these types.
    analytics: {
      getOptIn: (): Promise<boolean> => invoke('analytics:get-opt-in'),
      setOptIn: (enabled: boolean): Promise<void> =>
        invoke('analytics:set-opt-in', { enabled }),
    },
    // Parity with preload.ts — Preferences panel uses this over remote too
    settings: {
      get: (field: string) => invoke('settings:get', { field }),
      set: (field: string, value: unknown) => invoke('settings:set', { field, value }),
      takeRepairNotice: (): Promise<{ backupPath: string } | null> => invoke('settings:repair-notice').catch(() => null), // open to a phone since card #11 a (deck C-1); an older computer refuses it, which reads as no notice
    },
    modes: {
      get: () => invoke('modes:get'),
      set: (modes: Record<string, any>) => invoke('modes:set', modes),
    },
    sync: {
      getStatus: () => invoke('sync:get-status'),
      getConfig: () => invoke('sync:get-config'),
      setConfig: (updates: any) => invoke('sync:set-config', { updates }),
      // Full sync can transfer megabytes across slow cellular — 10 min ceiling.
      force: () => invoke('sync:force', undefined, { timeoutMs: 10 * 60_000 }),
      getLog: (lines?: number) => invoke('sync:get-log', { lines }),
      dismissWarning: (warning: string) => invoke('sync:dismiss-warning', { warning }),
      startFresh: () => invoke('sync:start-fresh'),
      // V2: Per-instance backend management
      addBackend: (instance: any) => invoke('sync:add-backend', instance),
      removeBackend: (id: string) => invoke('sync:remove-backend', { id }),
      updateBackend: (id: string, updates: any) => invoke('sync:update-backend', { id, updates }),
      pushBackend: (id: string) => invoke('sync:push-backend', { id }, { timeoutMs: 10 * 60_000 }), // WHY 10 min like force (backup fixes 2026-11-18): "Upload now" now copies conversations and project files too; the 30 s default reported a false failure mid-copy
      openFolder: (id: string) => invoke('sync:open-folder', { id }),
      // Guided setup wizard
      setup: {
        checkPrereqs: (backend: string) => invoke('sync:setup:check-prereqs', { backend }),
        installRclone: () => invoke('sync:setup:install-rclone'),
        checkGdrive: () => invoke('sync:setup:check-gdrive'),
        // OAuth waits on the user completing sign-in in a browser tab; Android
        // side has a 180s rclone wait, gh device flow can poll longer — give a
        // 4 min ceiling so the shim doesn't cut the kotlin timeout short.
        authGdrive: (existingRemote?: string) => invoke('sync:setup:auth-gdrive', existingRemote ? { existingRemote } : undefined, { timeoutMs: 4 * 60_000 }),
        authGithub: () => invoke('sync:setup:auth-github', undefined, { timeoutMs: 4 * 60_000 }),
        createRepo: (repoName: string) => invoke('sync:setup:create-repo', { repoName }),
      },
    },
    // Cross-device sync spaces (spec 2026-07-03). Same shared shape as
    // preload.ts syncSpaces so React components render identically on remote
    // browsers + Android (PITFALLS parity rule). onEvent returns an
    // unsubscribe function to match preload's shape.
    syncSpaces: {
      status: () => invoke('syncspaces:status'),
      enable: (enabled: boolean) => invoke('syncspaces:enable', { enabled }),
      // Optional spaceId narrows to one space (Project View "Sync now"); omit for all.
      // Resolves only when the sync has finished (it drives "Syncing…"), and a
      // big upload or a slow link can take many minutes — each git step alone
      // may run 5. The 30s default would report a working sync as failed.
      syncNow: (spaceId?: string) => invoke('syncspaces:sync-now', { spaceId }, { timeoutMs: 30 * 60_000 }),
      createProject: (name: string) => invoke('syncspaces:create-project', { name }),
      // Spec §3 import: move an existing folder into ~/YouCoded/Projects/<name>.
      // Shim wraps args in an object (the established convention).
      importProject: (sourcePath: string, name: string) =>
        invoke('syncspaces:import-project', { sourcePath, name }),
      // Cross-device rename (display-name only) + stop-syncing (2026-07-12).
      renameProject: (name: string, displayName: string) =>
        invoke('syncspaces:rename-project', { name, displayName }),
      stopProject: (name: string) => invoke('syncspaces:stop-project', { name }),
      removeProject: (name: string) => invoke('syncspaces:remove-project', { name }),
      // Synced project description (Task 3) — payload-object shape, matching
      // preload's renameProject/setProjectDescription convention.
      setProjectDescription: (name: string, description: string) =>
        invoke('syncspaces:set-project-description', { name, description }),
      // Conversation-lease takeover (Plan 2b Task 9). Same shape as preload for
      // parity (PITFALLS rule) so a remote browser doesn't crash when the resume
      // dialog calls leaseQuery. Remote-server routing lands in Task 11 — until
      // then these reject/time out and the renderer resume gate degrades (proceeds
      // with the resume, never hard-blocks — spec §3 never-block).
      leaseQuery: (claudeSessionId: string) => invoke('syncspaces:lease-query', { claudeSessionId }),
      leaseTakeover: (claudeSessionId: string) => invoke('syncspaces:lease-takeover', { claudeSessionId }),
      leaseForce: (claudeSessionId: string) => invoke('syncspaces:lease-force', { claudeSessionId }),
      // Device registry (Plan 2b spec §10a). Object-payload invoke over WS to
      // match the shim's convention; routed by remote-server (Task 11).
      listDevices: () => invoke('syncspaces:list-devices'),
      renameDevice: (id: string, name: string) => invoke('syncspaces:rename-device', { id, name }),
      removeDevice: (id: string) => invoke('syncspaces:remove-device', { id }),
      onEvent: (cb: (e: unknown) => void) => {
        const handler: Callback = (e: any) => cb(e);
        addListener('syncspaces:event', handler);
        return () => removeListener('syncspaces:event', handler);
      },
    },
    // Connect-GitHub modal (device-flow auth). Same shared shape as preload's
    // window.claude.github so the modal renders identically on remote browsers.
    // The whole flow is main-process; the shim just relays requests + the
    // connect-done push. Token never crosses the WS (only status/login/error do).
    github: {
      status: () => invoke('github:status'),
      connectStart: () => invoke('github:connect-start'),
      connectCancel: () => invoke('github:connect-cancel'),
      installGh: () => invoke('github:install-gh'),
      disconnect: () => invoke('github:disconnect'),
      onConnectDone: (cb: (payload: { ok: boolean; login?: string; error?: string }) => void) => {
        const handler: Callback = (p: any) => cb(p);
        addListener('github:connect-done', handler);
        return () => removeListener('github:connect-done', handler);
      },
    },
    folders: {
      list: () => invoke('folders:list'),
      add: (folderPath: string, nickname?: string) => invoke('folders:add', { folderPath, nickname }),
      remove: (folderPath: string) => invoke('folders:remove', { folderPath }),
      rename: (folderPath: string, nickname: string) => invoke('folders:rename', { folderPath, nickname }),
      setDescription: (folderPath: string, description: string) =>
        invoke('folders:set-description', { folderPath, description }),
    },
    artifacts: {
      listSession: (sessionId: string, projectRoot: string) =>
        invoke('artifacts:list-session', { sessionId, projectRoot }),
      listProject: (projectId: string, opts?: { withCount?: boolean }) =>
        invoke('artifacts:list-project', { projectId, opts }),
      listAllFiles: (projectId: string, opts?: { force?: boolean }) =>
        invoke('artifacts:list-all-files', { projectId, opts }),
      // One folder, a page at a time (folder-listing.ts on the host). Its
      // { ok:false, error } answers are DATA the Files tab words for the person
      // (permission-denied, not-found…), so it is not in REJECT_ON_NOT_OK.
      listFolder: (projectId: string, relDir: string, opts?: { sort?: 'name' | 'recent'; offset?: number; limit?: number; snapshot?: string; namesOnly?: boolean }) =>
        invoke('artifacts:list-folder', { projectId, relDir, opts }),
      // One tapped chat path, resolved on the host (remote-server.ts, same
      // root gate as the other reads). Its { ok:false, error } answers are DATA
      // the caller words for the person (not-found, not-allowed…), so this
      // channel is deliberately NOT in REJECT_ON_NOT_OK. On the Android app the
      // bridge answers not-implemented-on-mobile and the caller falls back. The host drops `sessionId` for this door (card #40).
      resolvePath: (projectRoot: string, filePath: string, sessionId?: string) =>
        invoke('artifacts:resolve-path', { projectRoot, path: filePath, sessionId }),
      listProjectsIndex: (opts?: { withCounts?: boolean }) =>
        invoke('artifacts:list-projects-index', opts ?? {}),
      // This transport sends an OBJECT payload, not positional args — `full`
      // has to be spread in by name or it is dropped silently.
      get: (projectRoot: string, artifactId: string, opts?: { full?: boolean }) =>
        invoke('artifacts:get', { projectRoot, artifactId, full: opts?.full }),
      // Bridged by remote-server.ts since batch 3 (with the phone's smaller
      // preview ceiling — over it the host answers too-large with the size).
      // `opts.raw` (2026-12-21): when the host said at sign-in it can send a binary frame (`binaryFrames`), the bytes come back as a
      // Uint8Array — {ok, bytes, mtimeMs, size}, like the computer's own windows. A host that did not say so (an older computer)
      // is never asked and answers {ok, base64, …}, which every caller already accepts; the picture loader decodes it off-thread.
      readBinary: (absolutePath: string, opts?: { raw?: boolean }) =>
        invoke('artifacts:read-binary', opts?.raw === true && hostBinaryFrames ? { absolutePath, raw: true } : { absolutePath }),
      // Save a copy to this device (batch 3, §10). The host mints a short-lived
      // link bound to this socket; the link is opened through an <a download>
      // so the browser's own download UI shows progress and the finished file,
      // and the file is saved, never displayed (R20). A refusal is data — the
      // card shows it — so this channel is not in REJECT_ON_NOT_OK.
      download: async (absolutePath: string, opts?: { projectRoot?: string; artifactId?: string }) => {
        const res = await invoke('artifacts:download', { absolutePath, ...opts });
        if (!res || res.ok !== true || typeof res.url !== 'string') return res;
        const url = absoluteHostUrl(res.url);
        openAsDownload(url, typeof res.name === 'string' ? res.name : '');
        return { ...res, url };
      },
      save: (projectRoot: string, projectId: string, projectName: string,
             artifactId: string, content: string, sessionId: string,
             opts?: { baseMtimeMs?: number; confirmed?: boolean }) =>
        invoke('artifacts:save', { projectRoot, projectId, projectName, artifactId, content, sessionId, ...opts }),
      // Fix: data-flow gap — renderer Tracker calls this on Write/Edit/MultiEdit
      // transcript events so the central index is populated automatically on Android.
      appendVersion: (projectRoot: string, sessionId: string, args: any) =>
        invoke('artifacts:append-version', { projectRoot, sessionId, args }),
      // Copy or move a picked file INTO the project folder — see
      // artifacts/import-file.ts for the traversal/collision/protected-path policy.
      importFile: (projectRoot: string, sourcePath: string, destDir: string,
                   opts: {
                     mode: 'move' | 'copy';
                     onCollision: 'replace' | 'keep-both' | 'skip';
                     // The colliding basenames the dialog NAMED to the user —
                     // 'replace' is limited to these, so an undisclosed
                     // collision can never be overwritten.
                     disclosedCollisions?: string[];
                   }) =>
        invoke('artifacts:import-file', { projectRoot, sourcePath, destDir, opts }),
      includeExternal: (projectRoot: string, absolutePath: string) =>
        invoke('artifacts:include-external', { projectRoot, absolutePath }),
      exclude: (projectRoot: string, canonicalPath: string) =>
        invoke('artifacts:exclude', { projectRoot, canonicalPath }),
      // Task 7.3: remove a project from the central index (files untouched)
      deleteProject: (projectId: string, deleteSidecar: boolean) =>
        invoke('artifacts:delete-project', { projectId, deleteSidecar }),
      // Returns the subset of artifactIds whose underlying file is missing from
      // disk. Android stub returns empty missingIds (existence check is desktop-only
      // until Project View ships on mobile).
      checkExistence: (projectRoot: string, artifactIds: string[]) =>
        invoke('artifacts:check-existence', { projectRoot, artifactIds }),
      rename: (projectRoot: string, artifactId: string, newName: string) =>
        invoke('artifacts:rename', { projectRoot, artifactId, newName }),
      // Remove a tracking RECORD from the sidecar (never the file on disk).
      removeRecord: (projectRoot: string, artifactId: string) =>
        invoke('artifacts:remove-record', { projectRoot, artifactId }),
      watchProject: (projectRoot: string) =>
        invoke('artifacts:watch-project', { projectRoot }),
      unwatchProject: (projectRoot: string) =>
        invoke('artifacts:unwatch-project', { projectRoot }),
      searchContent: (projectRoot: string, query: string) =>
        invoke('artifacts:search-content', { projectRoot, query }),
      onChanged: (cb: (event: any) => void) => {
        const handler: Callback = (evt: any) => cb(evt);
        addListener('artifacts:changed', handler);
        return () => removeListener('artifacts:changed', handler);
      },
    },
    pages: remotePages.bridge,
    // Document comments (T3, design docs/active/specs/2026-09-26-doc-comments-
    // build-design.md §1.6) — mirrors preload.ts's docComments namespace
    // exactly (core parity invariant: SAME shared window.claude shape).
    docComments: {
      list: (filePath: string, projectRoot?: string) => invoke('docComments:list', { path: filePath, projectRoot }),
      // `id` (F4, T5 review): mirrors preload.ts — the renderer mints the
      // comment id, main uses it instead of minting its own.
      add: (filePath: string, selector: unknown, text: string, author: string, projectRoot?: string, id?: string) =>
        invoke('docComments:add', { path: filePath, selector, text, author, projectRoot, id }),
      reply: (filePath: string, id: string, text: string, author: string, projectRoot?: string) =>
        invoke('docComments:reply', { path: filePath, id, text, author, projectRoot }),
      resolve: (filePath: string, id: string, by: string, projectRoot?: string) =>
        invoke('docComments:resolve', { path: filePath, id, by, projectRoot }),
      reopen: (filePath: string, id: string, by: string, projectRoot?: string) =>
        invoke('docComments:reopen', { path: filePath, id, by, projectRoot }),
      move: (filePath: string, id: string, newSelector: unknown, projectRoot?: string) =>
        invoke('docComments:move', { path: filePath, id, newSelector, projectRoot }),
      // Edit/delete build (2026-09-28, design doc §"Edit and delete") —
      // mirrors preload.ts exactly.
      edit: (filePath: string, id: string, text: string, projectRoot?: string) =>
        invoke('docComments:edit', { path: filePath, id, text, projectRoot }),
      editReply: (filePath: string, id: string, replyId: string, text: string, projectRoot?: string) =>
        invoke('docComments:edit-reply', { path: filePath, id, replyId, text, projectRoot }),
      delete: (filePath: string, id: string, projectRoot?: string) =>
        invoke('docComments:delete', { path: filePath, id, projectRoot }),
      deleteReply: (filePath: string, id: string, replyId: string, projectRoot?: string) =>
        invoke('docComments:delete-reply', { path: filePath, id, replyId, projectRoot }),
      // REJECT_ON_NOT_OK below (new channels, no existing caller tolerates
      // {ok:false} itself — review 1, F10): a failed watch must reach the
      // caller's catch, never resolve as a value a comments pane could
      // misread as "subscribed, no changes yet".
      watch: (filePath: string, projectRoot?: string) => invoke('docComments:watch', { path: filePath, projectRoot }),
      unwatch: (filePath: string, projectRoot?: string) => invoke('docComments:unwatch', { path: filePath, projectRoot }),
      // `projectRoot` (F3, T5 review): mirrors preload.ts's onChanged shape.
      onChanged: (cb: (evt: { path: string; projectRoot?: string }) => void) => {
        const handler: Callback = (evt: any) => cb(evt);
        addListener('docComments:changed', handler);
        return () => removeListener('docComments:changed', handler);
      },
    },
    git: {
      fileStatus: (projectRoot: string, relPath: string) =>
        invoke('git:file-status', { projectRoot, relPath }),
      fileReview: (projectRoot: string, relPath: string, opts?: { logSkip?: number }) =>
        invoke('git:file-review', { projectRoot, relPath, ...opts }),
      // prevPath (project-root-relative old name) is passed for the rename
      // commit itself so pairing with -M can happen, same as preload.ts.
      commitFileDiff: (projectRoot: string, sha: string, relPath: string, prevPath?: string) =>
        invoke('git:commit-file-diff', { projectRoot, sha, relPath, prevPath }),
      stage: (projectRoot: string, relPath: string) => invoke('git:stage', { projectRoot, relPath }),
      unstage: (projectRoot: string, relPath: string) => invoke('git:unstage', { projectRoot, relPath }),
      commit: (projectRoot: string, message: string, relPath?: string) => invoke('git:commit', { projectRoot, message, relPath }),
      discard: (projectRoot: string, relPath: string) => invoke('git:discard', { projectRoot, relPath }),
      watch: (projectRoot: string) => invoke('git:watch', { projectRoot }),
      unwatch: (projectRoot: string) => invoke('git:unwatch', { projectRoot }),
      onChanged: (cb: (event: any) => void) => {
        const handler: Callback = (evt: any) => cb(evt);
        addListener('git:changed', handler);
        return () => removeListener('git:changed', handler);
      },
    },
    // Office is desktop only (R28). WHY every member routes through invoke(): the host has no handler, so the
    // call is refused ("Office isn't available via remote access yet.") — not a "not a function" crash.
    // No onUnsavedPrompt: the quit gate is the desktop window's own (unsaved-quit.ts). onChanged never fires (restore is refused).
    office: {
      status: (projectRoot: string | null) => invoke('office:status', { projectRoot }),
      create: (kind: string, projectRoot: string | null) => invoke('office:create', { kind, projectRoot }),
      pick: () => invoke('office:pick'),
      open: (filePath: string) => invoke('office:open', { path: filePath }),
      invoke: (token: string, cmd: string, args: unknown) => invoke('office:invoke', { token, cmd, args }),
      close: (token: string) => invoke('office:close', { token }),
      versions: (filePath: string) => invoke('office:versions', { path: filePath }),
      restore: (filePath: string, versionId: string) => invoke('office:restore', { path: filePath, versionId }),
      onChanged: (cb: (p: { path: string; token: string }) => void) => { const h: Callback = (p: any) => cb(p); addListener('office:changed', h); return () => removeListener('office:changed', h); },
      saveCopy: (token: string, mode: string, data?: string | Uint8Array | ArrayBuffer) => invoke('office:save-copy', { token, mode, data }),
      // Office Home's row actions (card #143): refused like the rest.
      rename: (filePath: string, newName: string) => invoke('office:rename', { path: filePath, newName }),
      duplicate: (filePath: string) => invoke('office:duplicate', { path: filePath }),
      forgetRecent: (filePath: string) => invoke('office:forget-recent', { path: filePath }),
    },
    // Project View IPC — sibling to artifacts. Object-payload invoke style
    // mirrors the artifacts namespace above; the literal 'project:*' channel
    // strings are required by the IPC parity test.
    project: {
      listConversations: (projectPath: string) =>
        invoke('project:list-conversations', { projectPath }),
      repoInfo: (projectPath: string) =>
        invoke('project:repo-info', { projectPath }),
      listContext: (projectPath: string) =>
        invoke('project:list-context', { projectPath }),
      readContextFile: (projectPath: string, absolutePath: string) =>
        invoke('project:read-context-file', { projectPath, absolutePath }),
      writeContextFile: (projectPath: string, absolutePath: string, content: string) =>
        invoke('project:write-context-file', { projectPath, absolutePath, content }),
    },
    // Session references. Object payloads, like project.* above — the remote
    // server reads named fields off `payload`, never positional arguments.
    chatsearch: {
      resolve: (shortIds: string[]) => invoke('chatsearch:resolve', { shortIds }),
      read: (req: { provider: string; id: string; before?: number; projectSlug?: string }) =>
        invoke('chatsearch:read', req),
    },
    // Voice typing — the PHONE's half of window.claude.voice.
    //
    // Written as a plain, unconditional `voice: {` rather than a conditional
    // spread on purpose: the workbench's contract scan
    // (tests/mock-shim-window.test.ts, mock contract) finds a namespace by looking for
    // its name at exactly this indentation, and `...(androidLocal ? {voice} : {})`
    // would be invisible to it. The namespace is instead DELETED after this
    // object is built, whenever this client is not the Android app on its own
    // bridge — see the isAndroidLocal() check at the end of installShim().
    //
    // `sendAudio` and `micAccess` are deliberately missing, unlike preload's
    // copy: on a phone Android's own speech recognition owns the microphone, and
    // the app window's permission prompt owns the permission question, so no
    // audio and no permission query ever passes through here. Every caller tests
    // `typeof bridge.sendAudio === 'function'` instead of assuming. Both gaps are
    // written down in the workspace rule .claude/rules/ipc-bridge.md.
    // WHY: a phone's recognizer cannot consume this computer's Parakeet hints.
    voiceVocabulary: {
      get: (): Promise<string[]> => Promise.reject(new Error('Custom voice vocabulary is only available on the desktop.')),
      save: (_phrases: string[]): Promise<void> => Promise.reject(new Error('Custom voice vocabulary is only available on the desktop.')),
    },
    voice: {
      // Every method below refuses the moment this client is pointed at someone
      // else's desktop.
      //
      // WHY a test inside each method, when the namespace is already deleted for
      // anything but the Android app: pairing to a desktop mid-session only flips
      // the `targetUrl` variable — it does NOT rebuild window.claude, and the
      // composer captured this bridge once when it mounted. Without these tests a
      // phone that pairs to a desktop while the mic is open would keep a live
      // microphone running and send voice:* to a host that has no such handlers,
      // which is a hang, not an error. This is the same per-call shape the
      // `android` namespace below already uses.
      status: (): Promise<VoiceReadiness> =>
        targetUrl
          // Answer, don't reject: the composer shows this sentence on its card,
          // so the user reads why there is no microphone instead of watching a
          // button go quietly dead.
          ? Promise.resolve({ state: 'unavailable', reason: VOICE_REMOTE_REASON })
          : invokeAndroidHost('voice:status'),
      download: (): Promise<void> =>
        targetUrl ? Promise.reject(new Error(VOICE_REMOTE_REASON)) : invokeAndroidHost('voice:download'),
      start: (): Promise<void> =>
        targetUrl ? Promise.reject(new Error(VOICE_REMOTE_REASON)) : invokeAndroidHost('voice:start'),
      stop: (): Promise<void> =>
        targetUrl ? Promise.reject(new Error(VOICE_REMOTE_REASON)) : invokeAndroidHost('voice:stop'),
      cancel: (): Promise<void> =>
        targetUrl ? Promise.reject(new Error(VOICE_REMOTE_REASON)) : invokeAndroidHost('voice:cancel'),
      onEvent: (cb: (e: unknown) => void) => {
        // Refuses the same way: once we are talking to a desktop, no voice event
        // can ever arrive, so subscribe to nothing and hand back an unsubscribe
        // that callers can still call unconditionally.
        if (targetUrl) return () => {};
        const handler: Callback = (payload: any) => cb(payload);
        addListener('voice:event', handler);
        return () => removeListener('voice:event', handler);
      },
    },
    // System namespace — hardware back button bridge for Android.
    // notifyStackState: React tells Android whether the dismissal stack is
    //   non-empty. Android sets OnBackPressedCallback.isEnabled accordingly
    //   (true when at least one overlay/full-screen view is open, false to
    //   let Android default = background the app take over).
    // onBack: subscribe to "user pressed hardware back" push events from
    //   Android. Returns an unsubscribe function (same pattern as
    //   dev.onInstallProgress).
    system: {
      notifyStackState: (empty: boolean) => {
        // WHY to the app (2026-10-14, Android clean rebuild): the hardware back button is the Android app's, not the
        // backend's; the app answers 'system:back' pushes through its host object. A browser tab has no back to manage.
        if (hasAndroidHost()) void invokeAndroidHost('system:notify-stack-state', { empty }).catch(() => {});
      },
      onBack: (cb: () => void) => {
        const handler: Callback = () => cb();
        addListener('system:back', handler);
        return () => removeListener('system:back', handler);
      },
    },
    // Settings → Development feature — mirrors preload.ts dev namespace.
    // WHY: remote-browser users (and Android WebView) load remote-shim instead
    // of preload.ts. Without this, DevelopmentPopup crashes when it calls
    // window.claude.dev.logTail (parity invariant from PITFALLS.md).
    dev: {
      logTail: (maxLines: number) =>
        invoke('dev:log-tail', maxLines),
      diagnostics: (): Promise<string> =>
        invoke('dev:diagnostics') as Promise<string>,
      summarizeIssue: (args: { kind: 'bug' | 'feature'; description: string; log?: string }) =>
        invoke('dev:summarize-issue', args),
      submitIssue: (args: { kind: 'bug' | 'feature'; title: string; summary: string; description: string; log?: string; label: 'bug' | 'enhancement' }) =>
        invoke('dev:submit-issue', args),
      installWorkspace: () =>
        invoke('dev:install-workspace'),
      onInstallProgress: (cb: (line: string) => void) => {
        // WHY: Server pushes 'dev:install-progress' events via the existing
        // WebSocket push dispatcher (handleMessage switch). Register a listener
        // using addListener/removeListener — same pattern as syncSpaces.onEvent.
        const handler: Callback = (payload: any) => cb(String(payload));
        addListener('dev:install-progress', handler);
        return () => removeListener('dev:install-progress', handler);
      },
      openSessionIn: (args: { cwd: string; initialInput?: string }) =>
        invoke('dev:open-session-in', args),
      // WHY these are here even though the server has no handler for them
      // (code review C6): this namespace is HAND-BUILT, so a member that is
      // merely absent is `undefined`, and calling it throws
      // "window.claude.dev.setupWorkspace is not a function" — a raw JavaScript
      // error shown to a phone user as the explanation for why setup failed.
      // Routing them through invoke() means the server answers `unsupported`,
      // the shim rejects with `remote-unsupported: dev:setup-workspace`, and
      // plainMessage turns that into "Developer tools isn't available via remote
      // access yet." Desktop-only has to be a REFUSAL, not an omission.
      setupWorkspace: () =>
        invoke('dev:setup-workspace'),
      setupStatus: () =>
        invoke('dev:setup-status'),
      clearSetupStatus: () =>
        invoke('dev:setup-clear'),
    },
    // First-run is the device's own setup. A browser reaching a computer never runs it: COMPLETE, so the renderer
    // never enters first-run mode. WHY the Android app's own page does (2026-10-14, Android clean rebuild): its
    // backend runs on the phone, so signing in to Claude there IS this device's setup — the same channels a window uses.
    firstRun: {
      getState: () => isAndroidLocal() ? invoke('first-run:state') : Promise.resolve({ currentStep: 'COMPLETE' }),
      retry: () => isAndroidLocal() ? invoke('first-run:retry') : Promise.resolve(),
      // Same widened type as preload's (FirstRunState['authMode']).
      startAuth: (mode: FirstRunState['authMode']) => isAndroidLocal() ? invoke('first-run:start-auth', { mode }) : Promise.resolve(),
      submitApiKey: (key: string, service?: string) => isAndroidLocal() ? invoke('first-run:submit-api-key', { key, service }) : Promise.resolve(),
      cancelAuth: () => isAndroidLocal() ? invoke('first-run:cancel-auth') : Promise.resolve(),
      skip: () => isAndroidLocal() ? invoke('first-run:skip') : Promise.resolve(),
      // First-run local models (2026-09-14): never shown here, and the band describes the HOST's
      // first download, which a phone cannot read — so every one answers "nothing".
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
    // Android-only bridge methods — when connected to a remote desktop, these
    // return immediate defaults since the remote server doesn't handle android:* messages
    // WHY the Android app answers these itself (2026-10-14, Android clean rebuild): they are the phone's own
    // business — its saved computers, its camera, its version — so they go to the app (invokeAndroidHost), never over
    // the socket, and they work the same whether the socket points at the phone's backend or a paired computer.
    // A plain browser tab has no app: it keeps the answers it always had.
    android: {
      getAbout: () => hasAndroidHost() ? invokeAndroidHost('android:get-about') : Promise.resolve({ version: '', build: '' }),
      getPairedDevices: () => hasAndroidHost() ? invokeAndroidHost('android:get-paired-devices') : Promise.resolve([]),
      savePairedDevice: (device: { name: string; host: string; port: number; password: string }) =>
        hasAndroidHost() ? invokeAndroidHost('android:save-paired-device', device) : Promise.resolve(),
      removePairedDevice: (host: string, port: number) =>
        hasAndroidHost() ? invokeAndroidHost('android:remove-paired-device', { host, port }) : Promise.resolve(),
      scanQr: () => hasAndroidHost() ? invokeAndroidHost('android:scan-qr') : Promise.resolve(null),
      // WHY the app is asked, not the backend (Destin, 2026-11-10): remote.detectTailscale looks for a computer's Tailscale
      // program, which the phone does not have, so the Connect to Desktop warning was always on. `on: null` = unknown.
      tailscaleStatus: (): Promise<{ on: boolean | null }> => hasAndroidHost() ? invokeAndroidHost('android:tailscale-status') : Promise.resolve({ on: null }),
      openTailscale: (): Promise<{ opened: boolean }> => hasAndroidHost() ? invokeAndroidHost('android:open-tailscale') : Promise.resolve({ opened: false }),
    },
    off: (channel: string, handler: Callback) => removeListener(channel, handler),
    removeAllListeners: (channel: string) => removeAllListeners(channel),
    getHomePath: () => invoke('get-home-path'),
    getFavorites: () => invoke('favorites:get'),
    setFavorites: (favorites: string[]) => invoke('favorites:set', favorites),
    getIncognito: () => invoke('game:getIncognito'),
    setIncognito: (incognito: boolean) => invoke('game:setIncognito', incognito),
    // Zoom — when connected to a remote desktop, delegate to the desktop's
    // Electron zoom. On local Android/browser, use CSS transform as fallback.
    zoom: (() => {
      let cssZoomLevel = 0; // Matches Electron's logarithmic scale
      const STEP = 0.5;
      const MIN = -3;
      const MAX = 5;
      const toPercent = (level: number) => Math.round(Math.pow(1.2, level) * 100);
      const applyCSS = (level: number) => {
        const scale = Math.pow(1.2, level);
        document.documentElement.style.transform = level === 0 ? '' : `scale(${scale})`;
        document.documentElement.style.transformOrigin = 'top left';
        // Adjust width so content doesn't overflow when zoomed in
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
    // Multi-window detach is desktop-Electron only. Browser/Android renderers
    // get no-op stubs so SessionStrip's drag handlers, App.tsx's ownership
    // effect, and the 'Launch in new window' toggle all degrade cleanly
    // without runtime errors. dropResolve resolves to null (no hit) so the
    // source's pointerUp falls through to the local reorder path.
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
      // Claiming a dropped session is desktop-Electron only (main moves
      // ownership between windows). A browser tab or the phone has one window.
      dragAdopt: (_p: any) => {},
      focusAndSwitch: (_p: any) => {},
      openDetached: (_p: any) => {},
      // Stub: multi-window ownership is desktop-only. There is no second window on the phone or in a remote browser, so nothing is
      // ever queued — a conversation's content is `session.open`'s job. It must EXIST though: App.tsx calls it unconditionally on
      // mount, and a missing key is a TypeError, not a no-op.
      claimPending: () => Promise.resolve([] as any[]),
      // A REAL call, not a stub, when a desktop is on the other end: paging is the only way back through a long
      // conversation, so it must reach the desktop. (A conversation's NEWEST page arrives with its fill, `session.open`.)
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
    // Buddy floater is desktop-Electron only (MVP). Browser/Android get
    // error-throwing stubs except onAttentionSummary which returns a no-op unsubscribe.
    //
    // Current callers are gated upstream by a `?mode=buddy-*` URL param that only
    // Electron's BuddyWindowManager sets, so these throws never fire in practice.
    // If you add a NEW buddy call site in chrome shared with remote browsers (e.g.
    // a mounted control in the main chat view), guard it with optional chaining
    // or a `window.claude?.window` presence check — throwing here keeps stray
    // remote-code paths loud rather than silently succeeding.
    buddy: {
      show: () => { throw new Error('Buddy is desktop-only in this version'); },
      hide: () => { throw new Error('Buddy is desktop-only in this version'); },
      toggleChat: () => { throw new Error('Buddy is desktop-only in this version'); },
      setSession: () => { throw new Error('Buddy is desktop-only in this version'); },
      toggleChatSize: () => { throw new Error('Buddy is desktop-only in this version'); },
      getViewedSession: () => { throw new Error('Buddy is desktop-only in this version'); },
      // No-op (not throw): drag handlers fire constantly while the user moves
      // the pointer; throwing would spam the console on any platform where
      // the buddy mascot window somehow loaded remote-shim (shouldn't happen,
      // but the cost of being defensive is one line).
      moveMascot: (_t: { localDx: number; localDy: number }) => { /* desktop-only */ },
      onAttentionSummary: () => () => { /* no-op unsubscribe */ },
      // ── Buddy upgrades — same desktop-only contract as the methods above.
      // dragEnded is a no-op (not a throw): it fires from a pointer handler and
      // throwing would spam the console if a buddy surface ever loaded
      // remote-shim. The on* listeners return no-op unsubscribers.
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
      // ── The Linux/KDE buddy helper (design §4) ──
      // Answered locally, not thrown and not sent over the wire. Two reasons.
      // First, the honest answer really is this one: a phone or a remote browser
      // has no buddy window at all, so nothing here needs a helper and the whole
      // helper UI stays hidden — which is exactly what needed:false renders.
      // Second, asking the DESKTOP would be wrong even though it can answer:
      // the reply would describe the desktop's screen, not this browser's, and
      // an "Add helper" button on a phone would change a machine the user is not
      // looking at.
      //
      // The two actions still throw, matching openMain/dismiss/getStatus above:
      // they are user-driven writes that genuinely cannot happen from here, and
      // the file's contract is that a stray remote call is loud rather than
      // silently successful.
      helperStatus: async () => ({ needed: false, supported: false, installed: false }),
      installHelper: () => { throw new Error('Buddy is desktop-only in this version'); },
      removeHelper: () => { throw new Error('Buddy is desktop-only in this version'); },
    },
    // Remote clients do not participate in buddy attention aggregation —
    // main-process aggregation is desktop-Electron only.
    attention: {
      report: () => { /* no-op: buddy attention summary is desktop-only */ },
      // Resolves empty rather than throwing: App's mount effect calls this
      // unconditionally, and remote clients get their dot colours from
      // status:data's attentionMap instead (see useAttentionSummary).
      presence: (payload: unknown) => { fire('attention:presence', payload); },
      getSummary: () => Promise.resolve({ anyNeedsAttention: false, perSession: {} }),
    },
    // WHY: useAttentionClassifier calls window.claude.terminal.getScreenText
    // every 1s on Electron to read the xterm PTY buffer for attention state
    // classification. A remote or phone page has no xterm of its own, so we route
    // through the WebSocket invoke helper to the host's terminal:get-screen-text
    // handler. Response shape is {text: string}; normalize to Promise<string>
    // with a '' fallback for safety.
    terminal: {
      // tailRows rides along for parity with preload (audit W24); whether the host
      // honours it is the host handler's business.
      getScreenText: async (sessionId: string, tailRows?: number): Promise<string> => {
        const response = await invoke('terminal:get-screen-text', { sessionId, tailRows });
        return response?.text ?? '';
      },
    },
    // The Browser — mirrors preload.ts. Every channel but `answer` is desktopOnly on the host, which answers { unsupported:true },
    // so a call from here rejects (screens gate on capabilities.assistantBrowser, false here). `answer` works: a phone answers the
    // Browser's card the computer publishes (PhoneBrowserAskCard, card #205).
    // No pushes reach a phone, so the listeners never fire.
    browser: {
      state: (sessionId: string) => invoke('browser:state', { sessionId }),
      info: () => invoke('browser:info'),
      watch: (sessionId: string) => invoke('browser:watch', { sessionId }),
      unwatch: (sessionId: string) => invoke('browser:unwatch', { sessionId }),
      ackFrame: (_sessionId: string) => { /* no pictures reach a phone */ },
      answer: (sessionId: string, promptId: string, answer: string) => invoke('browser:answer', { sessionId, promptId, answer }),
      openWindowForHandoff: (sessionId: string) => invoke('browser:open-window-for-handoff', { sessionId }),
      setShowWindow: (show: boolean) => invoke('browser:set-show-window', { show }),
      updateSettings: (patch: Record<string, unknown>) => invoke('browser:update-settings', patch),
      removeSite: (host: string, form?: boolean) => invoke('browser:remove-site', { host, form }),
      clearSignins: () => invoke('browser:clear-signins'),
      stop: () => invoke('browser:stop'),
      closeSession: (sessionId: string) => invoke('browser:close-session', { sessionId }),
      download: () => invoke('browser:download'),
      cancelDownload: () => invoke('browser:cancel-download'),
      checkMyChrome: () => invoke('browser:check-my-chrome'),
      open: (req: Record<string, unknown>) => invoke('browser:open', req),
      input: (_sessionId: string, _event: unknown) => { /* no browser page reaches a phone */ },
      viewSize: (_sessionId: string, _width: number, _height: number) => { /* no browser page reaches a phone */ },
      selection: (sessionId: string) => invoke('browser:selection', { sessionId }),
      onState: (_cb: (state: any) => void) => () => {},
      onFrame: (_cb: (frame: any) => void) => () => {},
      onInfoChanged: (_cb: () => void) => () => {},
    },
    // Media making (card 267) — mirrors preload.ts. All three are desktopOnly on the host for now (the paired-phone question is open), so from a
    // visiting phone they reject; the Android app (the door's owner) and the computer's own window get real answers.
    media: {
      answer: (req: Record<string, unknown>) => invoke('media:answer', req),
      info: (sessionId: string, mediaId: string) => invoke('media:info', { sessionId, mediaId }),
      read: (sessionId: string, mediaId: string) => invoke('media:read', { sessionId, mediaId }),
      openFile: (sessionId: string, mediaId: string) => invoke('media:open-file', { sessionId, mediaId }),
      revealFile: (sessionId: string, mediaId: string) => invoke('media:reveal-file', { sessionId, mediaId }),
      saveAs: (sessionId: string, mediaId: string) => invoke('media:save-as', { sessionId, mediaId }),
      clearUnconfirmed: (sessionId: string, chargeId: string) => invoke('media:clear-unconfirmed', { sessionId, chargeId }),
      stopVideo: (sessionId: string, mediaId: string) => invoke('media:stop-video', { sessionId, mediaId }),
      // Recordings (task 10): only the Android app's OWN backend takes them; a paired phone or a browser is refused by the host and never shows the menu item.
      saveRecording: (sessionId: string, bytes: Uint8Array) => wavToText(bytes).then((wav) => invoke('recording:save', { sessionId, wav })),
      deleteRecording: (sessionId: string, path: string) => invoke('recording:delete', { sessionId, path }),
      get recordingAvailable() { return hasAndroidHost() && targetUrl === null; },
      prefsGet: () => invoke('media:prefs-get'),
      prefsSet: (patch: Record<string, unknown>) => invoke('media:prefs-set', { readAloud: patch }),
    },
    // Read aloud (card 267 task 9): remote-tts-bridge.ts — the phone's own voice in the Android app, a cloud voice everywhere else.
    tts: createRemoteTtsBridge({ invoke, addListener, removeListener }),
    // GPU / performance preference — mirrors preload.ts performance namespace.
    // multiGpuDetected: false in the response means the UI section stays hidden.
    performance: {
      get: () => invoke('performance:get-config'),
      set: (preferPowerSaving: boolean) =>
        invoke('performance:set-config', { preferPowerSaving }),
      // WHY a fixed answer, not invoke: a phone or remote browser draws with its own graphics chip, and the host's
      // answer is about the host's screen. The Reduce visual effects offer never shows here (deck D-4).
      drawing: async (_opts?: { claim?: boolean }) => ({ withoutGpu: false, claimed: false }),
      onDrawingChanged: (_cb: (state: { withoutGpu: boolean }) => void) => () => {},
    },
    // WHY: named 'app:restart' (not 'performance:restart') so any future
    // restart-required setting can reuse this single generic channel.
    app: {
      restart: () => invoke('app:restart'),
    },
    // Native capability comes from the host handshake, including Android's own backend.
    native: {
      get supported(): boolean { return (window as any).claude?.capabilities?.nativeSessions === true; }, // WHY a getter (R6-1): the host's handshake says whether a phone may drive a native session; it arrives after this object is built
      // Object payloads match how remote-server.ts's WS cases read them
      // (payload.sessionId / payload.text / payload.binding).
      startupAction: (sessionId: string, attemptId: string, action: 'retry' | 'continue') => invoke('native:startup-action', { sessionId, attemptId, action }),
      // M1: invoke — returns {status,reason} so remote UI matches desktop
      send: (sessionId: string, text: string, attachments?: string[], sendId?: string) => (noteSendEpoch(sessionId, sendId), invoke('native:send', { sessionId, text, attachments, sendId })),
      // Task 11: cancel/edit a queued message — request/response (mirrors preload.ts).
      queueRemove: (sessionId: string, queueId: string) => invoke('native:queue-remove', { sessionId, queueId }),
      queueSendNow: (sessionId: string, queueId: string) => invoke('native:queue-send-now', { sessionId, queueId }),
      // Fire-and-forget: no response expected
      interrupt: (sessionId: string) => fire('native:interrupt', { sessionId }),
      // Fire-and-forget like interrupt above — the stalled card needs no answer.
      retry: (sessionId: string) => fire('native:retry', { sessionId }),
      continueTurn: (sessionId: string) => fire('native:continue-turn', { sessionId }),
      // Request/response (mirrors preload.ts) — the remote UI needs the same
      // {ok, reason} so a refused compaction explains itself over remote too.
      // WHY the long wait, like Claude Code's own /compact: the answer comes when the compaction is DONE, which can take minutes (Antigravity:
      // up to ten); at the usual 30 s a phone called a working one failed.
      compact: (sessionId: string, focus?: string) => invoke('native:compact', { sessionId, focus }, { timeoutMs: COMPACT_CONTROL_TIMEOUT_MS }),
      clear: (sessionId: string) => invoke('native:clear', { sessionId }),
      invokeSkill: (sessionId: string, skill: string, args?: string) => invoke('native:invoke-skill', { sessionId, skill, args }),
      setBinding: (sessionId: string, binding: unknown) => invoke('native:set-binding', { sessionId, binding }),
      switchModel: (sessionId: string, binding: unknown, summarize?: boolean) => invoke('native:switch-model', { sessionId, binding, summarize }),
      setContextSize: (sessionId: string, mode: unknown, summarize?: boolean) => invoke('native:set-context-size', { sessionId, mode, summarize }),
      setEffort: (sessionId: string, effort: unknown) => invoke('native:set-effort', { sessionId, effort }),
      setPermissionMode: (sessionId: string, mode: string) => invoke('native:set-permission-mode', { sessionId, mode }),
      getPermissionMode: (sessionId: string) => invoke('native:get-permission-mode', { sessionId }),
      getContextPreferences: () => invoke('native:get-context-preferences'),
      setContextPreferences: (patch: unknown) => invoke('native:set-context-preferences', { patch }),
      getStepGuard: () => invoke('native:get-step-guard'),
      setStepGuard: (value: number | null) => invoke('native:set-step-guard', { value }),
      sessionsList: () => invoke('native:sessions-list'),
      // G-1: NOT gated on `supported` — a phone must be able to Stop a command
      // running on the DESKTOP, whose runtime is the one that owns it.
      killShell: (sessionId: string, shellId: string) => invoke('native:kill-shell', { sessionId, shellId }),
      // admin-password design §2.5, contract R6: a paired phone or browser may
      // answer the password card too — NOT gated on `supported`, same as
      // killShell above. `password` is never logged or echoed on this hop
      // either; it rides straight inside the WS frame to remote-server.ts.
      submitAdminPassword: (requestId: string, password: string) =>
        invoke('native:submit-admin-password', { requestId, password }),
      // One file's text for the session-context panel. NOT gated on `supported`,
      // for the same reason killShell is not: the desktop owns the session and
      // its files, and a phone looking at that chat must be able to read them.
      sessionContextText: (sessionId: string, kind: 'project' | 'user' | 'skill', id?: string) =>
        invoke('native:session-context-text', { sessionId, kind, id }),
      onSessionContext: (cb: (e: unknown) => void) => {
        const handler: Callback = (payload: any) => cb(payload);
        addListener('native:session-context', handler);
        return () => removeListener('native:session-context', handler);
      },
      onModelState: (cb: (s: unknown) => void) => {
        const handler: Callback = (payload: any) => cb(payload);
        addListener('native:model-state', handler);
        return () => removeListener('native:model-state', handler);
      },
      onPermissionMode: (cb: (e: { sessionId: string; mode: string }) => void) => {
        const handler: Callback = (payload: any) => cb(payload);
        addListener('native:permission-mode', handler);
        return () => removeListener('native:permission-mode', handler);
      },
    },
    // Provider registry — WS transport. upsert sends the config as the whole
    // payload (remote-server reads `payload` directly); remove/test read
    // payload.id; set-key reads payload.id + payload.key.
    providers: {
      list: () => invoke('provider:list'),
      upsert: (config: unknown) => invoke('provider:upsert', config),
      remove: (id: string) => invoke('provider:remove', { id }),
      test: (id: string, key?: string) => invoke('provider:test', key === undefined ? { id } : { id, key }),
      setKey: (id: string, key: string) => invoke('provider:set-key', { id, key }),
      catalog: (opts?: { antigravity?: boolean }) => invoke('provider:catalog', opts),
      services: () => invoke('provider:services'),
      refreshCatalog: () => invoke('provider:refresh-catalog'),
      agySkillsStatus: () => invoke('provider:agy-skills-status'),
      refreshAgyUsage: () => invoke('provider:agy-refresh-usage', undefined, { timeoutMs: 2 * 60_000 }), // a phone is answered at once inside the minute (last numbers); otherwise a running or fresh read, up to 30 s
    },
    // WHY a host-derived getter: Android's own backend supports ChatGPT sign-in.
    // Visiting clients must still see the host account; openExternal separately
    // gates the sign-in button because its browser callback must stay on the host.
    chatgpt: {
      get supported(): boolean { return (window as any).claude?.capabilities?.chatgptAccount === true; },
      status: () => invoke('chatgpt:status'),
      signIn: () => invoke('chatgpt:sign-in'),
      cancelSignIn: () => invoke('chatgpt:cancel-sign-in'),
      signOut: () => invoke('chatgpt:sign-out'),
    },
    // Sign in with OpenRouter: the browser round-trip and its listener live on
    // the desktop, so a phone can't run it — supported:false hides the button
    // and the card keeps its paste-a-key route. The invokes exist for parity.
    openrouter: {
      supported: false,
      status: () => invoke('openrouter:sign-in-status'),
      signIn: () => invoke('openrouter:sign-in'),
      cancelSignIn: () => invoke('openrouter:cancel-sign-in'),
    },
    // Antigravity's own Google sign-in. A visiting phone may read the status (a fresh ask at most once a minute); the verbs answer false: the
    // page opens on the computer, so its cards say to sign in there. The invokes exist for parity.
    antigravity: {
      status: (opts?: { refresh?: boolean }) => invoke('antigravity:status', opts),
      signIn: () => invoke('antigravity:sign-in'),
      cancelSignIn: () => invoke('antigravity:cancel-sign-in'),
      signOut: () => invoke('antigravity:sign-out'),
      install: (opts?: { noticeAccepted?: boolean }) => invoke('antigravity:install', opts),
      pluginStatus: () => invoke('antigravity:plugin-status'),
      installPlugin: () => invoke('antigravity:plugin-install'),
      removePlugin: () => invoke('antigravity:plugin-remove'),
    },
    // Claude Code's live sign-in (2026-09-09). Real over the wire: remote-server
    // answers from the DESKTOP's probe, which is the machine the session
    // actually runs on. A browser has no `claude` binary of its own, so asking
    // locally would be meaningless.
    claudeCode: {
      status: (opts?: { refresh?: boolean }) => invoke('claude-code:status', opts),
      // Installs on the DESKTOP: the table entry (main/ipc/claude-code.ts) runs the installer
      // for a phone too. A failure or refusal answers {ok:false}, which REJECT_ON_NOT_OK turns
      // into an error the Settings card shows.
      install: () => invoke('claude-code:install'),
      // Card #236: refused over remote access (a visiting phone answers false; the card tells
      // people to sign in from the host computer). Invokes exist for parity.
      signIn: () => invoke('claude-code:sign-in'),
      cancelSignIn: () => invoke('claude-code:cancel-sign-in'),
    },
    // Card #236: the computer's own connection check. Refused to a visiting phone (main/ipc/network.ts
    // says why); the Android app's own screen, the backend's owner, gets the real answer.
    network: {
      check: () => invoke('network:check'),
    },
    // WebSearch providers (Phase 2 Plan B) — WS transport. Object payloads match
    // remote-server's WS case reads (payload.backend / payload.key).
    search: {
      list: () => invoke('search:list'),
      setKey: (backend: string, key: string) => invoke('search:set-key', { backend, key }),
      removeKey: (backend: string) => invoke('search:remove-key', { backend }),
      test: (backend: string, key: string) => invoke('search:test', { backend, key }),
    },
    // Remembered "Always allow" rules (Settings → Permissions, M5 2a) — WS
    // transport. Object payloads match remote-server's WS case reads
    // (payload.slug / payload.rule); the desktop preload passes the same values
    // positionally. The section is NOT gated on native.supported, so this route
    // is the one a phone over remote access actually uses.
    // Object payload (this transport's convention) — remote-server.ts reads
    // payload.filePath / payload.maxBytes. Same clamp + deny list as desktop.
    fs: {
      readHead: (filePath: string, maxBytes?: number) => invoke('fs:read-head', { filePath, maxBytes }),
    },
    // Games arcade scores (spec §6.1). Object payload (this transport's
    // convention) — remote-server.ts reads payload.game / payload.score.
    arcade: {
      status: () => invoke('arcade:status'),
      leaderboard: (game: string) => invoke('arcade:leaderboard', { game }),
      submitScore: (game: string, score: number) => invoke('arcade:submit-score', { game, score }),
      // Head-to-head records. `game` is optional; the far side reads
      // payload.game and treats an absent one as "every game".
      records: (game?: string) => invoke('arcade:records', { game }),
      // A one-time pass to join a two-player room (2026-11-09 final review F-3).
      roomTicket: (game: string, room: string) => invoke('arcade:room-ticket', { game, room }),
    },
    permissions: {
      list: () => invoke('permissions:list'),
      remove: (slug: string, rule: unknown) => invoke('permissions:remove', { slug, rule }),
      removeProject: (slug: string) => invoke('permissions:remove-project', { slug }),
    },
    // Specialists 1c (Task 8) — object payloads, matching every other remote-
    // shim namespace above (permissions, search) — preload takes positional
    // args instead, same split as those.
    specialists: {
      list: (opts?: { cwd?: string; ensurePersonalFolder?: boolean }) => invoke('specialists:list', opts ?? {}),
      getDelegatedModels: () => invoke('specialists:delegated-get'),
      setDelegatedModel: (tier: 'budget' | 'frontier', binding: { providerId: string; modelId: string } | null) =>
        invoke('specialists:delegated-set', { tier, binding }),
      steer: (sessionId: string, childId: string, text: string) => invoke('specialists:steer', { sessionId, childId, text }),
      interrupt: (sessionId: string, childId: string) => invoke('specialists:interrupt', { sessionId, childId }),
    },
    // Local llama.cpp engine (Plan B). Server pushes engine:install-progress /
    // engine:status-changed via the WS dispatcher; subscriptions return an
    // unsubscribe, matching provider/dev patterns above.
    engine: {
      status: () => invoke('engine:status'),
      install: () => invoke('engine:install'),
      restart: () => invoke('engine:restart'),
      // Plan C context-length knob. Object payload matches remote-server's
      // WS case read (payload.contextSize).
      setContext: (contextSize: number) => invoke('engine:set-context', { contextSize }),
      // Every engine-wide setting in one write. The payload IS the patch —
      // remote-server reads the whole object, not a named field.
      setConfig: (patch: { contextSize?: number; speed?: { speculative?: boolean; compressCache?: boolean } }) =>
        invoke('engine:set-config', patch),
      // Opens a plain-shell session on the HOST machine and types the command
      // onto its prompt (never runs it). The remote client selects the returned
      // session the same way the desktop renderer does — through the
      // session:created broadcast that follows.
      runInTerminal: (command: string) => invoke('engine:run-in-terminal', { command }) as Promise<{ sessionId: string }>,
      // Object payload matches remote-server's WS case read (payload.backend).
      prereqs: (backend: string) => invoke('engine:prereqs', { backend }),
      onInstallProgress: (cb: (p: unknown) => void) => {
        const handler: Callback = (payload: any) => cb(payload);
        addListener('engine:install-progress', handler);
        return () => removeListener('engine:install-progress', handler);
      },
      onStatusChanged: (cb: (s: unknown) => void) => {
        const handler: Callback = (payload: any) => cb(payload);
        addListener('engine:status-changed', handler);
        return () => removeListener('engine:status-changed', handler);
      },
      models: () => invoke('engine:models'),
      onModelsChanged: (cb: (models: unknown) => void) => {
        const handler: Callback = (payload: any) => cb(payload);
        addListener('engine:models-changed', handler);
        return () => removeListener('engine:models-changed', handler);
      },
    },
    // Model manager (Plan C) — WS transport. Positional-ish payloads match how
    // remote-server.ts's WS cases read them (payload.query / payload.repo /
    // payload.quant / payload.downloadId / payload.id / payload.backend). The
    // server pushes models:download-progress via the WS dispatcher above.
    models: {
      curated: () => invoke('models:curated'),
      search: (query: string) => invoke('models:search', { query }),
      quants: (repo: string) => invoke('models:quants', { repo }),
      download: (repo: string, quant: unknown) => invoke('models:download', { repo, quant }),
      downloadCancel: (downloadId: string) => invoke('models:download-cancel', { downloadId }),
      delete: (id: string, shownFiles?: string[]) => invoke('models:delete', { id, shownFiles }),
      installed: () => invoke('models:installed'),
      resume: (modelId: string) => invoke('models:resume', { modelId }),
      // Per-model settings + vision (2026-09-05). Object payloads, matching how
      // remote-server's WS cases read them (payload.modelId / payload.patch).
      // These read and write the HOST machine's engine — the remote browser is
      // only a window onto it — so the answers are the same ones the desktop
      // window gets.
      settings: (modelId: string) => invoke('models:settings', { modelId }),
      setSettings: (modelId: string, patch: unknown) => invoke('models:set-settings', { modelId, patch }),
      addVision: (modelId: string) => invoke('models:add-vision', { modelId }) as Promise<{ downloadId: string }>,
      folders: (probe?: boolean) => invoke('models:folders', { probe }),
      addFolder: (path: string) => invoke('models:add-folder', { path }),
      removeFolder: (path: string) => invoke('models:remove-folder', { path }),
      setDownloadFolder: (path: string | null) => invoke('models:set-download-folder', { path }),
      detectEndpoints: () => invoke('endpoints:detect'),
      setBackend: (backend: string) => invoke('engine:set-backend', { backend }),
      memoryCheck: (modelId: string) => invoke('models:memory-check', { modelId }),
      load: (modelId: string, sessionId?: string) => invoke('models:load', { modelId, sessionId }),
      onDownloadProgress: (cb: (p: unknown) => void) => {
        const handler: Callback = (payload: any) => cb(payload);
        addListener('models:download-progress', handler);
        return () => removeListener('models:download-progress', handler);
      },
    },
    // WHY `satisfies`: a compile-time-only check (no runtime effect) that this
    // object implements every `session`, `on` and favorites member preload.ts
    // does — see SharedBridge in shared/backend-contract.ts.
  } satisfies RemoteBridge;

  // The one intentional gap in the shared shape: voice typing exists on the
  // Android app and on the desktop, and NOWHERE else. Deleting the namespace
  // here — rather than never writing it above — is what lets the workbench's
  // indent-anchored contract scan still see it in the source.
  //
  // A remote browser tab reaches this line (its page is http/https, not file:),
  // so it gets no `voice` at all, the composer's `supported` is false, and no
  // microphone button is drawn: contract row R7.
  if (!isAndroidLocal()) delete (window as any).claude.voice;
}
