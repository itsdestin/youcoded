// The session router, HOST side (design 5.5). Keeps who is watching which chat, fans the chat's live events out to exactly those devices,
// and serves their typed messages and permission answers.
//
// What it is NOT: it does not replace the app's session code. It is told when a chat produces an event (`publish`), and it asks a small
// port (HostSessionPort) for the few things only the app knows (the snapshot, doing a call, who hosts what). The service wires the port to
// session-open.ts / serveRemoteChannel; tests wire it to a fake.
//
// Who can get anything:
//   - every frame has already been opened by the link: authenticated, decrypted with the SET's secret, and signature-checked against the
//     sender's roster key. A device outside the set (or removed) cannot produce one, and cannot read one.
//   - on top of that the router checks the sender is a current member (`isMember`) and has asked to watch THAT chat. Events and results go
//     out one frame per watching device (addressed `to` it), never broadcast: a member that did not ask gets nothing.
//
// Typed messages (design 5.5 "A message typed on a watcher"): a call names the host entry it was aimed at, this host process (bootId) and the
// last heartbeat the watcher heard. The host refuses a call aimed at another host entry, another boot, or more than MAX_BEAT_LAG beats old,
// and refuses a call id it has seen. WHY no id list on disk (a simplification of the design text, flagged in the report): beats restart with the
// process and every call names the process, so a replay after a restart is refused by the bootId alone; inside one run the ids of the last
// beat window are held in memory, and anything older than the window is refused by beat count regardless of id.
import { randomBytes } from 'crypto';
import { IPC } from '../../../shared/backend-contract';
import type { LinkFrame } from '../link';
import { realClock, type Timer, type WatchClock } from './clock';
import { createHash } from 'crypto';
import { clampUploadName } from '../../../shared/upload-name';
import { checkPeerCall, PeerRegistry, PUT_LIMITS, type PeerContext } from './policy';
import { isTypedMessage } from './needs-program';
import { enc, GROUP_WATCH, K, MAX_EVENT_JSON, MAX_STATUS_JSON, MAX_SNAP_CHUNKS, MIN_WATCHER_PROTO, parseBody, SNAP_CHUNK_CHARS, WATCH_PROTO, type AskBody, type CallBody, type NoBody, type PutBody, type StopBody } from './wire';

interface WatchLinkOut {
  sendLive(a: { group: string; kind: string; body: ReturnType<typeof enc>; to?: Buffer }): boolean;
}

/** What only the app knows. */
export interface HostSessionPort {
  /** The id of the `claim` entry that makes this device the chat's host, or null when this device does not host the chat. */
  hostEntryOf(version: string): string | null;
  /** Which running session serves this chat now (a new one after any restart, same id or not), or null when none runs. Absent = never changes. */
  openKeyOf?(version: string): string | null;
  /** Why the last start of this chat here failed; undefined: it did not. */
  didNotStart?(version: string): string | undefined;
  /** How many messages a person has sent in the open that is running. */
  saidOf?(version: string): number | undefined;
  /** The snapshot a watcher is filled from (the OpenReply of session-open.ts, as plain data). */
  open(version: string, wake?: boolean, old?: boolean, send?: boolean, starting?: () => void): Promise<{ ok: true; reply: unknown } | { ok: false; gone?: boolean; refused?: 'closed' | 'too-old' }>;
  /** The chat's terminal screen as drawn, or null when it has none here. `gen` only moves when the screen may have changed. Absent = no terminal is shown to others. */
  terminal?(version: string): (WatchScreen & { gen: number }) | null;
  /** Narrows that terminal for a viewer's narrow screen; answers the undo. */
  lendWidth?(version: string, cols: number): (() => void) | null;
  /** Do a channel call as `peer`. Only called after the router's own checks and the closed-schema check. */
  call(peer: PeerContext, version: string, channel: string, payload: unknown, old?: boolean, starting?: () => void): Promise<unknown>;
  /** A local note naming the device, for the host's own window (S-13). */
  note?(peer: PeerContext, version: string, what: string): void;
  /** Write a finished, checked upload on this device; answer its path. Absent = uploads are refused. Throws an error with `refusal` to name why. */
  saveUpload?(peer: PeerContext, version: string, name: string, bytes: Buffer): Promise<{ path: string }>;
}

