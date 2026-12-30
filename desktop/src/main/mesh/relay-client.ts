// Relay client: one WebSocket to the Mesh relay, speaking shared/mesh-protocol.ts (the Worker's wire types).
//
// WHAT IT DOES: dial `<relay>/mesh/relay/<room>?v=1`, answer the relay's challenge with a signature (the key never
// leaves the device), keep the connection alive, reconnect with exponential backoff and jitter, and offer promise
// based send/ack/fetch calls. It never reads frame contents: a frame is opaque bytes here (link.ts seals and opens).
//
// DECISIONS
//  * Version refusal (close 4005 or a `version-refused` message) STOPS reconnecting and says so: retrying an
//    update-needed refusal would only hammer the relay (design 5.11, threat model L-8).
//  * Removal (close 4003) and set erasure (4004) also stop for good; the caller decides what the user sees. EXCEPT a 4003 for a device the caller's own
//    roster still lists (rosterListsMe): that is a loud 'refused-while-listed' and the client keeps retrying with backoff (review S4).
//  * Any other close, including a failed sign-in (a device the relay has not heard of yet, for example one that
//    was just paired), retries with backoff. Equal jitter: half the delay is fixed, half random, so a crowd of
//    devices after a relay restart does not reconnect in lockstep and no device waits near zero.
//  * The relay's per-sender numbering needs n >= 1 and strictly rising per (device, session); callers pass the
//    sealed frame counter + 1 (link.ts).
//  * LOGGING: only event names, close codes and an 8-character room prefix. Never frame bytes, keys, signatures,
//    full ids or the pairing code (pinned by relay-client.test.ts and the folder-wide no-secret-logging test).
import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { answerRelayChallenge, relayCreateHeader, relayMemberHeader } from './crypto/relay-auth';
import { isTrialRelay } from './relay-url';
import type { DeviceIdentity } from './crypto/identity';
import {
  CLOSE_AUTH_FAILED, CLOSE_DEVICE_REMOVED, CLOSE_SET_ERASED, CLOSE_VERSION_REFUSED, FETCH_PAGE_BYTES, MAX_FRAME_BYTES, MAX_MESSAGE_BYTES, MESH_PROTOCOL_VERSION,
  packMessage, unpackMessage, type MeshServerMessage,
} from '../../shared/mesh-protocol';

// WHY THESE CEILINGS (review finding 8): the real relay never sends more than FETCH_PAGE_BYTES of frames for one fetch, in frames of
// at most MAX_FRAME_BYTES. A hostile one (or a network attacker on a plain ws:// link) buffered 1.75 GB in this client with 100 junk
// frames. The client now holds the line itself: anything past the honest relay's own limits (plus a little slack) ends the request.
/** Frames one fetch reply may carry. FETCH_PAGE_BYTES / the smallest real frame (~200 bytes) is about 21,000; this is the same order. */
export const MAX_FETCH_FRAMES = 25_000;
const MAX_FETCH_BYTES = FETCH_PAGE_BYTES + MAX_FRAME_BYTES; // one page, plus the one frame the relay may overshoot it by
/** A connection that stays ready this long counts as healthy: only then does the reconnect delay start over (review 15). */
const STABLE_READY_MS = 10_000;

/** ws:// is allowed only to this machine (and to a trial build's relay, relay-url.ts). WHY: a plain link lets anyone on the path read the relay's public metadata and inject frames. */
export function assertSafeRelayUrl(url: string): void {
  const u = new URL(url);
  if (u.protocol === 'wss:') return;
  if (u.protocol === 'ws:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]' || u.hostname === '::1')) return;
  if (isTrialRelay(url)) return;
  throw new Error('insecure-relay-url');
}

export type RelayState = 'idle' | 'connecting' | 'authenticating' | 'ready' | 'backoff' | 'stopped' | 'refused-version' | 'removed' | 'erased';
// ('refused-while-listed' is an EVENT, not a state: the client goes on to 'backoff' and retries.)
type LogFields = Record<string, string | number | boolean>;

