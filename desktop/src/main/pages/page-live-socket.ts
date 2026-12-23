// A page's live connection to its approved home device. It keeps every rule of the one-shot exchange
// (page-socket.ts: access re-checked on EVERY connect, key only in the approved greeting, messages
// redacted) and adds ownership, counts, rates, sizes, reconnect and lease. Main alone decides these:
// renderer and page are untrusted, so main mints the socket id and remembers its owner.
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { redact, type PageRateGate } from './page-fetch';
import { checkOutgoingSocketMessage, socketTarget, KEY_REFUSED, MAX_SOCKET_MESSAGE_BYTES, type DeviceSocketAccess } from './page-socket';
import type { PageConnection, PageSocketCall, PageSocketCallResult, PageSocketEvent, PageSocketOpenResult, PageSocketState } from '../../shared/pages-types';

/** Every limit in one place (the spec's Guardrails table). */
export const LIVE_LIMITS = {
  perPage: 2, perOwner: 4, perApp: 8,
  /** Out: messages per second, and size of each (bytes). */
  sendsPerSecond: 20, sendBytes: MAX_SOCKET_MESSAGE_BYTES,
  /** In: one message (a whole house's first subscribe_entities answer is large). */
  inMessageBytes: 1_000_000,
  /** In: batching — one push every 100 ms, at most 256 KB each. */
  batchMs: 100, pushBytes: 256_000,
  /** In: more than this in the window closes the socket. The window is counted in
   *  one-second buckets (floodBuckets of them), so each message costs a constant. */
  floodBytes: 2_000_000, floodWindowMs: 10_000, floodBuckets: 10,
  binaryFrames: 20,
  openWaitMs: 10_000,
  /** Reconnect: 1, 2, 4 … 30 s, give up after 10 minutes down. */
  backoffStartMs: 1_000, backoffMaxMs: 30_000, giveUpMs: 600_000,
  /** The lease: main closes a socket nobody has pinged for this long. */
  leaseMs: 60_000,
  /** A connection with no "logged in" reply to wait for counts as sound once it has stayed open this long. */
  stableMs: 10_000,
  /** After the "logged in" reply: the connection must stay open this long before the backoff starts over. */
  readyStableMs: 30_000,
  /** A remote client holding more than this unread is too slow for a live feed. */
  remoteBacklogBytes: 4 * 1024 * 1024,
} as const;

/** The minimum a socket must offer, so a test can hand in its own. */
export interface LiveWsLike {
  on(event: 'open', cb: () => void): unknown;
  on(event: 'message', cb: (data: WebSocket.RawData, isBinary: boolean) => void): unknown;
  on(event: 'close', cb: (code?: number) => void): unknown;
  on(event: 'error', cb: (e: Error) => void): unknown;
  on(event: 'unexpected-response', cb: (req: unknown, res: { statusCode?: number }) => void): unknown;
  send(data: string): void;
  terminate(): void;
}

export type PushResult = 'sent' | 'backed-up' | 'gone';
/** Who a socket belongs to, and how to reach them. `key` is `window:<id>` or
 *  `client:<id>`; events go to this owner and nobody else. */
export interface SocketOwner { key: string; push: (event: PageSocketEvent) => PushResult }

export interface LiveSocketDeps {
  /** The whole check chain for this page and address (service: approvals,
   *  fingerprint, saved key, home-address check). Called on every connect. */
  access: (pageId: string, url: string, signal: AbortSignal) => Promise<DeviceSocketAccess>;
  gate: Pick<PageRateGate, 'acquire' | 'release'>;
  /** The device turned the saved key away. */
  keyRefused?: (connection: PageConnection) => void;
  /** Test injection: open the socket. Default: the `ws` client. */
  connect?: (url: string, headers: Record<string, string>) => LiveWsLike;
}

