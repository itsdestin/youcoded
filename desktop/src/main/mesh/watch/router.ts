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
import type { LinkFrame } from '../link';
import { realClock, type Timer, type WatchClock } from './clock';
import { checkPeerCall, PeerRegistry, type PeerContext } from './policy';
import { enc, GROUP_WATCH, K, MAX_EVENT_JSON, MAX_SNAP_CHUNKS, MIN_WATCHER_PROTO, parseBody, SNAP_CHUNK_CHARS, WATCH_PROTO, type AskBody, type CallBody, type NoBody, type StopBody } from './wire';

export interface WatchLinkOut {
  sendLive(a: { group: string; kind: string; body: ReturnType<typeof enc>; to?: Buffer }): boolean;
}

/** What only the app knows. */
export interface HostSessionPort {
  /** The id of the `claim` entry that makes this device the chat's host, or null when this device does not host the chat. */
  hostEntryOf(version: string): string | null;
  /** The snapshot a watcher is filled from (the OpenReply of session-open.ts, as plain data). */
  open(version: string): Promise<{ ok: true; reply: unknown } | { ok: false; gone?: boolean }>;
  /** Do a channel call as `peer`. Only called after the router's own checks and the closed-schema check. */
  call(peer: PeerContext, version: string, channel: string, payload: unknown): Promise<unknown>;
  /** The host's "let my other devices type into this chat" switch, and the bypass-mode rule (S-6): false means typing is refused. */
  peerMayType(version: string): boolean;
  /** A local note naming the device, for the host's own window (S-13). */
  note?(peer: PeerContext, version: string, what: string): void;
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
}