export interface RouterOptions {
  link: WatchLinkOut;
  port: HostSessionPort;
  /** Is this device a current member of the set (known and not removed)? */
  isMember(deviceHex: string): boolean;
  nameOf?(deviceHex: string): string;
  clock?: WatchClock;
  beatMs?: number;
  bootId?: string;
  log?: (event: string, fields?: Record<string, string | number>) => void;
  /** Which ways lead to that device right now (ClientOptions.way). */
  way?: (device: string) => string;
}

/** A call may name a heartbeat at most this many beats old (design: "more than a few beats old"). */
const MAX_BEAT_LAG = 3;
/** Most permission ids kept as settled; the oldest are let go (a settled request stays settled long after anyone could answer it). */
import { TermFeed } from './term-feed';
import type { TermBody } from './wire';
import type { WatchScreen } from '../../../shared/watch-screen';
import { BEAT_MS, TYPED_LATE_BEATS } from './times';
const SETTLED_MAX = 2000;
/** The least time between two status pushes of one chat. */
const STATUS_MIN_MS = 4000;

/** The named reason a host-side check attached to its error, when it did (letters, digits and dashes only: it travels to the watcher). */
function refusalOf(e: unknown): string | null {
  const r = (e as { refusal?: unknown } | null)?.refusal;
  return typeof r === 'string' && /^[a-z0-9-]{1,40}$/.test(r) ? r : null;
}

interface Upload { from: string; version: string; name: string; of: number; total: number; sha256: string; next: number; bytes: number; parts: Buffer[]; timer: Timer | null }