export function defaultConnect(url: string, headers: Record<string, string>): LiveWsLike {
  return new WebSocket(url, {
    headers: { 'User-Agent': 'YouCoded', ...headers },
    // A redirect would be a second address nobody approved.
    followRedirects: false,
    // ws closes the connection (code 1009) on anything bigger.
    maxPayload: LIVE_LIMITS.inMessageBytes,
    // No handshakeTimeout: openWaitMs's own timer owns it. A second one turned a failed first attempt into
    // a ten-minute reconnect loop.
  });
}

interface Live {
  id: string;
  owner: SocketOwner;
  page: string;
  frame: string;
  url: string;
  state: PageSocketState;
  /** Bumped on every attempt, drop and close: anything a stale connection or
   *  timer reports afterwards is ignored. */
  gen: number;
  tries: number;
  ws: LiveWsLike | null;
  connectionId: string | null;
  deny: readonly string[];
  /** How this device's messages are shaped (step 1b): Home Assistant's `{ type }` JSON unless the manifest says. */
  shape: { format?: 'json' | 'text'; typeField?: string };
  secrets: string[];
  authFailedType?: string;
  /** What this attempt connected on, to say whose key was refused. */
  connection?: PageConnection;
  readyType?: string;
  attempt: number;
  downSince: number | null;
  lastPing: number;
  abort: AbortController;
  sentAt: number[];
  /** Bytes received per one-second bucket (a ring), the slot of the newest, and the running total. */
  flow: number[]; flowSlot: number; flowTotal: number;
  /** True while the device's login reply is still being waited for (only then is a message parsed). */
  watching: boolean;
  binary: number;
  sawReady: boolean;
  batch: string[];
  closed: boolean;
  timers: { open?: ReturnType<typeof setTimeout>; backoff?: ReturnType<typeof setTimeout>; lease?: ReturnType<typeof setTimeout>; batch?: ReturnType<typeof setTimeout>; stable?: ReturnType<typeof setTimeout> };
}

const refusal = (message: string): { ok: false; message: string } => ({ ok: false, message });
const NOT_YOURS = 'That live connection is not open any more.';

export class PageLiveSockets {
  private readonly sockets = new Map<string, Live>();
  constructor(private readonly deps: LiveSocketDeps) {}

  /** How many are alive (tests, and the caps below). */
  get count(): number { return this.sockets.size; }

  async open(owner: SocketOwner, req: PageSocketCall & { url: string }): Promise<PageSocketOpenResult> {
    if (typeof req?.page !== 'string' || !req.page || typeof req.frame !== 'string' || !req.frame || typeof req.url !== 'string' || req.url.length > 2048) {
      return refusal('That page asked for a live connection the app could not read.');
    }
    // Caps are counted on records that exist from here, so two quick opens cannot both pass.
    const all = [...this.sockets.values()];
    if (all.filter((s) => s.page === req.page).length >= LIVE_LIMITS.perPage) return refusal(`A page may keep at most ${LIVE_LIMITS.perPage} live connections open.`);
    if (all.filter((s) => s.owner.key === owner.key).length >= LIVE_LIMITS.perOwner) return refusal(`This window may keep at most ${LIVE_LIMITS.perOwner} live connections open.`);
    if (all.length >= LIVE_LIMITS.perApp) return refusal(`YouCoded may keep at most ${LIVE_LIMITS.perApp} live connections open at once.`);

    const s: Live = {
      // Unguessable, and chosen here: a frame can never name an id of its own.
      id: `ls_${randomBytes(16).toString('hex')}`,
      owner, page: req.page, frame: req.frame, url: req.url,
      state: 'connecting', gen: 0, tries: 0, ws: null, connectionId: null, deny: [], shape: {}, secrets: [],
      attempt: 0, downSince: null, lastPing: Date.now(), abort: new AbortController(),
      sentAt: [], flow: new Array(LIVE_LIMITS.floodBuckets).fill(0), flowSlot: 0, flowTotal: 0, watching: false, binary: 0, sawReady: false, batch: [], closed: false, timers: {},
    };
    this.sockets.set(s.id, s);
    this.armLease(s);
    const first = await this.connectOnce(s);
    // The page asked for something refused outright (not approved, no key, a
    // website): that is an answer to the open, not a socket that fails later.
    if (first.kind === 'refused') { this.finish(s, first.message, false); return refusal(first.message); }
    if (first.kind === 'aborted') return refusal(NOT_YOURS);
    return { ok: true, socket: s.id };
  }