/** A call may name a heartbeat at most this many beats old (design: "more than a few beats old"). */
export const MAX_BEAT_LAG = 3;
/** Most permission ids kept as settled; the oldest are let go (a settled request stays settled long after anyone could answer it). */
const SETTLED_MAX = 2000;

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
  #snap = 0;
  constructor(o: RouterOptions) {
    this.#o = o;
    this.#clock = o.clock ?? realClock;
    this.bootId = o.bootId ?? randomBytes(8).toString('hex');
    this.beatMs = o.beatMs ?? 2000;
    this.#peers = new PeerRegistry(o.nameOf ?? ((d) => d.slice(0, 8)));
  }
  private log(e: string, f?: Record<string, string | number>): void { this.#o.log?.(e, f); }

  /** Start the heartbeat. The service calls this when the mesh starts. */
  start(): void {
    if (this.#timer) return;
    this.#timer = this.#clock.setInterval(() => this.tick(), this.beatMs);
  }
  stop(): void { this.#timer?.cancel(); this.#timer = null; }

  /** One beat to every device watching anything. Public so a test drives time by hand. */
  tick(): void {
    this.#beat++;
    // forget call ids older than the window: they are refused by beat count from here on
    for (const [id, b] of this.#seen) if (this.#beat - b > MAX_BEAT_LAG + 1) this.#seen.delete(id);
    const devices = new Set<string>();
    for (const set of this.#watchers.values()) for (const d of set) devices.add(d);
    for (const d of devices) this.send(d, K.beat, { n: this.#beat, bootId: this.bootId });
  }

  watchersOf(version: string): string[] { return [...(this.#watchers.get(version) ?? [])]; }
  /** The host stopped hosting this chat, or a device was removed: those watchers are dropped (and told, when the chat moved). */
  dropDevice(deviceHex: string): void { for (const set of this.#watchers.values()) set.delete(deviceHex); }
  chatMoved(version: string): void {
    const set = this.#watchers.get(version);
    if (!set) return;
    for (const d of set) this.send(d, K.no, { version, reason: 'not-hosted' } satisfies NoBody);
    this.#watchers.delete(version);
  }

  private send(deviceHex: string, kind: string, body: Parameters<typeof enc>[0]): boolean {
    return this.#o.link.sendLive({ group: GROUP_WATCH, kind, body: enc(body), to: Buffer.from(deviceHex, 'hex') });
  }

  /** The chat produced a live event (`seq` is the session record's own number for it). Goes to each watching device, nobody else. An event too big for a live frame is
   *  not sent: the next one shows the watcher a gap and it asks for a fresh snapshot, which is the design's rule for any gap. */
  publish(version: string, seq: number, push: { type: string; payload: unknown }): void {
    const set = this.#watchers.get(version);
    const hostEntry = this.#o.port.hostEntryOf(version);
    if (!set || set.size === 0 || !hostEntry) return;
    const json = JSON.stringify(push.payload ?? null);
    if (json.length > MAX_EVENT_JSON) { this.log('live-event-too-big', { n: seq }); return; }
    for (const d of set) this.send(d, K.live, { version, hostEntry, n: seq, type: push.type, json });
  }

  /** Link frames of the watching kinds come here (the service calls this from its onFrame for group "live"). Returns false for a kind that is not ours. */
  async onFrame(f: LinkFrame): Promise<boolean> {
    const kind = f.header.kind;
    if (kind !== K.ask && kind !== K.stop && kind !== K.call) return false;
    const from = f.header.from.toString('hex');
    // a verified signature is not membership: a removed device's old key still verifies until the roster says otherwise
    if (!this.#o.isMember(from)) { this.log('refused-non-member', { kind }); return true; }
    const body = parseBody(kind, f.body);
    if (kind === K.ask) await this.onAsk(from, body as AskBody);
    else if (kind === K.stop) this.#watchers.get((body as StopBody).version)?.delete(from);
    else await this.onCall(from, body as CallBody);
    return true;
  }

  private async onAsk(from: string, a: AskBody): Promise<void> {
    const no = (reason: NoBody['reason'], extra: Partial<NoBody> = {}): void => { this.send(from, K.no, { version: a.version, reason, ...extra }); };
    const hostEntry = this.#o.port.hostEntryOf(a.version);
    if (!hostEntry) return no('not-hosted');
    // version fallback (5.5): a watcher too old for this host's live protocol is told so and shows the durable copy only
    if (a.proto < MIN_WATCHER_PROTO) return no('too-old', { hostProto: WATCH_PROTO, minProto: MIN_WATCHER_PROTO });
    // join BEFORE the snapshot is read: events during the read are sent and the watcher drops those the snapshot already holds (numbers), so no gap and no double
    let set = this.#watchers.get(a.version);
    if (!set) this.#watchers.set(a.version, (set = new Set()));
    set.add(from);
    const opened = await this.#o.port.open(a.version);
    if (!opened.ok) { set.delete(from); return no('gone'); }
    const json = JSON.stringify(opened.reply);
    const chunks = Math.max(1, Math.ceil(json.length / SNAP_CHUNK_CHARS));
    if (chunks > MAX_SNAP_CHUNKS) { set.delete(from); return no('too-big'); }
    const snapId = `${this.bootId}-${++this.#snap}`;
    this.send(from, K.ok, { version: a.version, hostEntry, proto: WATCH_PROTO, bootId: this.bootId, beat: this.#beat, beatMs: this.beatMs, snapId, chunks });
    for (let i = 0; i < chunks; i++) this.send(from, K.snap, { version: a.version, snapId, index: i, of: chunks, json: json.slice(i * SNAP_CHUNK_CHARS, (i + 1) * SNAP_CHUNK_CHARS) });
  }

  private async onCall(from: string, c: CallBody): Promise<void> {
    const refuse = (refusal: string): void => { this.send(from, K.result, { callId: c.callId, ok: false, refusal }); };
    // a peer may only call for a chat it has open (S-9)
    if (!this.#watchers.get(c.version)?.has(from)) return refuse('not-watching');
    // aimed at the current host entry of THIS process, and a recent heartbeat
    if (this.#o.port.hostEntryOf(c.version) !== c.hostEntry) return refuse('host-changed');
    if (c.bootId !== this.bootId) return refuse('host-restarted');
    if (c.afterBeat > this.#beat || this.#beat - c.afterBeat > MAX_BEAT_LAG) return refuse('stale');
    if (this.#seen.has(c.callId)) return refuse('repeat');
    this.#seen.set(c.callId, this.#beat);
    let payload: unknown;
    try { payload = JSON.parse(c.json); } catch { this.log('call-bad-json'); return refuse('bad-request'); } // (hostile or broken peer text: named in the log and refused)
    const verdict = checkPeerCall(c.channel, payload);
    if (!verdict.ok) return refuse(verdict.refusal);
    const peer = this.#peers.context(from);
    if (c.channel === 'session:claude-control' && (verdict.payload as { kind: string }).kind === 'send-text' && !this.#o.port.peerMayType(c.version)) return refuse('typing-not-allowed');
    if (c.channel === 'permission:respond') {
      // first answer wins; later answerers are told it is settled (design 5.5 "Permission prompts")
      const id = (verdict.payload as { requestId: string }).requestId;
      if (this.#settled.has(id)) return refuse('settled');
      this.#settled.add(id);
      if (this.#settled.size > SETTLED_MAX) this.#settled.delete(this.#settled.values().next().value as string);
    }
    this.#o.port.note?.(peer, c.version, c.channel);
    try {
      const result = await this.#o.port.call(peer, c.version, c.channel, verdict.payload);
      this.send(from, K.result, { callId: c.callId, ok: true, json: JSON.stringify(result ?? null) });
    } catch {
      // the host's own handler failed: say that it did, never what is inside (no invented cause)
      this.log('call-failed', { channel: c.channel });
      refuse('host-error');
    }
  }
}