export class SessionRouter {
  readonly #o: RouterOptions;
  readonly #clock: WatchClock;
  readonly bootId: string;
  readonly beatMs: number;
  /** version -> device hex -> true */
  readonly #watchers = new Map<string, Set<string>>();
  readonly #peers: PeerRegistry;
  #beat = 0;
  #timer: Timer | null = null;
  /** call id -> the beat it arrived on (kept only for the beat window). */
  readonly #seen = new Map<string, number>();
  readonly #settled = new Set<string>();
  /** Uploads being received, by `<device>/<uploadId>`. Each is held in memory only: nothing touches the disk until the whole file has arrived and matched its checksum. */
  readonly #uploads = new Map<string, Upload>();
  #snap = 0;
  /** version -> the running session its watchers were last filled from. */
  readonly #served = new Map<string, string>();
  /** version -> devices told "not running" that are filled by themselves once it runs. */
  readonly #waiting = new Map<string, Set<string>>();
  readonly #terms: TermFeed;
  /** Asks and calls now waiting on a program being started here. */
  readonly #starts = new Set<{ version: string; devices: string[] }>();
  constructor(o: RouterOptions) {
    this.#o = o;
    this.#clock = o.clock ?? realClock;
    this.bootId = o.bootId ?? randomBytes(8).toString('hex');
    this.beatMs = o.beatMs ?? BEAT_MS;
    this.#peers = new PeerRegistry(o.nameOf ?? ((d) => d.slice(0, 8)));
    this.#terms = new TermFeed({
      clock: this.#clock,
      screen: (v) => (o.port.hostEntryOf(v) ? o.port.terminal?.(v) ?? null : null),
      lend: (v, cols) => (o.port.hostEntryOf(v) ? o.port.lendWidth?.(v, cols) ?? null : null),
      send: (d, version, seq, json) => { const hostEntry = o.port.hostEntryOf(version); return !!hostEntry && json.length <= MAX_EVENT_JSON && this.send(d, K.screen, { version, hostEntry, seq, json }); },
    });
  }
  private log(e: string, f?: Record<string, string | number>): void { this.#o.log?.(e, f); }

  /** Start the heartbeat. The service calls this when the mesh starts. */
  start(): void {
    if (this.#timer) return;
    this.#timer = this.#clock.setInterval(() => this.tick(), this.beatMs);
  }
  stop(): void { this.#terms.stop(); this.#timer?.cancel(); this.#timer = null; for (const k of [...this.#uploads.keys()]) this.dropUpload(k); }

  /** One beat to every device watching anything. Public so a test drives time by hand. */
  tick(): void {
    this.#beat++;
    for (const s of this.#starts) for (const d of s.devices) this.send(d, K.no, { version: s.version, reason: 'starting' } satisfies NoBody);
    // forget call ids older than the window: they are refused by beat count from here on
    for (const [id, b] of this.#seen) if (this.#beat - b > TYPED_LATE_BEATS + 1) this.#seen.delete(id);
    // a status that had to wait its turn goes out now that the turn has come
    for (const [v, s] of this.#status) if (s.held !== null && this.#clock.now() - s.sentAt >= STATUS_MIN_MS) { const held = s.held; s.held = null; try { this.pushStatus(v, JSON.parse(held)); } catch { this.log('status-bad-json'); } }
    for (const v of new Set([...this.#served.keys(), ...this.#waiting.keys()])) this.followChat(v);
    const devices = new Set<string>();
    for (const set of this.#watchers.values()) for (const d of set) devices.add(d);
    for (const d of devices) this.send(d, K.beat, { n: this.#beat, bootId: this.bootId });
  }

  /** The newest numbers sent for each chat, and when: a status goes out only when it CHANGED and at most once every STATUS_MIN_MS, and a device that starts watching is given the latest at once. */
  readonly #status = new Map<string, { json: string; sentAt: number; held: string | null }>();
  /** Destin, watching deck W-13: full parity. The running device's own numbers for a chat, sent to the devices watching it. Bounded: same text is not resent, and at most one per STATUS_MIN_MS per chat (the newest waits its turn). */
  pushStatus(version: string, payload: unknown): void {
    const set = this.#watchers.get(version); const hostEntry = this.#o.port.hostEntryOf(version);
    if (!set || set.size === 0 || !hostEntry) return;
    const json = JSON.stringify(payload ?? null);
    if (json.length > MAX_STATUS_JSON) { this.log('status-too-big'); return; }
    const last = this.#status.get(version);
    const now = this.#clock.now();
    if (last && last.json === json) return;
    if (last && now - last.sentAt < STATUS_MIN_MS) { last.held = json; return; }
    this.#status.set(version, { json, sentAt: now, held: null });
    for (const d of set) this.send(d, K.status, { version, hostEntry, json });
  }
  /** The newest numbers pushed (or waiting to be) for a chat, or null. */
  lastStatus(version: string): Record<string, unknown> | null {
    const l = this.#status.get(version); if (!l) return null;
    try { const v = JSON.parse(l.held ?? l.json); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
  }
  /** Every version that has at least one device watching it. */
  watchedVersions(): string[] { return [...this.#watchers].filter(([, set]) => set.size > 0).map(([v]) => v); }
  watchersOf(version: string): string[] { return [...(this.#watchers.get(version) ?? [])]; }
  /** version -> the number of the chat's latest line. */
  readonly #at = new Map<string, number>();
  readonly #ways = new Map<string, string>();
  /** The other half of the watcher's rule (proxy.ts wayChanged): a line sent from HERE into a connection that was gone is not repeated, and the watcher may
   *  never know it lost anything. So each affected watcher is told where the chat stands, and one that is behind asks again. */
  wayChanged(all = false): void {
    for (const [version, set] of this.#watchers) {
      const hostEntry = this.#o.port.hostEntryOf(version); const n = this.#at.get(version);
      if (hostEntry === null || n === undefined) continue;
      // (type '' is that note and no event)
      for (const d of set) if (all || this.#o.way?.(d) !== this.#ways.get(d)) this.send(d, K.live, { version, hostEntry, n, type: '', json: '' });
    }
    for (const set of this.#watchers.values()) for (const d of set) this.#ways.set(d, this.#o.way?.(d) ?? '');
  }
  /** The host stopped hosting this chat, or a device was removed: those watchers are dropped (and told, when the chat moved). */
  dropDevice(deviceHex: string): void { this.#terms.forgetDevice(deviceHex); for (const set of [...this.#watchers.values(), ...this.#waiting.values()]) set.delete(deviceHex); for (const [k, u] of this.#uploads) if (u.from === deviceHex) this.dropUpload(k); }
  private dropUpload(key: string): void { this.#uploads.get(key)?.timer?.cancel(); this.#uploads.delete(key); }
  /** A person closed this chat and no program of it is left: every view of it is told, so its tab closes. */
  sayClosed(isThisChat: (version: string) => boolean): void {
    for (const version of new Set([...this.#watchers.keys(), ...this.#waiting.keys()])) {
      if (!isThisChat(version)) continue;
      for (const d of new Set([...(this.#watchers.get(version) ?? []), ...(this.#waiting.get(version) ?? [])])) this.send(d, K.no, { version, reason: 'closed' } satisfies NoBody);
      this.#watchers.delete(version); this.#waiting.delete(version); this.#served.delete(version); this.#crashed.delete(version);
    }
  }
  chatMoved(version: string): void {
    this.#crashed.delete(version);
    this.#served.delete(version); this.#waiting.delete(version);
    const set = this.#watchers.get(version);
    if (!set) return;
    for (const d of set) this.send(d, K.no, { version, reason: 'not-hosted' } satisfies NoBody);
    this.#terms.forgetChat(version);
    this.#watchers.delete(version);
    // Destin, watching deck W-13: full parity. The numbers sent for a chat belong to that chat's entry; once it moves or ends they are forgotten, so an old push can never be sent under a new entry.
    this.#status.delete(version);
    for (const [k, u] of this.#uploads) if (u.version === version) this.dropUpload(k);
  }

  /** The crash of a chat's program, kept for a device that asks again while nothing has started it. */
  readonly #crashed = new Map<string, { type: string; payload: unknown }>();
  /** What the app says about a chat AFTER its program is gone (the end itself, the waiting messages it left). Outside the numbered stream (`n: 0`): the session's record is gone, so there is no number. */
  afterExit(version: string, push: { type: string; payload: unknown }, devices?: string[]): void {
    const set = this.#watchers.get(version);
    const hostEntry = this.#o.port.hostEntryOf(version);
    if (push.type === IPC.SESSION_DESTROYED) {
      if ((push.payload as { exitCode?: number }).exitCode) this.#crashed.set(version, push); else this.#crashed.delete(version);
    }
    if (!hostEntry) return;
    const json = JSON.stringify(push.payload ?? null);
    if (json.length > MAX_EVENT_JSON) { this.log('live-event-too-big', { n: 0 }); return; }
    for (const d of devices ?? set ?? []) this.send(d, K.live, { version, hostEntry, n: 0, type: push.type, json });
  }

  private send(deviceHex: string, kind: string, body: Parameters<typeof enc>[0]): boolean {
    return this.#o.link.sendLive({ group: GROUP_WATCH, kind, body: enc(body), to: Buffer.from(deviceHex, 'hex') });
  }

  /** The chat produced a live event (`seq` is the session record's own number for it). Goes to each watching device, nobody else. An event too big for a live frame is
   *  not sent: the next one shows the watcher a gap and it asks for a fresh snapshot, which is the design's rule for any gap. */
  publish(version: string, seq: number, push: { type: string; payload: unknown }): void {
    this.#at.set(version, seq);
    const set = this.#watchers.get(version);
    const hostEntry = this.#o.port.hostEntryOf(version);
    // (an event of a session the watchers were not filled from: they get a fresh fill, which holds it)
    if (this.followChat(version)) return;
    if (!set || set.size === 0 || !hostEntry) return;
    const json = JSON.stringify(push.payload ?? null);
    if (json.length > MAX_EVENT_JSON) { this.log('live-event-too-big', { n: seq }); return; }
    const said = this.#o.port.saidOf?.(version);
    for (const d of set) this.send(d, K.live, { version, hostEntry, n: seq, type: push.type, json, ...(said === undefined ? {} : { said }) });
  }

  /** Link frames of the watching kinds come here (the service calls this from its onFrame for group "live"). Returns false for a kind that is not ours. */
  async onFrame(f: LinkFrame): Promise<boolean> {
    const kind = f.header.kind;
    if (kind !== K.ask && kind !== K.stop && kind !== K.call && kind !== K.put && kind !== K.term) return false;
    const from = f.header.from.toString('hex');
    // a verified signature is not membership: a removed device's old key still verifies until the roster says otherwise
    if (!this.#o.isMember(from)) { this.log('refused-non-member', { kind }); return true; }
    const body = parseBody(kind, f.body);
    if (kind === K.ask) await this.onAsk(from, body as AskBody);
    else if (kind === K.term) { const t = body as TermBody; if (this.#watchers.get(t.version)?.has(from)) this.#terms.hear(from, t.version, t.on, t.ack, t.full, t.cols); }
    else if (kind === K.stop) { this.#terms.hear(from, (body as StopBody).version, false, 0, false); const set = this.#watchers.get((body as StopBody).version); set?.delete(from); this.#waiting.get((body as StopBody).version)?.delete(from); if (set && set.size === 0) this.#status.delete((body as StopBody).version); }
    else if (kind === K.put) await this.onPut(from, body as PutBody);
    else await this.onCall(from, body as CallBody);
    return true;
  }

  /** Devices whose build is from before "only a person starts a chat" (wire.ts protocol 3): their asks never start one, and they are told to update instead of being left with "not sent". */
  readonly #old = new Set<string>();
  /**
   * A watch follows the CHAT, not one running session: when the chat runs as another session than its watchers were filled from (the program died
   * and something started it again, a restart by a message or a setting), they are all filled again, unasked. True when that was started.
   */
  private followChat(version: string): boolean {
    if (!this.#served.has(version) && !this.#waiting.get(version)?.size) return false; // nobody to fill again: the port is not asked (this runs on every event)
    const now = this.#o.port.openKeyOf?.(version);
    if (!now || !this.#o.port.hostEntryOf(version)) return false;
    const set = this.#watchers.get(version) ?? new Set<string>();
    const back = this.#waiting.get(version);
    if (!back?.size && (!set.size || this.#served.get(version) === now)) return false;
    this.#waiting.delete(version);
    for (const d of back ?? []) set.add(d);
    if (!set.size) return false;
    this.#watchers.set(version, set);
    this.#served.set(version, now);
    void this.fill(version, [...set]).catch(() => { this.log('refill-failed'); this.#served.set(version, ''); });
    return true;
  }

  /** WHY said again every beat while it lasts: a watcher gives each saying only its ordinary wait, so a computer that goes silent mid-start is given up on as soon as any silent one. */
  private starting(version: string, devices: string[]): { say: () => void; end: () => void } {
    const s = { version, devices };
    return {
      say: () => { this.#starts.add(s); for (const d of devices) this.send(d, K.no, { version, reason: 'starting' } satisfies NoBody); },
      end: () => { this.#starts.delete(s); },
    };
  }

  private async onAsk(from: string, a: AskBody): Promise<void> {
    const no = (reason: NoBody['reason'], extra: Partial<NoBody> = {}): void => { this.send(from, K.no, { version: a.version, reason, ...extra }); };
    const hostEntry = this.#o.port.hostEntryOf(a.version);
    // WHY logged (live run: a typed message went unanswered and this device's log showed nothing at all): an ask a person caused, and every refusal, leave a line
    if (a.wake || a.send) this.log('watch-ask', { version: a.version.slice(0, 8), act: a.send ? 'message' : 'open', hosted: hostEntry ? 'yes' : 'no' });
    if (!hostEntry) return no('not-hosted');
    // version fallback (5.5): a watcher too old for this host's live protocol is told so and shows the durable copy only
    if (a.proto < MIN_WATCHER_PROTO) return no('too-old', { hostProto: WATCH_PROTO, minProto: MIN_WATCHER_PROTO });
    // join BEFORE the snapshot is read: events during the read are sent and the watcher drops those the snapshot already holds (numbers), so no gap and no double
    let set = this.#watchers.get(a.version);
    if (!set) this.#watchers.set(a.version, (set = new Set()));
    set.add(from);
    if (this.#o.way) this.#ways.set(from, this.#o.way(from));
    if (a.proto < 3) this.#old.add(from); else this.#old.delete(from);
    await this.fill(a.version, [from], a.wake, a.send);
  }

  /** A start of this chat just failed here: tell whoever is watching it or waiting for it (a later asker is told by its own answer). */
  notStarted(version: string): void {
    const didNotStart = this.#o.port.didNotStart?.(version);
    if (!didNotStart) return;
    for (const d of new Set([...(this.#watchers.get(version) ?? []), ...(this.#waiting.get(version) ?? [])])) this.send(d, K.no, { version, reason: 'gone', didNotStart } satisfies NoBody);
  }

  /** Read the chat once and fill each of `devices` from it. */
  private async fill(version: string, devices: string[], wake?: boolean, send?: boolean): Promise<void> {
    // (read BEFORE the snapshot: a restart during the read is then seen as a change and filled again)
    const before = this.#o.port.openKeyOf?.(version) ?? '';
    const start = this.starting(version, devices);
    const opened = await this.#o.port.open(version, wake, devices.length === 1 && this.#old.has(devices[0]), send, start.say).finally(start.end);
    const set = this.#watchers.get(version);
    // WHY read when sent, not before the open: the start may fail while the open waits for it
    const no = (reason: NoBody['reason']): void => { const didNotStart = reason === 'gone' ? this.#o.port.didNotStart?.(version) : undefined; for (const d of devices) { set?.delete(d); this.send(d, K.no, { version, reason, ...(didNotStart ? { didNotStart } : {}) } satisfies NoBody); }
      const crash = reason === 'gone' ? this.#crashed.get(version) : undefined; if (crash) this.afterExit(version, crash, devices); };
    const hostEntry = this.#o.port.hostEntryOf(version);
    if (!hostEntry) return no('not-hosted');
    if (!opened.ok) {
      this.log('watch-refused', { version: version.slice(0, 8), why: opened.refused ?? 'gone' });
      // (a view of something closed is not waited for: its tab closes)
      if (opened.refused) return no(opened.refused);
      let w = this.#waiting.get(version);
      if (!w) this.#waiting.set(version, (w = new Set()));
      for (const d of devices) w.add(d);
      this.#served.delete(version);
      return no('gone');
    }
    const json = JSON.stringify(opened.reply);
    const chunks = Math.max(1, Math.ceil(json.length / SNAP_CHUNK_CHARS));
    if (chunks > MAX_SNAP_CHUNKS) return no('too-big');
    // (the open may have started the chat: the session it started is the one served)
    this.#served.set(version, before || (this.#o.port.openKeyOf?.(version) ?? ''));
    this.#crashed.delete(version);
    const snapId = `${this.bootId}-${++this.#snap}`;
    const have = this.#status.get(version);
    for (const d of devices) {
      this.send(d, K.ok, { version, hostEntry, proto: WATCH_PROTO, bootId: this.bootId, beat: this.#beat, beatMs: this.beatMs, snapId, chunks });
      for (let i = 0; i < chunks; i++) this.send(d, K.snap, { version, snapId, index: i, of: chunks, json: json.slice(i * SNAP_CHUNK_CHARS, (i + 1) * SNAP_CHUNK_CHARS) });
      // (the latest numbers follow the snapshot)
      if (have) this.send(d, K.status, { version, hostEntry, json: have.json });
    }
  }

  private async onCall(from: string, c: CallBody): Promise<void> {
    const refuse = (refusal: string): void => { this.log('call-refused', { channel: c.channel, why: refusal }); this.send(from, K.result, { callId: c.callId, ok: false, refusal }); };
    // a peer may only call for a chat it has open (S-9)
    if (!this.#watchers.get(c.version)?.has(from)) return refuse('not-watching');
    // aimed at the current host entry of THIS process, and a recent heartbeat
    if (this.#o.port.hostEntryOf(c.version) !== c.hostEntry) return refuse('host-changed');
    if (c.bootId !== this.bootId) return refuse('host-restarted');
    let asked: unknown;
    try { asked = JSON.parse(c.json); } catch { asked = null; } // benign: not readable is not a typed message, and is refused by name below
    if (c.afterBeat > this.#beat || this.#beat - c.afterBeat > (isTypedMessage(c.channel, asked) ? TYPED_LATE_BEATS : MAX_BEAT_LAG)) return refuse('stale');
    if (this.#seen.has(c.callId)) return refuse('repeat');
    this.#seen.set(c.callId, this.#beat);
    let payload: unknown;
    try { payload = JSON.parse(c.json); } catch { this.log('call-bad-json'); return refuse('bad-request'); } // (hostile or broken peer text: named in the log and refused)
    const verdict = checkPeerCall(c.channel, payload);
    if (!verdict.ok) return refuse(verdict.refusal);
    const peer = this.#peers.context(from);
    // WHY no typing switch (owner decision, design 2.1): every current member of the set that is watching a chat may type into it and stop a reply, as if it ran there.
    if (c.channel === 'permission:respond') {
      // first answer wins; later answerers are told it is settled (design 5.5 "Permission prompts")
      const id = (verdict.payload as { requestId: string }).requestId;
      if (this.#settled.has(id)) return refuse('settled');
      this.#settled.add(id);
      if (this.#settled.size > SETTLED_MAX) this.#settled.delete(this.#settled.values().next().value as string);
    }
    this.#o.port.note?.(peer, c.version, c.channel);
    const start = this.starting(c.version, [from]);
    try {
      const result = await this.#o.port.call(peer, c.version, c.channel, verdict.payload, this.#old.has(from), start.say).finally(start.end);
      this.send(from, K.result, { callId: c.callId, ok: true, json: JSON.stringify(result ?? null) });
    } catch (e) {
      // the host's own handler failed: say that it did, never what is inside (no invented cause)
      this.log('call-failed', { channel: c.channel });
      const why = refusalOf(e);
      if (why === 'closed' || why === 'too-old') { this.#watchers.get(c.version)?.delete(from); this.send(from, K.no, { version: c.version, reason: why } satisfies NoBody); }
      // a host check that has its own name (an attachment outside the allowed folders) is passed on by that name; anything else stays the general word
      refuse(refusalOf(e) ?? 'host-error');
    }
  }

  /** One piece of an upload (Destin, watching deck W-13, 2026-12-07: full parity). Every piece is checked like a call (member, watching THIS chat, current host entry and process, recent beat, a piece id
   *  never seen twice); pieces must arrive in order; the file is assembled in memory with its size and checksum checked, and only then does the app write it. A partial or failed upload writes nothing. */
  private async onPut(from: string, b: PutBody): Promise<void> {
    const id = `${b.uploadId}:${b.index}`;
    const key = `${from}/${b.uploadId}`;
    const answer = (refusal?: string, json?: unknown): void => { this.send(from, K.result, refusal ? { callId: id, ok: false, refusal } : { callId: id, ok: true, ...(json === undefined ? {} : { json: JSON.stringify(json) }) }); };
    const fail = (refusal: string): void => { this.dropUpload(key); answer(refusal); };
    if (!this.#watchers.get(b.version)?.has(from)) return fail('not-watching');
    if (this.#o.port.hostEntryOf(b.version) !== b.hostEntry) return fail('host-changed');
    if (b.bootId !== this.bootId) return fail('host-restarted');
    // (a file is part of the message it is attached to, and one that arrives late does nothing by itself)
    if (b.afterBeat > this.#beat || this.#beat - b.afterBeat > TYPED_LATE_BEATS) return fail('stale');
    const seenKey = `put:${key}:${b.index}`;
    // WHY answered, not failed: a duplicated piece (the link delivering twice) must not destroy an honest upload that is part-way; it is told 'repeat' and the upload carries on
    if (this.#seen.has(seenKey)) return answer('repeat');
    this.#seen.set(seenKey, this.#beat);
    if (!this.#o.port.saveUpload) return fail('not-for-peers');
    let u = this.#uploads.get(key);
    if (!u) {
      if (b.index !== 0) return fail('out-of-order');
      const mine = [...this.#uploads.values()].filter((x) => x.from === from).length;
      if (mine >= PUT_LIMITS.maxPerPeer) return fail('too-many-uploads');
      const chunks = Math.ceil(b.total / PUT_LIMITS.chunkBytes);
      if (b.total < 1 || b.total > PUT_LIMITS.maxBytes || b.of !== chunks) return fail('too-big');
      // an overall ceiling on what uploads in progress may hold (each is reserved at its declared size)
      let held = 0; for (const x of this.#uploads.values()) held += x.total;
      if (held + b.total > PUT_LIMITS.maxHeldBytes) return fail('busy');
      u = { from, version: b.version, name: b.name, of: b.of, total: b.total, sha256: b.sha256, next: 0, bytes: 0, parts: [], timer: null };
      this.#uploads.set(key, u);
    }
    // every piece must describe the same file as the first, and be the next one in order
    if (b.index !== u.next || b.of !== u.of || b.total !== u.total || b.sha256 !== u.sha256 || b.version !== u.version) return fail('out-of-order');
    const buf = Buffer.from(b.data, 'base64');
    u.bytes += buf.length;
    if (buf.length > PUT_LIMITS.chunkBytes || u.bytes > u.total) return fail('too-big');
    u.parts.push(buf); u.next++;
    // WHY an idle timer renewed by each piece: a watcher that goes away mid-upload must not leave up to 25 MB held for ever
    u.timer?.cancel();
    u.timer = this.#clock.setTimeout(() => { this.log('upload-idle'); this.dropUpload(key); }, PUT_LIMITS.idleMs);
    if (u.next < u.of) return answer();
    this.dropUpload(key);
    const bytes = Buffer.concat(u.parts);
    if (bytes.length !== u.total || createHash('sha256').update(bytes).digest('hex') !== u.sha256) return answer('checksum');
    try {
      const saved = await this.#o.port.saveUpload(this.#peers.context(from), b.version, clampUploadName(u.name), bytes);
      this.#o.port.note?.(this.#peers.context(from), b.version, 'attachment');
      answer(undefined, { path: saved.path });
    } catch (e) { this.log('upload-failed'); answer(refusalOf(e) ?? 'host-error'); }
  }
}