  send(ownerKey: string, req: PageSocketCall & { socket: string; text: string }): PageSocketCallResult {
    const s = this.owned(ownerKey, req);
    if (!s) return refusal(NOT_YOURS);
    // Refused unless open: a greeting is in flight, or the connection dropped.
    if (s.state !== 'open' || !s.ws) return refusal('The live connection is not open right now.');
    if (typeof req.text !== 'string' || Buffer.byteLength(req.text) > LIVE_LIMITS.sendBytes) return refusal('That page tried to send a message the app could not send.');
    const now = Date.now();
    s.sentAt = s.sentAt.filter((t) => now - t < 1000);
    if (s.sentAt.length >= LIVE_LIMITS.sendsPerSecond) return refusal('That page is sending faster than the app allows. Slow down and try again.');
    // Counted before the check, so bad messages cannot be spammed past the rate.
    s.sentAt.push(now);
    // The checked, re-serialised text is what is sent (see checkOutgoingSocketMessage).
    const vetted = checkOutgoingSocketMessage(req.text, s.deny, s.shape);
    if (!vetted.ok) return refusal(vetted.reason);
    try { s.ws.send(vetted.text); } catch { return refusal('The live connection could not send that.'); }
    return { ok: true };
  }

  /** The page closed it. Nothing is pushed back: the host already knows. */
  close(ownerKey: string, req: PageSocketCall & { socket: string }): PageSocketCallResult {
    const s = this.owned(ownerKey, req);
    if (!s) return refusal(NOT_YOURS);
    this.finish(s, 'Closed by the page.', false);
    return { ok: true };
  }

  ping(ownerKey: string, req: PageSocketCall & { socket: string }): PageSocketCallResult {
    const s = this.owned(ownerKey, req);
    if (!s) return refusal(NOT_YOURS);
    s.lastPing = Date.now();
    return { ok: true };
  }

  /** Close every socket a page holds (or only those on one connection) because
   *  its approval, key, code or manifest changed. Sockets still connecting
   *  (connection not known yet) are closed too: better a retry than a guess. */
  closeFor(pageId: string, connectionId?: string, why = 'This page\'s connection was changed, so its live connection stopped.'): void {
    for (const s of [...this.sockets.values()]) {
      if (s.page !== pageId) continue;
      if (connectionId !== undefined && s.connectionId !== null && s.connectionId !== connectionId) continue;
      this.finish(s, why, true);
    }
  }

  /** The window navigated, crashed or closed, or the remote client dropped. */
  closeOwner(ownerKey: string): void {
    for (const s of [...this.sockets.values()]) if (s.owner.key === ownerKey) this.finish(s, 'The window that held this connection went away.', false);
  }

  closeAll(): void {
    for (const s of [...this.sockets.values()]) this.finish(s, 'YouCoded is stopping.', false);
  }

  private owned(ownerKey: string, req: PageSocketCall & { socket: string }): Live | null {
    const s = typeof req?.socket === 'string' ? this.sockets.get(req.socket) : undefined;
    // One answer for "no such socket" and "not yours": never confirm an id.
    return s && !s.closed && s.owner.key === ownerKey && s.page === req.page && s.frame === req.frame ? s : null;
  }

  // ── Connecting ─────────────────────────────────────────────────────────