export interface RelayClientOptions {
  /** Called for every message written to the socket (a ping included): the one place the send budget learns what the relay counts. */
  onWrite?: () => void;
  /** `ws://127.0.0.1:1234` or `wss://host` (no path). The host (with port) is what the signed challenge names. */
  url: string;
  setId: Buffer;
  identity: DeviceIdentity;
  /** First device of a new set only: the connection carries its proof, and the sign-in its public key, so the relay can create the room. */
  createSet?: boolean;
  log?: (event: string, fields?: LogFields) => void;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** 0..1; injected so tests are deterministic. */
  random?: () => number;
  requestTimeoutMs?: number;
  keepaliveMs?: number;
  /** TEST SEAM: how long a connection must stay ready before the reconnect delay starts over. */
  stableReadyMs?: number;
  /** True while this device's OWN verified roster still lists it as a member. WHY (white-hat review S4): the relay's "removed" close rests on a statement the
   *  relay cannot check against the roster, so another member (or a hostile relay) could silence a listed device for good. With this given, a close 4003 for
   *  a listed device is a loud, named, retried refusal, never a final "removed". Omitted: the old behaviour (4003 is final). */
  rosterListsMe?: () => boolean;
  /** True while this device holds a removal only as a CHECKED STATEMENT (never a removal in its own log): the relay might be lying or honest again later, so it keeps asking, slowly, instead of going quiet for good. */
  keepTryingWhenRemoved?: () => boolean;
  /** How long that slow wait is (default 5 minutes). */
  removedRetryMs?: number;
  /** TEST SEAM: dial with another protocol version to prove the refusal path. */
  protocolVersion?: number;
}

export interface HoldArgs { group: string; session: string; n: number; frame: Uint8Array; line?: boolean; /** a stored project change (the server's files class) */ files?: boolean }
export type HoldResult = { op: 'stored'; seq: number; fill: string } | { op: 'duplicate' } | { op: 'over-limit'; why: string } | { op: 'refused'; reason: string };
/** `writer`: the device the RELAY says wrote the frame (stamped from the writer's authenticated connection), or null (old relay / old row). Never taken from the frame itself. */
export interface FetchedFrame { seq: number; bytes: Buffer; writer?: string | null }
export interface FetchResult { frames: FetchedFrame[]; more: boolean; last?: number; gap?: { through: number }; empty?: boolean; had?: number; busy?: boolean }

interface Pending { resolve: (m: { header: Record<string, unknown>; payload: Uint8Array }) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; frames?: FetchedFrame[]; bytes?: number }

const toArrayBuffer = (b: Buffer): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

