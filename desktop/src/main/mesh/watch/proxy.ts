// The session proxy, WATCHER side (design 5.5). A local stand-in for a chat that runs on another device. The app's session consumers use it the way
// they use a local session: they are filled once (`onOpen`, the same OpenReply session-open.ts answers with), then receive pushes (`onPush`, the same
// `{type, payload}` shape the renderer already applies), and they type through it. Typing and permission answers are forwarded to the host as signed
// calls (the link signs every frame with this device's key).
//
// STATES (what the UI can show later; names are the contract):
//   connecting     asked, waiting for the host's snapshot
//   live           filled and the host's heartbeat is being heard
//   host-offline   no first picture, or no heartbeat for MISS_BEATS beats, from a computer that is not on; or the link says the host is gone. Typing is refused here (see `send`)
//                  WHY only then: on a slow link the picture and the beats wait behind other data, so a computer that is on stays `connecting`
//   update-needed  this app is older than the host's live protocol: draw from the durable copy only, cannot type, show the update notice
//   not-hosted     the host says it no longer hosts this chat (the host changed): the caller re-points the proxy
//   gone           the host no longer has the chat
//   closed         `close()` was called
//
// A TYPED MESSAGE (design 2.1): `send()` resolves
//   { state: 'sent' }                                  the host confirmed it took the line
//   { state: 'not-sent', reason, keepText: true }      anything else; the text stays in the box and the UI offers "Continue here". Never retried
//                                                      or queued: a live-lane frame is not stored anywhere, so it can never arrive late.
//   If the host's answer was only slow, a later confirmation arrives as `onLateConfirm(callId)` so the UI can clear the box instead of leaving a
//   duplicate waiting to be re-sent.
import type { OpenReply, Push } from '../../../shared/session-open-types';
import type { LinkFrame } from '../link';
import { realClock, type Timer, type WatchClock } from './clock';
import { createHash } from 'crypto';
import { PUT_LIMITS } from './policy';
import { clampUploadName } from '../../../shared/upload-name';
import { isTypedMessage, needsProgram } from './needs-program';
import { enc, GROUP_WATCH, K, parseBody, WATCH_PROTO, type LiveBody, type NoBody, type OkBody, type ResultBody, type SnapBody, type StatusBody } from './wire';
import { TERM_PROTO, type ScreenBody } from './wire';
import { applyScreenPatch, type WatchScreen } from '../../../shared/watch-screen';
import { BEAT_MS, SLOW_LINK_MS, START_EXTRA_WAIT_MS, typedAnswerWaitMs } from './times';

/** How long connections must stop changing before the views ask again (a reconnect is several changes at once). */
const WAY_SETTLE_MS = 300;
/** While the host is offline the watcher quietly asks again every this many heartbeat intervals. */
const OFFLINE_RETRY_TICKS = 5;
export type ProxyState = 'connecting' | 'live' | 'host-offline' | 'update-needed' | 'not-hosted' | 'gone' | 'closed';
export type SendResult =
  | { state: 'sent'; callId: string; result: unknown }
  | { state: 'not-sent'; reason: string; keepText: true; callId?: string };

interface WatchLinkOut {
  sendLive(a: { group: string; kind: string; body: ReturnType<typeof enc>; to?: Buffer }): boolean;
}
export interface ClientOptions {
  link: WatchLinkOut;
  appVersion: string;
  clock?: WatchClock;
  /** How long to wait for a call's answer. */
  callTimeoutMs?: number;
  /** How long to wait for the snapshot before asking again. */
  snapTimeoutMs?: number;
  /** Heartbeats missed before the host counts as offline. */
  missBeats?: number;
  /** Is that computer on: the relay says so, or it has just sent us something. Absent = unknown: nothing is held for it, and silence alone means offline. */
  reachable?: (hostDevice: string) => boolean;
  /** Test hook / seam: a protocol number to claim instead of this build's own (to prove version fallback). */
  proto?: number;
  log?: (event: string, fields?: Record<string, string | number>) => void;
  /** Which ways lead to that computer right now (direct connection, server). A change means something sent over the old one may be lost. */
  way?: (hostDevice: string) => string;
}

export interface ProxyListener {
  onOpen?(reply: OpenReply): void;
  onPush?(push: Push): void;
  onState?(state: ProxyState): void;
  onLateConfirm?(callId: string, result?: unknown): void;
  /** The running device's own numbers for this chat (Destin, watching deck W-13: full parity). Latest wins; only the chat's current host is believed. */
  onStatus?(status: unknown): void;
}

/** Stop asking for the terminal this long after the screen last asked for it (the view was hidden or closed without a word). */
const TERM_IDLE_MS = 3000;
/** While the view is open, say so again this often (the host forgets a viewer it has not heard from). */
const TERM_AGAIN_MS = 20_000;