  /** One attempt: the rate slot, the whole check chain, then the wire. */
  private async connectOnce(s: Live): Promise<{ kind: 'started' } | { kind: 'aborted' } | { kind: 'refused'; message: string; transient: boolean }> {
    const gen = ++s.gen;
    s.tries++;
    // Released at once: the gate counts opens per minute; a long-lived socket must not hold a slot.
    if (!(await this.deps.gate.acquire(s.page))) return { kind: 'refused', message: 'This page is opening live connections faster than the app allows. It will be able to try again shortly.', transient: true };
    this.deps.gate.release(s.page);
    if (s.closed || gen !== s.gen) return { kind: 'aborted' };
    const access = await this.deps.access(s.page, s.url, s.abort.signal);
    if (s.closed || gen !== s.gen) return { kind: 'aborted' };
    if (!access.ok) {
      const r = access.refusal;
      // A failed home-address look-up is retried; a refused approval or key never is.
      return { kind: 'refused', message: r.ok ? 'Refused.' : r.message, transient: !r.ok && r.reason === 'network' };
    }
    s.connectionId = access.connection.id;
    s.deny = access.connection.socketDeny ?? [];
    s.shape = { format: access.connection.socketFormat, typeField: access.connection.socketTypeField };
    s.secrets = access.secrets;
    s.readyType = access.connection.socketReady;
    s.authFailedType = access.connection.socketAuthFailed;
    s.connection = access.connection;
    s.sawReady = false; s.watching = !!(s.readyType || s.authFailedType); s.binary = 0; s.flow.fill(0); s.flowTotal = 0; s.batch = [];
    const { wsUrl, headers, helloText } = socketTarget(access);
    const host = access.httpUrl.hostname;

    let ws: LiveWsLike;
    try { ws = (this.deps.connect ?? defaultConnect)(wsUrl.toString(), headers); }
    catch { return { kind: 'refused', message: `The app could not reach ${host}. Try again.`, transient: true }; }
    s.ws = ws;
    // The 10-second limit to reach 'open'. The first attempt that never opens
    // is closed with a plain reason; a reconnect attempt counts as a failed try.
    s.timers.open = setTimeout(() => {
      s.timers.open = undefined;
      if (s.closed || gen !== s.gen) return;
      const why = `${host} did not answer within ${LIVE_LIMITS.openWaitMs / 1000} seconds.`;
      if (s.tries <= 1) this.finish(s, why, true); else this.dropped(s, why);
    }, LIVE_LIMITS.openWaitMs);

    // Whether THIS attempt reached 'open': an error before it, on the very first attempt, is final.
    let opened = false;
    ws.on('open', () => {
      if (s.closed || gen !== s.gen) { try { ws.terminate(); } catch { /* gone */ } return; }
      opened = true;
      clearTimeout(s.timers.open); s.timers.open = undefined;
      try { if (helloText) ws.send(helloText); }
      catch (e) { this.dropped(s, redact(e instanceof Error ? e.message : String(e), s.secrets)); return; }
      this.setState(s, 'open');
      // With no "logged in" reply to wait for, staying open is the only proof.
      if (!s.readyType) s.timers.stable = setTimeout(() => { if (!s.closed && gen === s.gen) { s.watching = false; this.markStable(s); } }, LIVE_LIMITS.stableMs);
    });
    ws.on('message', (data, isBinary) => { if (!s.closed && gen === s.gen) this.received(s, data, isBinary, gen); });
    ws.on('unexpected-response', (_req, res) => { if (!s.closed && gen === s.gen) this.dropped(s, `${host} answered ${res?.statusCode ?? 'without a socket'} instead of opening a socket.`); });
    const tooBig = `${host} sent a message larger than the app will pass to a page, so the live connection was closed.`;
    ws.on('error', (e) => {
      if (s.closed || gen !== s.gen) return;
      // ws emits this AND closes with 1009; treated as a drop it would reconnect and refetch for ten minutes.
      if ((e as { code?: string })?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') { this.finish(s, tooBig, true); return; }
      const why = `Lost the connection to ${host}.`;
      // Only a socket that has worked is retried; a first failure to open ends with a reason.
      if (!opened && s.tries <= 1) this.finish(s, why, true); else this.dropped(s, why);
    });
    ws.on('close', (code) => {
      if (s.closed || gen !== s.gen) return;
      // The same, when only the 1009 close reaches us: retrying would only fetch the same message again.
      if (code === 1009) this.finish(s, tooBig, true);
      else this.dropped(s, `Lost the connection to ${host}.`);
    });
    return { kind: 'started' };
  }

  /** The connection is gone and the socket is still wanted: back off and retry. */
  private dropped(s: Live, why: string): void {
    if (s.closed) return;
    // Bumping the generation makes everything the old connection says from now on stale.
    s.gen++;
    this.flush(s);
    // flush can end the socket (an owner that is gone or too slow): do not arm a backoff for a closed record.
    if (s.closed) return;
    this.stopWire(s);
    const now = Date.now();
    s.downSince ??= now;
    const delay = Math.min(LIVE_LIMITS.backoffMaxMs, LIVE_LIMITS.backoffStartMs * 2 ** s.attempt);
    s.attempt++;
    if (now + delay - s.downSince > LIVE_LIMITS.giveUpMs) {
      this.finish(s, `${why} It has been down for ${Math.round(LIVE_LIMITS.giveUpMs / 60_000)} minutes, so the app stopped trying.`, true);
      return;
    }
    this.setState(s, 'reconnecting', `${why} Trying again in ${Math.round(delay / 1000)} s.`);
    s.timers.backoff = setTimeout(() => { s.timers.backoff = undefined; void this.reconnect(s); }, delay);
  }

  private async reconnect(s: Live): Promise<void> {
    if (s.closed) return;
    const r = await this.connectOnce(s);
    if (r.kind === 'aborted' || s.closed) return;
    if (r.kind === 'refused') {
      if (r.transient) this.dropped(s, r.message); else this.finish(s, r.message, true);
    }
  }

  /** Only a connection that stayed open restarts the backoff, so login-then-drop keeps backing off. */
  private markStable(s: Live): void { s.attempt = 0; s.downSince = null; }

  // ── What the device says ───────────────────────────────────────────────

  private received(s: Live, data: WebSocket.RawData, isBinary: boolean, gen: number): void {
    // Text only: bytes would carry the key past the text redaction.
    if (isBinary) {
      if (++s.binary >= LIVE_LIMITS.binaryFrames) this.finish(s, 'The device sent data the app does not pass on, so the live connection was closed.', true);
      return;
    }
    const raw = data.toString();
    const bytes = Buffer.byteLength(raw);
    // One-second buckets plus a running total: constant cost per message, however many arrive.
    const slot = Math.floor(Date.now() / 1000);
    const gap = Math.min(slot - s.flowSlot, LIVE_LIMITS.floodBuckets);
    for (let i = 1; i <= gap; i++) { const k = (s.flowSlot + i) % LIVE_LIMITS.floodBuckets; s.flowTotal -= s.flow[k]; s.flow[k] = 0; }
    s.flowSlot = slot;
    s.flow[slot % LIVE_LIMITS.floodBuckets] += bytes;
    s.flowTotal += bytes;
    if (s.flowTotal > LIVE_LIMITS.floodBytes) {
      this.finish(s, 'The device sent more than the app will pass to a page, so the live connection was closed.', true);
      return;
    }
    // The login reply's `type`. Parsed only while still awaited, so later pushes cost main nothing.
    let authFailed = false;
    if (s.watching && raw.length <= 4096) {
      let type: unknown;
      // A plain-text device's login reply is the text itself (step 1b).
      if (s.shape.format === 'text') type = raw.trim();
      else try { type = (JSON.parse(raw) as Record<string, unknown> | null)?.[s.shape.typeField ?? 'type']; } catch { /* not JSON: not a login reply */ }
      if (typeof type === 'string') {
        if (s.authFailedType && type === s.authFailedType) authFailed = true;
        else if (s.readyType && type === s.readyType && !s.sawReady) {
          s.sawReady = true; s.watching = false;
          // Logged in is not proof of a sound connection: the backoff starts over only after it stays up.
          clearTimeout(s.timers.stable);
          s.timers.stable = setTimeout(() => { if (!s.closed && gen === s.gen) this.markStable(s); }, LIVE_LIMITS.readyStableMs);
        }
      }
    }
    // Redacted per message BEFORE batching, so a key can never ride a batch.
    s.batch.push(redact(raw, s.secrets));
    if (authFailed) {
      // Never retried: repeated failed logins can get the computer banned.
      if (s.connection) this.deps.keyRefused?.(s.connection);
      this.finish(s, KEY_REFUSED, true);
      return;
    }
    s.timers.batch ??= setTimeout(() => { s.timers.batch = undefined; this.flush(s); }, LIVE_LIMITS.batchMs);
  }

  /** Push what has gathered, in order, at most 256 KB per push. One message
   *  larger than that (a whole house's first answer) goes alone: it cannot be cut. */
  private flush(s: Live): void {
    clearTimeout(s.timers.batch); s.timers.batch = undefined;
    const pending = s.batch;
    s.batch = [];
    let chunk: string[] = [];
    let size = 0;
    const send = () => {
      if (!chunk.length) return;
      this.deliver(s, { socket: s.id, kind: 'messages', texts: chunk });
      chunk = []; size = 0;
    };
    for (const text of pending) {
      const b = Buffer.byteLength(text);
      if (chunk.length && size + b > LIVE_LIMITS.pushBytes) send();
      chunk.push(text); size += b;
    }
    send();
  }

  // ── Reporting, and stopping ────────────────────────────────────────────

  private deliver(s: Live, event: PageSocketEvent): void {
    if (s.closed) return;
    const r = s.owner.push(event);
    // A slow remote client loses this socket, not its connection, and is told, or the page's handle stays
    // 'open' for good.
    if (r === 'backed-up') this.finish(s, 'Your phone is not keeping up with this live connection, so it was closed.', true);
    else if (r === 'gone') this.finish(s, 'The window that held this connection went away.', false);
  }

  private setState(s: Live, state: PageSocketState, why?: string): void {
    if (s.closed) return;
    s.state = state;
    this.deliver(s, { socket: s.id, kind: 'state', state, ...(why ? { why } : {}) });
  }

  /** Stop the wire and its timers, keep the record (a reconnect may follow). */
  private stopWire(s: Live): void {
    clearTimeout(s.timers.open); clearTimeout(s.timers.stable); clearTimeout(s.timers.batch);
    s.timers.open = s.timers.stable = s.timers.batch = undefined;
    const ws = s.ws; s.ws = null;
    try { ws?.terminate(); } catch { /* already gone */ }
  }

  /** End the socket for good. `tell`: push 'closed' with the reason (the owner
   *  did not ask for it); what had gathered is pushed first, in order. */
  private finish(s: Live, why: string, tell: boolean): void {
    if (s.closed) return;
    s.gen++;
    if (tell) this.flush(s);
    // The flush can end the socket itself (an owner that is gone or too slow): nothing more to do then.
    if (s.closed) return;
    s.closed = true;
    this.stopWire(s);
    clearTimeout(s.timers.backoff); clearTimeout(s.timers.lease);
    s.timers.backoff = s.timers.lease = undefined;
    s.abort.abort();
    this.sockets.delete(s.id);
    s.state = 'closed';
    if (tell) s.owner.push({ socket: s.id, kind: 'state', state: 'closed', why });
  }

  /** The lease: one timer per socket, only while it exists (no idle ticking). */
  private armLease(s: Live): void {
    const idle = Date.now() - s.lastPing;
    s.timers.lease = setTimeout(() => {
      s.timers.lease = undefined;
      if (s.closed) return;
      if (Date.now() - s.lastPing >= LIVE_LIMITS.leaseMs) this.finish(s, 'The page stopped checking in, so its live connection was closed.', true);
      else this.armLease(s);
    }, Math.max(0, LIVE_LIMITS.leaseMs - idle));
  }
}