export class RelayClient extends EventEmitter {
  #state: RelayState = 'idle';
  #ws: WebSocket | null = null;
  #attempt = 0;
  #timer: NodeJS.Timeout | null = null;
  #keepalive: NodeJS.Timeout | null = null;
  #lastRx = 0;
  #seq = 0;
  #pending = new Map<string, Pending>();
  readonly #room: string;
  readonly #host: string;
  readonly #o: RelayClientOptions;
  /** Connect again right now instead of waiting out the back-off (a device that wants to find out at once whether it was removed). */
  retryNow(): void {
    if (this.#state !== 'backoff') return;
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
    this.connect();
  }
  /**
   * After a sleep the socket is often dead and still says "ready": drop it and dial now. Without `woke` (the system did not say so) only a socket
   * silent for longer than the pings allow is dropped. A back-off is cut short either way.
   */
  revive(woke = false): void {
    const silent = this.#state === 'ready' && Date.now() - this.#lastRx > (this.#o.keepaliveMs ?? 20_000) * 1.5;
    const ws = this.#ws;
    if (ws && (woke || silent)) {
      this.#attempt = 0;
      this.onClose(1006);   // here, not when the socket's own 'close' comes: until then this would still read as connected
      try { ws.terminate(); } catch { /* benign: terminating a socket that is already gone */ }
    }
    this.retryNow();
  }
  /** Result of the most recent sign-in, for diagnostics ("not-on-roster" while a pairing finishes, and so on). */
  lastAuthResult = '';
  /** The relay's per-set holding switch as last told (sign-in answer, a `holding-changed` push, our own change or a refused hold). null until the relay has said. */
  holding: boolean | null = null;
  /** The relay's last word on how full this set's space is. */
  full = false;
  #stable: NodeJS.Timeout | null = null;
  constructor(o: RelayClientOptions) {
    super();
    assertSafeRelayUrl(o.url);
    this.#o = o;
    this.#room = o.setId.toString('hex');
    this.#host = new URL(o.url).host;
  }
  get state(): RelayState {
    return this.#state;
  }
  get reconnectAttempts(): number {
    return this.#attempt;
  }
  private log(event: string, f: LogFields = {}): void {
    this.#o.log?.(event, { room: this.#room.slice(0, 8), ...f });
  }
  private setState(s: RelayState): void {
    if (this.#state === s) return;
    this.#state = s;
    this.emit('state', s);
  }

  start(): void {
    if (this.#state !== 'idle' && this.#state !== 'stopped') return;
    this.#attempt = 0;
    this.connect();
  }
  /** Close and stay closed (until start() again). */
  stop(): void {
    this.clearTimers();
    this.#state = 'stopped';
    this.emit('state', 'stopped');
    const ws = this.#ws;
    this.#ws = null;
    this.failAll(new Error('stopped'));
    try { ws?.close(1000, 'stopping'); } catch { /* benign: stopping a socket that is already closed */ }
  }

  private clearTimers(): void {
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#keepalive) clearInterval(this.#keepalive);
    if (this.#stable) clearTimeout(this.#stable);
    this.#timer = this.#keepalive = this.#stable = null;
  }
  /** How far the server's clock is ahead of this one; null until it has said. */
  serverAheadMs: number | null = null;
  /** The wall clock less the steady one when that was said: a change means the clock was set since (or the device slept). */
  #setAt = 0;
  private failAll(e: Error): void {
    for (const p of this.#pending.values()) { clearTimeout(p.timer); p.reject(e); }
    this.#pending.clear();
  }

  private connect(): void {
    this.setState('connecting');
    const v = this.#o.protocolVersion ?? MESH_PROTOCOL_VERSION;
    const ws = new WebSocket(`${this.#o.url.replace(/\/$/, '')}/mesh/relay/${this.#room}?v=${v}`, {
      maxPayload: MAX_MESSAGE_BYTES,
      headers: {
        ...(this.#o.createSet ? { 'Mesh-Create': relayCreateHeader(this.#o.identity, this.#host, this.#room) } : {}),
        // (the server's time where known: a proof far off its clock is ignored; so is one for a set that does not exist yet)
        'Mesh-Member': relayMemberHeader(this.#o.identity, this.#host, this.#room, Date.now() + (this.serverAheadMs ?? 0)),
      },
    });
    this.#ws = ws;
    this.#lastRx = Date.now();
    // the server's own time, from the answer that opens the connection (whole seconds)
    ws.on('upgrade', (res) => { const at = Date.parse(res.headers.date ?? ''); if (!Number.isNaN(at)) { this.serverAheadMs = at - Date.now(); this.#setAt = Date.now() - performance.now(); } });
    ws.on('open', () => { this.setState('authenticating'); this.log('connected'); });
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (this.#ws !== ws) return;
      // WHY: the server's free "pong" comes even from a room that never answers, so before sign-in it says nothing
      if (isBinary || this.#state === 'ready') this.#lastRx = Date.now();
      if (!isBinary) return; // only binary messages are protocol
      this.onMessage(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
    });
    ws.on('close', (code: number) => { if (this.#ws === ws) this.onClose(code); });
    ws.on('error', () => { /* a 'close' follows; nothing useful and nothing safe to log here */ });
    const ms = this.#o.keepaliveMs ?? 20_000;
    let ticked = Date.now();
    this.#keepalive = setInterval(() => {
      if (this.#ws !== ws) return;
      const gap = Date.now() - ticked; ticked = Date.now();
      // WHY the clock: a timer that comes this late means the process was frozen (a phone, a lid shut with no wake event), and the socket with it
      if (gap > ms * 1.5) { this.log('woke-late-tick'); this.revive(true); return; }
      if (Date.now() - this.#lastRx > ms * 3 || (this.serverAheadMs !== null && Math.abs(Date.now() - performance.now() - this.#setAt) > 60_000)) { this.log('silent-socket'); ws.terminate(); return; }
      try { ws.send('ping'); this.#o.onWrite?.(); } catch { /* benign: a ping on a socket that is closing; the reconnect logic handles the close */ }
    }, ms);
    this.#keepalive.unref?.();
  }

  private onClose(code: number): void {
    this.clearTimers();
    this.#ws = null;
    this.failAll(new Error('connection closed'));
    this.log('closed', { code });
    if (code === CLOSE_VERSION_REFUSED) { this.setState('refused-version'); this.emit('version-refused'); return; }
    if (code === CLOSE_DEVICE_REMOVED) {
      let listed = false;
      try { listed = this.#o.rosterListsMe?.() === true; } catch { /* benign: if the roster cannot be read, treat the close as final as before */ }
      if (!listed) {
        this.setState('removed'); this.emit('removed');
        // a removal believed only from a checked statement is not final: ask again slowly, in case it was false or the relay is honest again (the service then drops the mark)
        if (this.#o.keepTryingWhenRemoved?.() === true && this.#state !== 'stopped') this.scheduleReconnect(this.#o.removedRetryMs ?? 300_000);
        return;
      }
      // The relay refused this device although its own roster lists it: say so by name, keep trying with backoff (the relay's list may be corrected by a member).
      this.log('refused-while-listed');
      this.emit('refused-while-listed');
      if (this.#state === 'stopped') return;
      this.scheduleReconnect();
      return;
    }
    // a plain refusal (the sign-in was turned down: not a member here, a room that was erased or retired): said by name, and tried again by the ordinary back-off, which is slow
    if (code === CLOSE_AUTH_FAILED) { this.log('group-refuses'); this.emit('group-refuses'); }
    // ('group-refuses' too: the person's next Join or Add a device then drops the dead set's keys, like any group that turns this device away)
    if (code === CLOSE_SET_ERASED) { this.setState('erased'); this.emit('group-refuses'); this.emit('erased'); return; }
    if (this.#state === 'stopped') return;
    this.scheduleReconnect();
  }
  private scheduleReconnect(fixedMs?: number): void {
    const base = this.#o.baseDelayMs ?? 1000;
    const cap = Math.min(this.#o.maxDelayMs ?? 30_000, base * 2 ** Math.min(this.#attempt, 16));
    const delay = fixedMs ?? Math.floor(cap * (0.5 + 0.5 * (this.#o.random ?? Math.random)()));
    this.#attempt++;
    this.setState('backoff');
    this.emit('backoff', delay);
    this.#timer = setTimeout(() => { this.#timer = null; if (this.#state === 'backoff') this.connect(); }, delay);
    this.#timer.unref?.();
  }

  private send(header: object, payload?: Uint8Array): void {
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) throw new Error('not-connected');
    this.#ws.send(packMessage(header, payload));
    this.#o.onWrite?.();
  }

  private onMessage(buf: Buffer): void {
    const m = unpackMessage(toArrayBuffer(buf));
    if (!m.ok) return; // the relay is trusted for liveness only; junk is ignored
    const h = m.header as MeshServerMessage & { id?: string };
    if (h.op === 'challenge') return this.answerChallenge(h.aud, h.nonce);
    if (h.op === 'version-refused') { this.log('version-refused'); return; } // the close (4005) that follows does the work
    if (h.op === 'auth-result') {
      this.lastAuthResult = h.r;
      if (typeof h.usage?.holding === 'boolean') this.setHoldingKnown(h.usage.holding);
      if (h.usage) this.full = h.usage.fill === 'full';
      if (h.r === 'ok') {
        // WHY not `this.#attempt = 0` here (review 15): a relay that says "ok" and hangs up reset the delay every time, so the device
        // redialled about once a second. The delay starts over only after the connection has stayed healthy for a while.
        if (this.#stable) clearTimeout(this.#stable);
        this.#stable = setTimeout(() => { this.#attempt = 0; }, this.#o.stableReadyMs ?? STABLE_READY_MS);
        this.#stable.unref?.();
        this.setState('ready'); this.log('ready'); this.emit('ready', { created: h.created === true, devices: h.devices ?? [] }); }
      else {
        this.log('auth-refused', { result: h.r });
        // WHY only handed on, never acted on here: a removed device is sent the signed statements up to its removal (in the payload), and it is the SERVICE that checks them against keys it already trusts
        if (h.r === 'removed' && h.removal === true) {
          let chain: unknown = null;
          try { chain = JSON.parse(Buffer.from(m.payload).toString('utf8')); } catch (cause) { this.log('removal-statement-unreadable', { reason: cause instanceof Error ? cause.name : 'error' }); }
          if (chain) this.emit('removal-statement', chain);
        }
      }
      return;
    }
    if (h.id && this.#pending.has(h.id)) {
      const p = this.#pending.get(h.id) as Pending;
      if (h.op === 'frame') {
        if (!p.frames) return; // a `frame` answering a request that did not ask for frames: ignored
        // Bounds BEFORE copying the payload (the copy is the allocation that hurt): count, bytes, and this one frame.
        p.bytes = (p.bytes ?? 0) + m.payload.byteLength;
        if (p.frames.length >= MAX_FETCH_FRAMES || p.bytes > MAX_FETCH_BYTES || m.payload.byteLength > MAX_FRAME_BYTES || !Number.isSafeInteger(h.seq)) {
          p.frames = [];
          clearTimeout(p.timer);
          this.#pending.delete(h.id);
          this.log('relay-oversize-answer');
          p.reject(new Error('relay-oversize-answer'));
          // A relay that ignores the limits is not served any longer: hang up (the normal reconnect loop then dials again).
          try { this.#ws?.terminate(); } catch { /* benign: terminating a socket that is already gone */ }
          return;
        }
        p.frames.push({ seq: h.seq as number, bytes: Buffer.from(m.payload), writer: typeof h.w === 'string' && /^[0-9a-f]{32}$/.test(h.w) ? h.w : null });
        return;
      }
      clearTimeout(p.timer);
      this.#pending.delete(h.id);
      return p.resolve({ header: h as unknown as Record<string, unknown>, payload: Buffer.from(m.payload) });
    }
    // Unsolicited pushes.
    // Doorbell: the relay stored a frame for this set. Carries only (group, seq); the link answers with a fetch.
    if (h.op === 'doorbell') this.emit('doorbell', { group: h.g, seq: h.seq });
    else if (h.op === 'pass') this.emit('pass', { from: h.from, group: h.g, payload: Buffer.from(m.payload) });
    else if (h.op === 'roster-changed') this.emit('roster-changed', { change: h.change, dev: h.dev });
    else if (h.op === 'released') this.emit('released', { group: h.g, throughSeq: h.throughSeq });
    else if (h.op === 'presence-change') this.emit('presence-change', { device: h.device, state: h.state });
    else if (h.op === 'holding-changed') this.setHoldingKnown(h.on);
  }

  private setHoldingKnown(on: boolean): void { const changed = this.holding !== on; this.holding = on; if (changed) this.emit('holding-changed', { on }); }

  private answerChallenge(aud: string, nonceHex: string): void {
    try {
      // answerRelayChallenge throws if the relay names a host other than the one we dialled (a relay forwarding
      // another relay's challenge to harvest a signature): then we hang up without signing anything.
      const r = answerRelayChallenge(this.#o.identity, this.#host, this.#o.setId, { aud, nonce: Buffer.from(nonceHex, 'hex') });
      this.send({ op: 'auth', v: this.#o.protocolVersion ?? MESH_PROTOCOL_VERSION, dev: r.dev.toString('hex'), sig: r.sig.toString('hex'), ...(this.#o.createSet ? { signKey: this.#o.identity.signKey.toString('hex') } : {}) });
    } catch {
      this.log('challenge-refused');
      this.#ws?.close(1008, 'relay mismatch');
    }
  }

  private request(header: Record<string, unknown>, payload?: Uint8Array, collectFrames = false): Promise<{ header: Record<string, unknown>; payload: Uint8Array; frames?: FetchedFrame[] }> {
    if (this.#state !== 'ready') return Promise.reject(new Error('not-connected'));
    const id = `r${++this.#seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error('timeout')); }, this.#o.requestTimeoutMs ?? 15_000);
      const p: Pending = { resolve: (m) => resolve({ ...m, frames: p.frames }), reject, timer };
      if (collectFrames) p.frames = [];
      this.#pending.set(id, p);
      try { this.send({ ...header, id }, payload); } catch (e) { clearTimeout(timer); this.#pending.delete(id); reject(e as Error); }
    });
  }

  /** Store a sealed frame. `stored` means the relay holds it; the relay's own `duplicate` means "already had it". */
  async hold(a: HoldArgs): Promise<HoldResult> {
    const r = await this.request({ op: 'hold', g: a.group, from: this.#o.identity.deviceId.toString('hex'), session: a.session, n: a.n, ...(a.line ? { line: true } : {}), ...(a.files ? { files: true } : {}) }, a.frame);
    const h = r.header;
    if (h.op === 'stored') { this.full = h.fill === 'full'; return { op: 'stored', seq: h.seq as number, fill: String(h.fill) }; }
    if (h.op === 'over-limit' && h.why === 'set') this.full = true;
    if (h.op === 'duplicate') return { op: 'duplicate' };
    if (h.op === 'over-limit') return { op: 'over-limit', why: String(h.why) };
    if (h.reason === 'relay-off') this.setHoldingKnown(false);
    return { op: 'refused', reason: String(h.reason ?? h.op) };
  }
  /** Switch the relay's holding for this whole set on or off (any member may). Off stops the relay storing NEW frames; frames already held are kept and delivered. Resolves 'ok' or the relay's reason. */
  async setHolding(on: boolean): Promise<string> {
    const r = await this.request({ op: 'holding', on });
    if (r.header.op !== 'ok') return String(r.header.reason ?? r.header.op);
    this.setHoldingKnown(on);
    return 'ok';
  }
  async drop(group: string, before: number): Promise<void> {
    const r = await this.request({ op: 'drop', g: group, before });
    if (r.header.op !== 'ok') throw new Error(`drop refused: ${String(r.header.reason ?? r.header.op)}`);
  }
  async fetchAfter(group: string, seq: number, max?: number): Promise<FetchResult> {
    const r = await this.request({ op: 'fetch-after', g: group, seq, ...(max ? { max } : {}) }, undefined, true);
    const h = r.header;
    if (h.op === 'gap') return { frames: [], more: false, gap: { through: h.through as number } };
    if (h.op === 'frames-end') return { frames: r.frames ?? [], more: h.more === true, last: h.last as number | undefined, empty: h.empty === true, had: h.had as number | undefined };
    if (h.op === 'over-limit' && h.why === 'rate') return { frames: [], more: false, busy: true };
    throw new Error(`fetch refused: ${String(h.reason ?? h.op)}`);
  }
  /** Tell the relay this device has handled everything in `group` up to `through` (lets it drop held frames). */
  async received(group: string, through: number): Promise<void> {
    await this.request({ op: 'received', g: group, through });
  }
  /** Ask the relay to record a roster change signed by this device (review finding 8; the statement is built and signed by the
   *  caller, service.ts). Resolves 'ok' or the relay's reason. `duplicate` means the relay already has this exact entry. */
  async rosterPut(p: { kind: 'add' | 'remove' | 'rename'; signer: string; target: string; targetKey?: string; entry: string; seen: string[]; at: number; sig: string }): Promise<string> {
    const r = await this.request({ op: 'roster-put', ...p });
    return r.header.op === 'ok' ? 'ok' : String(r.header.reason ?? r.header.op);
  }
  /** Open a pairing meeting point (a member of this room only). `m` is the meeting id (meetingIdFor in crypto/relay-auth.ts). */
  async meetOpen(m: string): Promise<{ ticket: string; ttlMs: number }> {
    const r = await this.request({ op: 'meet-open', m });
    if (r.header.op !== 'meet-opened') throw new Error(`meeting refused: ${String(r.header.reason ?? r.header.op)}`);
    return { ticket: String(r.header.ticket), ttlMs: Number(r.header.ttlMs) };
  }
  /** Live pass-through (design 5.2): the relay forwards the sealed bytes to `to` ('all' or a device id) if connected and stores nothing. No reply
   *  comes back except an error, so this is fire and forget: false means it could not even be written to the socket. */
  pass(group: string, to: string, frame: Uint8Array): boolean {
    if (this.#state !== 'ready') return false;
    try { this.send({ op: 'pass', g: group, to }, frame); return true; } catch { /* benign: the socket closed under us; the caller treats false as "not sent" and asks again later */ return false; }
  }
  async presence(): Promise<string[]> {
    const r = await this.request({ op: 'presence' });
    return (r.header.devices as string[]) ?? [];
  }
}