let callSeq = 0;
/** Added to a /clear call's wait: longer than the host's own 20 s wait for the new conversation. */
const CLEAR_EXTRA_WAIT_MS = 20_000;
/** How long after the running computer last said it is starting a chat its "not ready yet" answers are still that start: its own limit (move-follow.ts START_LIMIT_MS) and some. */
const STARTING_REMEMBERED_MS = 70_000;
/** Refusals made before anything ran there, that a fresh look at the chat cures. */
const PASSING: readonly string[] = ['stale', 'not-watching', 'host-restarted'];
const SENDS: readonly string[] = ['native:send', 'session:claude-control', 'session:queue-action'];
const newCallId = (): string => `c${Date.now().toString(36)}-${(++callSeq).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** One per device. Owns every proxy and receives the watching frames. */
export class WatchClient {
  readonly #o: ClientOptions;
  readonly clock: WatchClock;
  readonly #proxies = new Map<string, SessionProxy>(); // by version
  constructor(o: ClientOptions) { this.#o = o; this.clock = o.clock ?? realClock; }
  get options(): ClientOptions { return this.#o; }
  /** Start (or reuse) watching `version`, hosted by `hostDevice` (hex). `byPerson`: somebody opened it just now, so the host may start a program for it even though it was closed. */
  watch(hostDevice: string, version: string, byPerson = false): SessionProxy {
    const have = this.#proxies.get(version);
    if (have && have.hostDevice === hostDevice && have.state !== 'closed') { if (byPerson) { have.wake = true; have.ask(); } return have; }
    have?.close();
    const p = new SessionProxy(this, hostDevice, version);
    this.#proxies.set(version, p);
    p.wake = byPerson;
    p.ask();
    return p;
  }
  proxy(version: string): SessionProxy | undefined { return this.#proxies.get(version); }
  /** The link says a device came or went. A host going offline is shown at once instead of after the missed beats. */
  setDevicePresent(deviceHex: string, present: boolean): void { for (const p of this.#proxies.values()) if (p.hostDevice === deviceHex) p.hostPresence(present); }
  /** Frames of the watching kinds from the link. false = not ours. Only the chat's own host may speak for it: a frame from anyone else is dropped. */
  onFrame(f: LinkFrame): boolean {
    const kind = f.header.kind;
    if (kind !== K.ok && kind !== K.no && kind !== K.snap && kind !== K.live && kind !== K.beat && kind !== K.result && kind !== K.status && kind !== K.screen) return false;
    const from = f.header.from.toString('hex');
    const body = parseBody(kind, f.body);
    if (kind === K.beat) { for (const p of this.#proxies.values()) if (p.hostDevice === from) p.onBeat(body as { n: number; bootId: string }); return true; }
    if (kind === K.result) { for (const p of this.#proxies.values()) if (p.hostDevice === from) p.onResult(body as ResultBody); return true; }
    const p = this.#proxies.get((body as { version: string }).version);
    if (!p || p.hostDevice !== from) { this.#o.log?.('watch-frame-not-from-host', { kind: 0 }); return true; }
    if (kind === K.ok) p.onOk(body as OkBody);
    else if (kind === K.no) p.onNo(body as NoBody);
    else if (kind === K.snap) p.onSnap(body as SnapBody);
    else if (kind === K.status) p.onStatus(body as StatusBody);
    else if (kind === K.screen) p.onScreen(body as ScreenBody);
    else p.onLive(body as LiveBody);
    return true;
  }
  #wayTimer: Timer | null = null;
  /** A connection came or went (`all`: our own server connection is new). The views whose computer is affected ask again, once it settles:
   *  nothing repeats a line or a heartbeat that went into the old connection. */
  wayChanged(all = false): void {
    let due = false;
    for (const p of this.#proxies.values()) due = p.noteWay(all) || due;
    if (!due) return;
    this.#wayTimer?.cancel();
    this.#wayTimer = this.clock.setTimeout(() => { for (const p of this.#proxies.values()) p.refresh(); }, WAY_SETTLE_MS);
  }
  forget(version: string, p: SessionProxy): void { if (this.#proxies.get(version) === p) this.#proxies.delete(version); }
}

export class SessionProxy {
  readonly #c: WatchClient;
  readonly #o: ClientOptions;
  readonly #listeners = new Set<ProxyListener>();
  #state: ProxyState = 'connecting';
  #hostEntry: string | null = null;
  #hostSessionId: string | undefined;
  #bootId: string | null = null;
  #lastBeat = 0;
  #lastBeatAt = 0;
  #beatMs = BEAT_MS;
  /** THE ONE RULE OF A WATCHED CHAT: every picture and every line says its position (the run it comes from, and its number there). The view never goes back, asks
   *  again only when it is behind, and draws nothing anew when it is level: so it does not matter which connection was lost, how often it asks, or in what order answers arrive. */
  #n = 0;
  /** The run the shown picture comes from (its numbers count only within it). */
  #run: string | undefined;
  /** The furthest line heard of while no picture could take it (the view was still being filled). */
  #heard = { entry: '', n: 0 };
  /** Somebody outside needs the whole picture again (ask()), level or not. */
  #need = false;
  #snap: { id: string; of: number; parts: string[] } | null = null;
  #expectSnap: string | null = null;
  #hostProto = 0;
  /** The look-only terminal: the screen as last heard, its frame number, and whether the host is being asked for it. */
  #term: { cols?: number; screen: WatchScreen | null; rev: number; seq: number; on: boolean; asked: number; said: number; timer: Timer | null } = { screen: null, rev: 0, seq: 0, on: false, asked: 0, said: 0, timer: null };
  #awaitingSnapTimer: Timer | null = null;
  #beatTimer: Timer | null = null;
  #offlineTicks = 0;
  /** The view is `connecting` only because beats are late: what arrives still belongs to the picture already shown. */
  #late = false;
  /** When this view last asked, or last heard anything about its chat. */
  #heardAt = 0;
  readonly #calls = new Map<string, { resolve: (r: SendResult) => void; timer: Timer; /** its ordinary wait, begun again (calls that may follow a start) */ again?: () => Timer }>();
  readonly #timedOut = new Set<string>();
  /** The first answer to an open, for callers that just want to wait for it. */
  #firstOpen: Promise<OpenReply>;
  #resolveFirst!: (r: OpenReply) => void;
  constructor(client: WatchClient, readonly hostDevice: string, readonly version: string) {
    this.#c = client;
    this.#o = client.options;
    this.#firstOpen = new Promise((r) => { this.#resolveFirst = r; });
  }
  get state(): ProxyState { return this.#state; }
  get hostEntry(): string | null { return this.#hostEntry; }
  /** The host app's own session id for this chat, learned from the first fill (undefined before it). */
  get hostSessionId(): string | undefined { return this.#hostSessionId; }
  subscribe(l: ProxyListener): () => void { this.#listeners.add(l); return () => { this.#listeners.delete(l); }; }
  /** Resolves with the first fill (the same shape as a local `session:open` answer). */
  open(): Promise<OpenReply> { return this.#firstOpen; }

  private set(state: ProxyState): void {
    // WHY: what a person asked for is under way only while the view shows it so. Once it says offline or could not, a later ask (the computer back, or restarted) starts nothing; a new press does.
    if (state !== 'connecting' && state !== 'live') { this.wake = false; this.#sending = false; }
    if (state !== 'connecting') this.#late = false;
    if (this.#state === state) return;
    this.#state = state;
    for (const l of [...this.#listeners]) l.onState?.(state);
  }
  private out(kind: string, body: Parameters<typeof enc>[0]): boolean {
    return this.#o.link.sendLive({ group: GROUP_WATCH, kind, body: enc(body), to: Buffer.from(this.hostDevice, 'hex') });
  }

  /** Ask the host for a (fresh) snapshot. Used at the start, after a gap, and after the host comes back. */
  /** Which open of the chat this view last showed. */
  #seen: string | undefined;
  /** A person's opening, still under way (see set()). A later ask of this view speaks only of what it saw. */
  wake = false;
  /** This ask is made because a person is sending a message. */
  #sending = false;
  /** How many messages a person had sent in the open this view shows, as far as it has seen. A close from this view carries it. */
  #said = 0;
  get said(): number { return this.#said; }
  /** The running device said what this view shows was closed by a person: the tab closes. */
  chatClosed = false;
  /** When the running computer last said it is starting this chat's program. */
  #startingAt: number | null = null;
  #onStarting: (() => void) | null = null;
  /** A start this view asked for is, or was moments ago, under way. */
  get starting(): boolean { return this.#startingAt !== null && this.#c.clock.now() - this.#startingAt < STARTING_REMEMBERED_MS; }
  #asking(): { wake?: true; send?: true } { return { ...(this.wake ? { wake: true as const } : {}), ...(this.#sending ? { send: true as const } : {}) }; }

  #way: string | undefined;
  #stale = false;
  noteWay(all: boolean): boolean {
    const way = this.#o.way?.(this.hostDevice);
    if (all || (this.#way !== undefined && way !== this.#way)) this.#stale = true;
    this.#way = way;
    return this.#stale;
  }
  /** Ask again after a change of way. */
  refresh(): void {
    if (!this.#stale) return;
    this.#stale = false;
    if (this.#state === 'connecting') this.#reask();
    else if (this.#state === 'live' || this.#state === 'host-offline') this.#askQuietly();
  }
  /** The view stays as it is; only an answer that is ahead of it changes it. */
  #askQuietly(): void { this.out(K.ask, { version: this.version, proto: this.#o.proto ?? WATCH_PROTO, appVersion: this.#o.appVersion, ...this.#asking() }); }

  /** Somebody needs the whole picture: the next answer that is not older is drawn. The view's own reasons to ask use #reask. */
  ask(): void { this.#need = true; this.#reask(); }
  #reask(): void {
    this.#way = this.#o.way?.(this.hostDevice);
    this.#waitingSince = this.#c.clock.now();
    this.#quietMs = this.wake || this.#sending ? this.#o.snapTimeoutMs ?? 5000 : SLOW_LINK_MS;
    this.#sendAsk();
  }
  #sendAsk(): void {
    if (this.#state === 'closed') return;
    if (this.#state !== 'update-needed') this.set('connecting');
    this.#snap = null;
    this.#late = false;
    this.#heardAt = this.#c.clock.now();
    const sent = this.out(K.ask, { version: this.version, proto: this.#o.proto ?? WATCH_PROTO, appVersion: this.#o.appVersion, ...this.#asking() });
    this.#awaitFill(sent ? (this.#held ? SLOW_LINK_MS : this.#o.snapTimeoutMs ?? 5000) : 0, sent);
  }
  /** Since when somebody has been waiting, and how much silence the next repeat takes. */
  #waitingSince = 0;
  #quietMs = 0;
  /** No answer in time (or the link could not send): a computer that is not on is said to be offline. One that is on is asked again when nothing was heard (a live-lane ask can be lost): after a few seconds, then less often, while a person waits; after a long silence otherwise. */
  #awaitFill(ms: number, sent = true): void {
    this.#awaitingSnapTimer?.cancel();
    this.#awaitingSnapTimer = this.#c.clock.setTimeout(() => {
      if (this.#state !== 'connecting') return;
      if (!this.#there()) this.set('host-offline');
      else if (!sent) this.#askOrWait();
      else if (this.#c.clock.now() - this.#heardAt >= this.#quietMs) this.#repeat();
      else this.#awaitFill(this.#o.snapTimeoutMs ?? 5000);
    }, ms);
  }
  // (a link that cannot send is tried again a little later, never at once)
  // WHY `wake` dropped after a long wait: a person's press must not start a program long afterwards
  #askOrWait(): void { this.#awaitingSnapTimer = this.#c.clock.setTimeout(() => { if (this.#state === 'connecting') this.#repeat(); }, this.#o.snapTimeoutMs ?? 5000); }
  #repeat(): void {
    if (this.#c.clock.now() - this.#waitingSince >= SLOW_LINK_MS) this.wake = false;
    this.#quietMs = Math.min(this.#quietMs * 2, SLOW_LINK_MS);
    this.#sendAsk();
  }
  close(): void {
    if (this.#state === 'closed') return;
    this.out(K.stop, { version: this.version });
    this.#term.timer?.cancel(); this.#term.on = false;
    this.set('closed');
    this.#awaitingSnapTimer?.cancel(); this.#beatTimer?.cancel();
    // WHY 'no-answer' and not 'closed': every call still waiting here WAS handed to the link (a call that could not be sent resolves 'host-offline' at once), so the host may have taken it. Saying
    // "not sent" would let the person resend a message that was delivered (a double send); "no answer" is the honest, in-doubt word, and the watcher records it so a re-point can carry it over.
    for (const [id, c] of this.#calls) { c.timer.cancel(); c.resolve({ state: 'not-sent', reason: 'no-answer', keepText: true, callId: id }); }
    this.#calls.clear();
    this.#c.forget(this.version, this);
  }

  // ---- frames in
  onOk(b: OkBody): void {
    this.#heardAt = this.#c.clock.now();
    this.#hostEntry = b.hostEntry; this.#bootId = b.bootId; this.#lastBeat = b.beat; this.#lastBeatAt = this.#c.clock.now(); this.#beatMs = b.beatMs;
    this.#expectSnap = b.snapId;
    this.#hostProto = b.proto;
    this.#snap = { id: b.snapId, of: b.chunks, parts: [] };
    this.#startBeatWatch();
  }
  /** The running computer's word that the chat's program did not start there (cleared by the next live view). */
  didNotStart: string | undefined;
  onNo(b: NoBody): void {
    this.#awaitingSnapTimer?.cancel();
    if (b.reason !== 'starting' && b.didNotStart !== this.didNotStart) {
      this.didNotStart = b.didNotStart;
      // the view may already say 'gone': the reason is news by itself
      if (this.#state === 'gone') for (const l of [...this.#listeners]) l.onState?.(this.#state);
    }
    if (b.reason === 'starting') {
      this.#startingAt = this.#c.clock.now();
      // WHY only the ordinary waits, begun again: the computer says this again while it is still at it, and silence after it ends like any silence
      for (const c of this.#calls.values()) if (c.again) { c.timer.cancel(); c.timer = c.again(); }
      if (this.#state !== 'live') {
        this.set('connecting');
        this.#heardAt = this.#c.clock.now();
        this.#awaitFill(this.#o.snapTimeoutMs ?? 5000);
        this.#onStarting?.();
      }
      return;
    }
    if (b.reason === 'too-old') this.set('update-needed');
    else if (b.reason === 'not-hosted') this.set('not-hosted');
    else { if (b.reason === 'closed') this.chatClosed = true; this.set('gone'); }   // 'gone', 'too-big', 'not-allowed': the live copy is not available; the durable copy still is
  }
  onSnap(b: SnapBody): void {
    const s = this.#snap;
    if (!s || b.snapId !== s.id || b.snapId !== this.#expectSnap || b.index >= s.of) return;
    this.#heardAt = this.#c.clock.now();
    s.parts[b.index] = b.json;
    let have = 0;
    for (let i = 0; i < s.of; i++) if (s.parts[i] !== undefined) have++;
    if (have < s.of) return;
    this.#snap = null;
    let reply: OpenReply;
    try { reply = JSON.parse(s.parts.join('')) as OpenReply; } catch { this.#awaitingSnapTimer?.cancel(); this.#o.log?.('snapshot-bad-json'); this.set('gone'); return; }
    if (!reply.ok) { this.#awaitingSnapTimer?.cancel(); this.set('gone'); return; }
    const run = `${this.#bootId}|${(reply as { epoch?: string }).epoch}|${(reply as { hostInstance?: string }).hostInstance}`;
    // older than what is shown (lines arrived while it was being read, or it answers an earlier ask): never drawn
    if (run === this.#run && reply.headSeq < this.#n) return;
    this.#awaitingSnapTimer?.cancel();
    const level = run === this.#run && reply.headSeq === this.#n && !this.#need;
    this.#run = run; this.#need = false;
    this.#n = reply.headSeq;
    this.#hostSessionId = reply.hostSessionId ?? this.#hostSessionId;
    const shows = reply as { hostInstance?: string; hostSaid?: number };
    if (shows.hostInstance !== undefined && shows.hostInstance !== this.#seen) this.#said = 0;
    this.#seen = shows.hostInstance ?? this.#seen;
    this.#said = Math.max(this.#said, shows.hostSaid ?? 0);
    this.wake = false;
    this.didNotStart = undefined;
    this.set('live');
    // a fresh fill (the host came back): it has forgotten who was looking
    if (this.#term.on) this.#sayTerm(true);
    const behind = this.#heard.entry === this.#hostEntry && this.#heard.n > this.#n;
    this.#heard = { entry: '', n: 0 };   // (once: the next answer settles it, so a number from an earlier run cannot ask for ever)
    if (level) { if (behind) this.#askQuietly(); return; }
    this.#resolveFirst(reply);
    for (const l of [...this.#listeners]) l.onOpen?.(reply);
    if (behind) this.#askQuietly();
  }
  onLive(b: LiveBody): void {
    // WHY kept and not drawn: the picture on its way may have been read before this line, and after a last line nothing else would show it is missing
    if (this.#state === 'connecting' && !this.#late && b.n > (b.hostEntry === this.#heard.entry ? this.#heard.n : 0)) this.#heard = { entry: b.hostEntry, n: b.n };
    // a superseded host's events are ignored (design 5.5)
    if (b.hostEntry !== this.#hostEntry || this.#state === 'closed' || (this.#state === 'connecting' && !this.#late)) return;
    this.#caughtUp();
    // where the chat stands, said after a change of way (router.ts wayChanged)
    if (b.type === '') { if (b.n > this.#n) this.#askQuietly(); return; }
    // (0: said outside the numbered stream, after the chat's program is gone)
    if (b.n && b.n <= this.#n) return;                        // already in the snapshot, or a repeat
    if (b.n && b.n !== this.#n + 1) { this.#o.log?.('live-gap', { n: b.n }); this.#reask(); return; }  // a gap: a fresh snapshot, never a guess
    let payload: unknown;
    try { payload = JSON.parse(b.json); } catch { this.#o.log?.('live-bad-json'); this.#reask(); return; }
    if (b.n) this.#n = b.n;
    this.#said = Math.max(this.#said, b.said ?? 0);
    for (const l of [...this.#listeners]) l.onPush?.({ type: b.type, payload });
  }
  onStatus(b: StatusBody): void {
    // a superseded host's numbers are ignored, like its events
    if (b.hostEntry !== this.#hostEntry || this.#state === 'closed' || this.#state === 'connecting') return;
    let status: unknown;
    try { status = JSON.parse(b.json); } catch { this.#o.log?.('status-bad-json'); return; }
    for (const l of [...this.#listeners]) l.onStatus?.(status);
  }
  /**
   * The terminal view is open and visible (asked about again and again while it is) or has just gone. Answers what is held: `rev` moves when the screen does.
   * 'old' = the host's app cannot send it.
   */
  terminal(on: boolean, cols?: number): { rev: number; screen: WatchScreen | null } | 'old' | 'offline' {
    const t = this.#term;
    if (!on) { this.#stopTerm(); return { rev: t.rev, screen: t.screen }; }
    if (this.#state !== 'live') return 'offline';
    if (this.#hostProto < TERM_PROTO) return 'old';
    t.asked = this.#c.clock.now();
    const widthChanged = t.cols !== cols; t.cols = cols;
    if (!t.on) {
      t.on = true; this.#sayTerm(true);
      t.timer = this.#c.clock.setInterval(() => {
        const now = this.#c.clock.now();
        if (now - t.asked >= TERM_IDLE_MS) this.#stopTerm();
        else if (now - t.said >= TERM_AGAIN_MS && this.#state === 'live') this.#sayTerm(false);
      }, 1000);
    } else if (widthChanged) this.#sayTerm(false);
    return { rev: t.rev, screen: t.screen };
  }
  #sayTerm(full: boolean): void {
    this.#term.said = this.#c.clock.now();
    if (full) this.#term.seq = 0;
    this.out(K.term, { version: this.version, on: true, ack: this.#term.seq, full, cols: this.#term.cols });
  }
  #stopTerm(): void {
    const t = this.#term;
    if (!t.on) return;
    t.on = false; t.timer?.cancel(); t.timer = null;
    this.out(K.term, { version: this.version, on: false, ack: 0, full: false });
  }
  onScreen(b: ScreenBody): void {
    const t = this.#term;
    if (b.hostEntry !== this.#hostEntry || this.#state !== 'live' || !t.on) return;
    let patch: unknown = null;
    try { patch = JSON.parse(b.json); } catch { this.#o.log?.('screen-bad-json'); }
    const reset = !!(patch as { reset?: unknown } | null)?.reset;
    // a lost frame: only a whole screen can follow it
    const screen = reset || b.seq === t.seq + 1 ? applyScreenPatch(t.screen, patch) : null;
    if (!screen) { this.#sayTerm(true); return; }
    t.screen = screen; t.rev += 1; t.seq = b.seq;
    if (b.seq % 2 === 0) this.#sayTerm(false);
  }
  onBeat(b: { n: number; bootId: string }): void {
    if (this.#state === 'closed' || this.#state === 'update-needed') return;
    this.#lastBeatAt = this.#c.clock.now();
    if (this.#bootId !== null && b.bootId !== this.#bootId) { this.#bootId = b.bootId; this.#reask(); return; } // the host restarted: fill again
    this.#lastBeat = b.n;
    if (this.#state === 'host-offline') this.#reask();                                                          // it is back: events may have been missed, so refill
    else this.#caughtUp();                                                                                   // (a missed event shows as a gap in the numbers, which refills)
  }
  #caughtUp(): void { if (this.#late) { this.#lastBeatAt = this.#c.clock.now(); this.set('live'); } }
  hostPresence(present: boolean): void {
    if (this.#state === 'closed' || this.#state === 'update-needed') return;
    if (!present) { this.set('host-offline'); this.#giveUpCalls(); }
    else if (this.#state === 'host-offline') this.#reask();
  }
  /** The relay says that computer is gone: waiting calls end now, not after their long wait. They stay answerable late, as after a timeout. */
  #giveUpCalls(): void {
    for (const [callId, c] of [...this.#calls]) { c.timer.cancel(); this.#giveUp(callId, c.resolve); }
  }
  #giveUp(callId: string, resolve: (r: SendResult) => void): void {
    this.#calls.delete(callId);
    this.#timedOut.add(callId);
    // bounded: only the newest answers can still matter, so the oldest are let go
    if (this.#timedOut.size > 200) this.#timedOut.delete(this.#timedOut.values().next().value as string);
    // no answer: the box keeps the text. The host may still have taken it; a late result clears the box (onLateConfirm).
    resolve({ state: 'not-sent', reason: 'no-answer', keepText: true, callId });
  }
  #startBeatWatch(): void {
    this.#beatTimer?.cancel();
    this.#beatTimer = this.#c.clock.setInterval(() => {
      if (this.#state === 'host-offline') {
        // WHY a quiet re-ask (a restarted host never beats to a watcher it has forgotten, and the one ask sent when its device came back can
        // reach it before it is ready): without this the watcher would say "offline" forever after the host app restarts. It sends no state
        // change of its own, so a host that really is off shows no flicker; a host that answers fills the view and the state turns live.
        if (++this.#offlineTicks % OFFLINE_RETRY_TICKS === 0) this.out(K.ask, { version: this.version, proto: this.#o.proto ?? WATCH_PROTO, appVersion: this.#o.appVersion, ...this.#asking() });
        return;
      }
      this.#offlineTicks = 0;
      const silent = this.#c.clock.now() - this.#lastBeatAt;
      if (this.#late) {
        if (!this.#there()) this.set('host-offline');
        else if (silent >= SLOW_LINK_MS) this.#reask();   // (it may have restarted, and a restarted computer never beats to a view it forgot)
        return;
      }
      if (this.#state !== 'live' || silent <= (this.#o.missBeats ?? 3) * this.#beatMs) return;
      if (!this.#there()) { this.set('host-offline'); return; }
      this.set('connecting'); this.#late = true;
    }, this.#beatMs);
  }

  // ---- frames out
  /** Type a message into the chat. See the header for what the result means. */
  sendText(text: string, sendId: string): Promise<SendResult> {
    return this.#call('session:claude-control', { kind: 'send-text', text, sendId });
  }
  stopReply(): Promise<SendResult> { return this.#call('session:claude-control', { kind: 'stop' }); }
  /** Answer a permission prompt from this device, in the app's own answer shape (allow, deny or always allow, as a local window sends it). The host re-checks the shape. */
  answerPermission(requestId: string, decision: Record<string, unknown>): Promise<SendResult> {
    return this.#call('permission:respond', { requestId, decision });
  }
  // ---- Destin, watching deck W-13, 2026-12-07: full parity. Every message kind and every control of a chat is one named call; the host's own policy (policy.ts) says which are allowed.
  /** A Claude Code chat's queue action (identity, enqueue, lookup, stop, remove, send-now, edit): the same shapes a local window sends, answered by the host's own queue. */
  queueAction(action: unknown): Promise<SendResult> { return this.#call('session:queue-action', { action }); }
  /** A native chat's message. `sendId` makes a repeat recognised, so the same message is delivered once. */
  nativeSend(text: string, attachments: string[], sendId: string): Promise<SendResult> { return this.#call('native:send', { text, attachments, sendId }); }
  /** Any other named call the host allows (native stop / retry / continue / kill-shell / queue remove / send-now, send-outcomes). The host refuses a name it does not list. */
  call(channel: string, payload: unknown): Promise<SendResult> { return this.#call(channel, payload); }

  /**
   * Upload a file to the host's upload folder, in pieces of at most 192 KiB, one at a time (each waits for the host's answer). Nothing is written on the host until every piece has arrived and the
   * checksum matched; any refusal or silence stops the upload and the host drops what it held. The answer's `path` is the path ON THE HOST, which is what the message must name.
   */
  async uploadFile(name: string, bytes: Buffer): Promise<{ state: 'sent'; path: string } | { state: 'not-sent'; reason: string }> {
    // (a file goes with a typed message, so it is held and tried again like one)
    await this.#holdForFile();
    let r = await this.#upload(name, bytes);
    if (r.state === 'not-sent' && PASSING.includes(r.reason) && this.#there()) { await this.#hold(true, false); r = await this.#upload(name, bytes); }
    return r;
  }
  #there(): boolean { return !!this.#o.reachable?.(this.hostDevice); }
  async #holdForFile(): Promise<void> { if ((this.#state === 'connecting' || this.#state === 'host-offline') && this.#there()) await this.#hold(false, false); }
  async #upload(name: string, bytes: Buffer): Promise<{ state: 'sent'; path: string } | { state: 'not-sent'; reason: string }> {
    if (this.#state !== 'live' || this.#hostEntry === null || this.#bootId === null) return { state: 'not-sent', reason: this.#state === 'live' ? 'no-host' : this.#state };
    if (bytes.length < 1) return { state: 'not-sent', reason: 'empty' };
    if (bytes.length > PUT_LIMITS.maxBytes) return { state: 'not-sent', reason: 'too-big' };
    const uploadId = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    // the name is shortened HERE to what the host accepts (bytes, not letters), so a long or CJK name uploads under a shorter one instead of being refused as malformed
    name = clampUploadName(name);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const of = Math.ceil(bytes.length / PUT_LIMITS.chunkBytes);
    let last: SendResult | null = null;
    for (let index = 0; index < of; index++) {
      await this.#holdForFile();
      // the host entry and process are read AGAIN for each piece: if the chat moved or the host restarted mid-upload the piece is refused, never applied to the new host
      if (this.#state !== 'live' || this.#hostEntry === null || this.#bootId === null) return { state: 'not-sent', reason: this.#state === 'live' ? 'no-host' : this.#state };
      const data = bytes.subarray(index * PUT_LIMITS.chunkBytes, (index + 1) * PUT_LIMITS.chunkBytes).toString('base64');
      last = await this.#piece(`${uploadId}:${index}`, { uploadId, version: this.version, hostEntry: this.#hostEntry, bootId: this.#bootId, afterBeat: this.#lastBeat, name, index, of, total: bytes.length, sha256, data });
      if (last.state !== 'sent') return { state: 'not-sent', reason: last.reason };
    }
    const path = (last?.result as { path?: unknown } | null)?.path;
    return typeof path === 'string' && path ? { state: 'sent', path } : { state: 'not-sent', reason: 'host-error' };
  }
  #piece(callId: string, body: Parameters<typeof enc>[0]): Promise<SendResult> {
    return new Promise<SendResult>((resolve) => {
      if (!this.out(K.put, body)) { resolve({ state: 'not-sent', reason: 'host-offline', keepText: true, callId }); return; }
      // not added to #timedOut: a late answer to one piece of an upload confirms nothing the person typed
      const timer = this.#c.clock.setTimeout(() => { this.#calls.delete(callId); resolve({ state: 'not-sent', reason: 'no-answer', keepText: true, callId }); }, this.#there() ? typedAnswerWaitMs(this.#beatMs) : this.#o.callTimeoutMs ?? 8000);
      this.#calls.set(callId, { resolve, timer });
    });
  }
  /** WHY /clear waits longer: the host itself waits up to 20 s for the chat's new conversation (host-port.ts followAfterClear). A watcher that gave up sooner would show a slow clear as failed when it worked. */
  #waitFor(channel: string, payload: unknown): number {
    const p = payload as { kind?: string; command?: string; action?: { kind?: string } } | null;
    const clear = channel === 'native:clear' || (channel === 'session:claude-control' && p?.kind === 'command' && p.command === 'clear') || (channel === 'session:queue-action' && p?.action?.kind === 'clear');
    const wait = (this.#o.callTimeoutMs ?? 8000) + (clear ? CLEAR_EXTRA_WAIT_MS : 0) + (SENDS.includes(channel) ? START_EXTRA_WAIT_MS : 0);
    return isTypedMessage(channel, payload) ? Math.max(wait, typedAnswerWaitMs(this.#beatMs)) : wait;
  }
  #held: Promise<void> | null = null;
  /** Keep a message while the view catches up with its computer (the screen says it is connecting). `fresh`: ask again even though the view looks fine. */
  #hold(fresh = false, message = true): Promise<void> {
    if (this.#held) return this.#held;
    this.#sending = message;
    // (a snapshot already on its way is waited for, not asked for twice)
    const ask = fresh || this.#state !== 'connecting';
    const held = (this.#held = Promise.resolve().then(() => this.#reopen(SLOW_LINK_MS + 1000, ask)).finally(() => { this.#held = null; this.#sending = false; }));
    return held;
  }

  /** Ask again and wait for the answer. WHY a long wait: the other device starts the chat's program before it answers. */
  #reopen(waitMs: number, ask = true): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => { this.#onStarting = null; off(); timer.cancel(); resolve(); };
      const off = this.subscribe({ onState: (s) => { if (s !== 'connecting') done(); } });
      let timer = this.#c.clock.setTimeout(done, waitMs);
      this.#onStarting = (): void => { timer.cancel(); timer = this.#c.clock.setTimeout(done, waitMs); };
      if (ask) this.#reask();
      else {
        this.#awaitFill(SLOW_LINK_MS);
      }
    });
  }
  /** WHY held and not refused (live, a slow link): a message to a computer that is there waits for the view to catch up; it is refused only when that computer says no, or stays silent. */
  async #call(channel: string, payload: unknown): Promise<SendResult> {
    const message = isTypedMessage(channel, payload);
    if (message && (this.#state === 'connecting' || this.#state === 'host-offline') && this.#there()) await this.#hold();
    let r = await this.#once(channel, payload);
    if (message && r.state === 'not-sent' && PASSING.includes(r.reason) && this.#there()) { await this.#hold(true); r = await this.#once(channel, payload); }
    if (message && r.state === 'not-sent') this.#o.log?.('watch-not-sent', { why: r.reason });
    return r;
  }
  async #once(channel: string, payload: unknown): Promise<SendResult> {
    // the device said it could not serve the chat (its program did not start then): typing asks again, which starts it, and then the message goes
    if (this.#state === 'gone' || this.#state === 'not-hosted') {
      this.#sending = needsProgram(channel, payload);
      try { await this.#reopen(this.#waitFor(channel, payload)); } finally { this.#sending = false; }
    }
    if (this.#state !== 'live' || this.#hostEntry === null || this.#bootId === null) {
      return Promise.resolve({ state: 'not-sent', reason: this.#state === 'live' ? 'no-host' : this.#state, keepText: true });
    }
    const json = JSON.stringify(payload);
    // a call's JSON is capped on the wire (wire.ts); say so by name instead of sending something the host's link would reject as malformed
    if (json.length > 290_000) return Promise.resolve({ state: 'not-sent', reason: 'too-big', keepText: true });
    const callId = newCallId();
    return new Promise<SendResult>((resolve) => {
      const ok = this.out(K.call, { callId, version: this.version, hostEntry: this.#hostEntry as string, bootId: this.#bootId as string, afterBeat: this.#lastBeat, channel, json });
      if (!ok) { resolve({ state: 'not-sent', reason: 'host-offline', keepText: true, callId }); return; }
      const expire = (): void => this.#giveUp(callId, resolve);
      const again = (): Timer => this.#c.clock.setTimeout(expire, this.#waitFor(channel, payload));
      this.#calls.set(callId, { resolve, again, timer: again() });
    });
  }
  onResult(r: ResultBody): void {
    const c = this.#calls.get(r.callId);
    if (c) {
      this.#calls.delete(r.callId); c.timer.cancel();
      // WHY guarded: the call is already off the waiting list and its timer cancelled, so a throw here would leave the caller waiting for ever
      let result: unknown = null; let readable = true;
      if (r.ok && r.json !== undefined) { try { result = JSON.parse(r.json); } catch { readable = false; } }
      if (r.ok && readable) c.resolve({ state: 'sent', callId: r.callId, result });
      else c.resolve({ state: 'not-sent', reason: readable ? r.refusal ?? 'refused' : 'bad-answer', keepText: true, callId: r.callId });
      return;
    }
    // the late answer's own content rides along: a late "rejected" is NOT a delivery, and the listener decides from it
    if (this.#timedOut.delete(r.callId) && r.ok) { let result: unknown = null; try { result = r.json === undefined ? null : JSON.parse(r.json); } catch { result = null; } for (const l of [...this.#listeners]) l.onLateConfirm?.(r.callId, result); }
  }
}
