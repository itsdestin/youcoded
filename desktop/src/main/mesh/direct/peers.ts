// Same-wifi direct path: the connections themselves (design 5.2). One TCP connection per paired device that is on this network, both directions
// of discovery feeding one set of connections, speaking the handshake in proto.ts and the messages in messages.ts.
//
// THE RULES THIS FILE ENFORCES (security MUST 7, threat model W-2 to W-5):
//  * LISTEN only on private-range and Tailscale interfaces we were told about, never another VPN or a public address; refuse a caller whose address is not of the same kind.
//  * Plain TCP and the handshake only: a web page can only speak HTTP, which is not a valid first message, so it is hung up on silently.
//    (The listener never reads an `Origin` header because it never speaks HTTP at all.)
//  * BEFORE the handshake finishes: exactly one fixed-size message in, nothing out unless the proof checks, a 5-second deadline, a limit
//    per caller address and a limit overall. No byte of the frames is parsed before the caller is proven a current member.
//  * AFTER: every record is encrypted and numbered; a record that fails ends that connection and nothing else.
//  * A device removed from the roster is dropped (revalidate()), not just refused the next time.
//
// THE DURABLE LANE OVER A DIRECT LINK. The relay stores frames; a direct peer cannot store for a device that is away, so `hold` here means
// "the device(s) it was meant for took it": the receiving link (Link.receiveOffered) saves the frame and its replay record to disk and only
// THEN does this side get its acknowledgement. No acknowledgement (a dead wifi, a crash) fails the hold, the link keeps the same sealed bytes
// and offers them again, on this path or another: the receiver's replay table makes the second copy harmless.
import { createHash } from 'node:crypto';
import net from 'net';
import { reportFailure } from '../../report-failure';
import { peekHeader } from '../crypto/frames';
import { random, u32 } from '../crypto/bytes';
import type { DeviceIdentity } from '../crypto/identity';
import type { Carrier } from '../link';
import { type Discovery, isLoopback, isPrivateAddress, isTailnetRange, tailnetAddresses } from './discovery';
import type { Knock } from './knock';
import { encodeAsk, parseAsk, type Ask } from './messages';
import { MAX_WHERE_HOSTS, sameNetworkPair, tailnetPair, networkMark, sameNetworkMark, portsForMinute, type Where } from './where';
import { candidateSlotKeys, type Channel, HandshakeRefused, Initiator, M1_BYTES, M2_BYTES, M3_BYTES, MAX_RECORD_BYTES, ReplayCache, Responder } from './proto';

export interface DirectLimits {
  /** The whole handshake must finish within this (design: 5 s). */
  handshakeMs: number;
  /** A hold with no acknowledgement within this fails and the connection is dropped (the path is dead; the link tries another). */
  ackMs: number;
  /** A ping this often, and a connection silent this long is dropped. */
  pingMs: number;
  idleMs: number;
  /** A caller must deliver a whole, keyed first message within this, or it is dropped (an idle connection costs a socket for this long and nothing else). */
  firstMs: number;
  /** Callers that have NOT yet passed the keyed first check: from one address, and overall. Only a socket, so the overall number is large. */
  perAddress: number;
  global: number;
  /** Callers that HAVE passed it and are finishing the handshake (each cost real work): overall. Strangers never count here (review F4). */
  keyedGlobal: number;
  /** First wait before dialling an address again after a failure (doubles up to 60 s). */
  dialRetryMs: number;
  /** A record that has started arriving must be whole within this, or its connection is dropped (review N4: a big record trickled in a few bytes at a time held memory and CPU for the whole idle window). */
  recordMs: number;
  /** How long a connection made to tell a behind device its news stays up. */
  newsMs: number;
  /** All bytes of handed-over frames that are waiting to be answered, across every connection (review N4: 256 queued holds of 8 MB each was 2 GB). Over it, the connection that would add more is dropped; its sender offers the frame again. */
  heldBytes: number;
  /** How often membership and the wifi addresses are looked at again (review N1: the listener used to bind once and stay on dead addresses after a wifi change). A test shortens it. */
  recheckMs: number;
}
const DEFAULT_LIMITS: DirectLimits = { handshakeMs: 5_000, firstMs: 1_000, ackMs: 8_000, pingMs: 10_000, idleMs: 30_000, perAddress: 4, global: 256, keyedGlobal: 32, dialRetryMs: 5_000, recordMs: 20_000, newsMs: 3_000, heldBytes: 64 * 1024 * 1024, recheckMs: 5_000 };
const MAX_INBOUND_QUEUE = 256;
/** How long one try at calling each other lasts, and how long a named port stays the one named. */
const PUNCH_MS = 10_000; const PUNCH_PORT_MS = 30_000; const ALONE_RETRY_MS = 60_000; const FORGET_MS = 28 * 24 * 60 * 60_000;
const SKEW_TTL_MS = 10 * 60_000;
// Two readings count as one clock difference within AGREE, once the calls were sent APART.
const SKEW_AGREE_MS = 10_000;
const SKEW_APART_MS = 20_000;

/** `net`: the network it was told on. `at`: the last time it was told or connected. */
export interface Remembered { where: Where; mine: number | undefined; net: NonNullable<ReturnType<typeof networkMark>>; at: number }
export interface DirectOptions {
  identity: DeviceIdentity;
  /** Every set secret this device holds, by generation label. */
  secrets: () => Map<number, Buffer>;
  /** Which of them is current (DeviceCore.currentLabel). WHY asked and not guessed: a label is derived from a hash, so the highest number is not the newest. */
  currentLabel: () => number | null;
  /** Sealed live frames to write to a device as soon as it is connected, ahead of anything else: the news of removals. */
  greet?: (peerHex: string) => Array<{ group: string; frame: Buffer }>;
  /** The signing key of a CURRENT member; undefined for an unknown or removed device. */
  signKeyFor: (deviceId: Buffer) => Buffer | undefined;
  /** Where to listen: private-range addresses (privateInterfaceAddresses()), fixed or recomputed on refreshInterfaces(). */
  bindHosts: string[] | (() => string[]);
  /** TESTS ONLY: also allow 127.x. A real run never sets it. */
  allowLoopback?: boolean;
  /** 0 (default): the system picks. */
  port?: number;
  /** Start with listening and discovery OFF (the person's same-wifi setting is off); setActive(true) turns them on later without a restart. */
  startPaused?: boolean;
  /** The last told addresses, kept by the caller across restarts. */
  remembered?: { list: Array<[string, Remembered]>; save: (list: Array<[string, Remembered]>) => void };
  /** How other devices are found. Omitted: only devices that dial us (or that `dial()` is told about) connect. */
  discovery?: Discovery | null;
  /** Says "I am here" to the home network and hears others say it (knock.ts). Omitted: neither. */
  knock?: Knock | null;
  now?: () => number;
  limits?: Partial<DirectLimits>;
  log?: (event: string, fields?: Record<string, string | number>) => void;
}

/** The link's way of taking a frame a peer handed over. true = this device now holds it (applied, a repeat, refused for good, or parked) and has saved that to disk. false = not taken: the sender keeps it and offers it again. */
export type Acceptor = (group: string, wire: Buffer, writerHex: string) => Promise<boolean>;

class Peer {
  readonly hex: string;
  lastRx: number;
  readonly pending = new Map<number, { done: (r: 'kept' | 'retry' | 'skip') => void; timer: NodeJS.Timeout }>();
  nextId = 1;
  chain: Promise<void> = Promise.resolve();
  queued = 0;
  closed = false;
  ping: NodeJS.Timeout | null = null;
  stopRec: (() => void) | null = null;
  /** Connected only to be told of removals (`dial` with an older secret). */
  newsOnly = false;
  constructor(readonly sock: net.Socket, readonly chan: Channel, readonly weDialed: boolean, readonly endpoint: string | null, now: number) { this.hex = chan.peer.toString('hex'); this.lastRx = now; }
}

export class DirectCarrier implements Carrier {
  readonly #o: DirectOptions;
  readonly #lim: DirectLimits;
  readonly #peers = new Map<string, Peer>();
  readonly #servers = new Map<string, net.Server>();
  readonly #pre = new Map<string, number>();   // handshakes in progress, by caller address
  #preTotal = 0;
  #held = 0;   // bytes of handed-over frames waiting to be answered (see DirectLimits.heldBytes)
  #keyed = 0;
  readonly #replay = new ReplayCache();
  readonly #dialing = new Set<string>();
  readonly #retry = new Map<string, { until: number; wait: number }>();
  readonly #sockets = new Set<net.Socket>();
  #port = 0;
  #started = false;
  #stopped = false;
  #acceptor: Acceptor | null = null;
  readonly #pass: Array<(g: string, from: string, frame: Buffer) => void> = [];
  readonly #conn: Array<() => void> = [];
  readonly #change: Array<(what?: 'addresses') => void> = [];
  #recheck: NodeJS.Timeout | null = null;

  constructor(o: DirectOptions) { this.#o = o; this.#lim = { ...DEFAULT_LIMITS, ...o.limits }; for (const [hex, r] of o.remembered?.list ?? []) if (r.net) this.#last.set(hex, r); }

  private now(): number { return (this.#o.now ?? Date.now)(); }
  private log(e: string, f?: Record<string, string | number>): void { this.#o.log?.(e, f); }
  get port(): number { return this.#port; }

  // ---------------------------------------------------------------- Carrier surface (see link.ts)
  get connected(): boolean { return this.usable().length > 0; }
  /** Nothing this carrier sends reaches the relay, so the relay's rate limits do not apply to it (see Carrier.metered). */
  metered(): boolean { return false; }
  /** Ids (hex) of the devices connected right now. */
  peerIds(): string[] { return this.usable().map((p) => p.hex); }
  hasPeer(hex: string): boolean { return this.#peers.get(hex)?.newsOnly === false; }
  private usable(): Peer[] { return [...this.#peers.values()].filter((p) => !p.newsOnly); }
  setAcceptor(a: Acceptor): void { this.#acceptor = a; }
  onPass(cb: (g: string, from: string, frame: Buffer) => void): void { this.#pass.push(cb); }
  onConnected(cb: () => void): void { this.#conn.push(cb); }
  /** Fired when a peer connects or goes away (the path chooser re-reads who is reachable). */
  onPeerChange(cb: (what?: 'addresses') => void): void { this.#change.push(cb); }
  // Nothing is stored here, so there is nothing to fetch, acknowledge or ring about: frames arrive through the acceptor.
  onRing(): void { /* intentionally nothing: a direct peer hands the frame itself over */ }
  ring(): void { /* intentionally nothing: the frame itself was delivered by hold() */ }
  async fetchAfter(): Promise<{ frames: []; more: false }> { return { frames: [], more: false }; }
  async received(): Promise<void> { /* intentionally nothing: the acknowledgement already went to the sender as part of accepting the frame */ }

  /** Hand one sealed frame to the device it is addressed to (or every connected device when it is for all). Resolves 'stored' once EVERY intended device saved it; throws when there is no route or any of them did not. */
  async hold(group: string, session: string, n: number, frame: Uint8Array, line?: boolean): Promise<'stored' | 'duplicate'> {
    const wire = Buffer.from(frame);
    let to: string | null = null;
    // WHY the header is read here: this device made the frame, so its `to` is trustworthy; it lets a line meant for one device skip the others.
    try { const h = peekHeader(wire).to; to = h ? h.toString('hex') : null; } catch { /* benign: not a readable header means treat it as for everyone */ }
    const targets = to ? this.usable().filter((p) => p.hex === to) : this.usable();
    if (targets.length === 0) throw new Error('offline');
    const results = await Promise.all(targets.map((p) => this.holdOne(p, { t: 'hold', i: 0, g: group, s: session, n, l: line === true, f: wire })));
    if (results.some((r) => r === 'retry')) throw new Error('direct-not-taken');
    return 'stored';
  }
  private holdOne(p: Peer, a: Extract<Ask, { t: 'hold' }>): Promise<'kept' | 'retry' | 'skip'> {
    return new Promise((resolve) => {
      const id = p.nextId++;
      const timer = setTimeout(() => { p.pending.delete(id); this.log('direct-ack-timeout'); this.drop(p, 'ack-timeout'); resolve('retry'); }, this.#lim.ackMs);
      timer.unref?.();
      p.pending.set(id, { done: (r) => { clearTimeout(timer); resolve(r); }, timer });
      if (!this.write(p, { ...a, i: id })) { clearTimeout(timer); p.pending.delete(id); resolve('retry'); }
    });
  }
  /** Live lane: to one device (hex) or all. true when at least one connected device was handed it. */
  pass(group: string, to: string, frame: Uint8Array): boolean {
    const targets = to === 'all' ? this.usable() : this.usable().filter((p) => p.hex === to);
    let sent = false;
    for (const p of targets) if (this.write(p, { t: 'pass', g: group, f: Buffer.from(frame) })) sent = true;
    return sent;
  }

  // ---------------------------------------------------------------- start / stop
  /** Start listening and discovering. Returns the port. Idempotent. */
  async start(): Promise<number> {
    if (this.#started) return this.#port;
    this.#started = true;
    if (this.#o.startPaused) { this.#active = false; return 0; }
    await this.begin();
    return this.#port;
  }
  // WHY a setting that works live (the same-wifi on/off): on = listen and announce; off = no listener, no discovery, no connection, no socket at all. One carrier object stays, so the link's callbacks stay wired.
  #active = true;
  #toggle: Promise<void> = Promise.resolve();
  /** Is the carrier listening and discovering right now? (False while switched off by the person's setting.) */
  get active(): boolean { return this.#active && this.#started && !this.#stopped; }
  /** Switch listening, discovery and connections on or off. Safe to call in any order; calls run one after another. */
  setActive(on: boolean): Promise<void> {
    const run = this.#toggle.then(() => this.setActiveNow(on), () => this.setActiveNow(on));
    this.#toggle = run.catch(() => { /* benign: the caller of setActive sees the failure; this copy only keeps the queue moving for the next call */ });
    return run;
  }
  private async setActiveNow(on: boolean): Promise<void> {
    if (!this.#started || this.#stopped || on === this.#active) return;
    if (on) { this.#active = true; await this.begin(); this.#change.forEach((cb) => cb()); return; }
    this.#active = false;
    if (this.#recheck) clearInterval(this.#recheck); this.#recheck = null;
    await this.#syncing.catch(() => { /* benign: a failed re-listen is already logged by its caller; this only waits for it to end */ });
    this.#o.discovery?.stop();
    this.#o.knock?.stop();
    for (const p of [...this.#peers.values()]) this.drop(p, 'switched-off');
    for (const sk of this.#sockets) sk.destroy();
    await Promise.all([...this.#servers.values()].map((sv) => new Promise<void>((r) => sv.close(() => r()))));
    this.#servers.clear(); this.#hostsSeen = '';
    this.#change.forEach((cb) => cb());
  }
  private async begin(): Promise<void> {
    // WHY only a successful bind counts as "seen" (review): otherwise the first failed listen is never tried again
    if (await this.syncServers()) this.#hostsSeen = [...this.hostsQuiet()].sort().join(',');
    this.#o.discovery?.start({
      port: () => this.#port,
      // WHY the older ones too, LISTENING only (the last is the one announced): a device that has been off the internet since a removal still announces under an older secret, and someone has to tell it
      secrets: () => [...this.olderSecrets(), ...this.newestSecret()],
      now: () => this.now(),
      found: (h, p, older) => this.dial(h, p, older),
    });
    this.#o.knock?.start((from) => this.heardKnock(from));
    this.sayHere();
    // WHY a periodic membership check: a device removed while connected must lose the path, not only the next handshake.
    // WHY the same tick also looks at the addresses (review N1): a wifi change or a wake from sleep changes which addresses exist, and no event tells this carrier; listening is moved only when the list really changed.
    let ticked = this.now();
    this.#recheck = setInterval(() => {
      // A tick this late means the process was frozen (a phone in the background, a shut lid): coming back counts as a start.
      const gap = this.now() - ticked; ticked = this.now(); if (gap > this.#lim.recheckMs * 2) void this.wake();
      this.revalidate(); void this.refreshIfAddressesChanged(); this.callRemembered();
    }, this.#lim.recheckMs);
    this.#recheck.unref?.();
  }
  #hostsSeen = '';
  readonly #heard = new Set<string>();
  // A member whose first message was refused ONLY because its clock differs from ours by more than the window. Cleared when that member connects, and forgotten after SKEW_TTL_MS without another refusal (it retries every minute or less while the clocks still differ).
  readonly #skew = new Map<string, { seconds: number; at: number }>();
  readonly #skewSeen = new Map<string, { skewMs: number; sent: number; at: number }>();
  // WHY two calls: a call that waited unread while this device slept looks like a slow clock. A wrong clock gives calls sent apart the same
  // difference; calls read together differ by exactly as much as they were sent apart.
  private noteSkew(peer: string, skewMs: number): void {
    const at = this.now(); const sent = at + skewMs; const was = this.#skewSeen.get(peer);
    if (!was || at - was.at > SKEW_TTL_MS || Math.abs(skewMs - was.skewMs) > SKEW_AGREE_MS) { this.#skewSeen.set(peer, { skewMs, sent, at }); return; }
    was.at = at;
    if (Math.abs(sent - was.sent) < SKEW_APART_MS) return;
    this.#skew.set(peer, { seconds: Math.round(skewMs / 1000), at });
    this.#change.forEach((cb) => cb());
  }
  /** The most recent clock-skew refusal still standing: who (hex id) and how many seconds their clock is ahead of ours (negative = behind). null when none. */
  clockSkew(): { peer: string; seconds: number } | null {
    let best: { peer: string; seconds: number; at: number } | null = null;
    for (const [peer, v] of this.#skew) { if (this.now() - v.at > SKEW_TTL_MS) { this.#skew.delete(peer); continue; } if (!best || v.at > best.at) best = { peer, ...v }; }
    return best ? { peer: best.peer, seconds: best.seconds } : null;
  }
  readonly #said = new Set<string>();
  /** One log line per (address, event, reason): the same decision is not repeated every five seconds. */
  private once(ep: string, event: string, why: string): void {
    const k = `${ep}|${event}|${why}`; if (this.#said.has(k)) return;
    if (this.#said.size >= 256) this.#said.clear();
    this.#said.add(k); this.log(`direct-${event}`, { at: this.#told.has(ep) || ep.startsWith('told:') ? 'told' : ep, why });   // (an address a device told this one is never written to the log)
  }
  #retryAt = 0; #retryWait = 0;
  private async refreshIfAddressesChanged(): Promise<void> {
    const sig = [...this.hostsQuiet()].sort().join(',');
    if (sig === this.#hostsSeen || this.now() < this.#retryAt) return;
    // WHY remembered only after a bind that worked (review): storing it first made a failed listen look done, and nothing ever tried again. A failure waits 1 s, then 2, 4 ... up to 30 s before the next try.
    const ok = await this.syncServers();
    if (ok) { this.#hostsSeen = sig; this.#retryWait = 0; this.#retryAt = 0; this.#change.forEach((cb) => cb('addresses')); this.callNow(); this.sayHere(); return; }
    this.#retryWait = Math.min(30_000, this.#retryWait ? this.#retryWait * 2 : 1_000);
    this.#retryAt = this.now() + this.#retryWait;
    this.log('direct-refresh-failed');
  }
  // The address list without the "refused" log line hosts() writes (a polled look must not log every few seconds).
  private hostsQuiet(): string[] {
    const want = typeof this.#o.bindHosts === 'function' ? this.#o.bindHosts() : this.#o.bindHosts;
    const tailnet = tailnetAddresses();
    return want.filter((h) => isPrivateAddress(h) || tailnet.includes(h) || (this.#o.allowLoopback === true && isLoopback(h)));
  }
  /** The wifi changed: listen on the interfaces that exist now. */
  async refreshInterfaces(): Promise<void> { if (this.#started && !this.#stopped) await this.syncServers(); }
  private hosts(): string[] {
    const want = typeof this.#o.bindHosts === 'function' ? this.#o.bindHosts() : this.#o.bindHosts;
    const tailnet = tailnetAddresses();
    return want.filter((h) => {
      const ok = isPrivateAddress(h) || tailnet.includes(h) || (this.#o.allowLoopback === true && isLoopback(h));
      if (!ok) this.log('direct-bind-refused'); // WHY refused loudly: a public or other VPN address must never get a listener
      return ok;
    });
  }
  // WHY one at a time (review): a wake from sleep and the 5 s look can both ask to re-listen; two runs interleaving at their awaits could bind the same address twice or leave a listener nobody tracks.
  #syncing: Promise<boolean> = Promise.resolve(true);
  /** Listen on the addresses wanted now and stop listening on the others. true = every wanted address is bound. */
  private syncServers(): Promise<boolean> {
    const run = this.#syncing.then(() => this.syncServersNow(), () => this.syncServersNow());
    this.#syncing = run;
    return run;
  }
  private async syncServersNow(): Promise<boolean> {
    if (this.#stopped || !this.#active) return true;
    const want = new Set(this.hosts());
    for (const [h, s] of this.#servers) if (!want.has(h)) { s.close(); this.#servers.delete(h); }
    let all = true;
    for (const h of want) {
      if (this.#servers.has(h)) continue;
      const bind = async (port: number): Promise<net.Server> => {
        const s = net.createServer((sock) => this.accept(sock));
        s.on('error', () => this.log('direct-listen-error'));
        await new Promise<void>((resolve, reject) => { s.once('error', reject); s.listen(port, h, () => { s.off('error', reject); resolve(); }); });
        return s;
      };
      let s: net.Server;
      try {
        const usual = this.#servers.size ? this.#port : (this.#o.port ?? this.usualPort(h) ?? this.#port);
        try { s = await bind(usual); }
        // WHY a fallback port only when nothing is listening yet (review): the old port may now belong to another program; with no listener left, a fresh one is better than none. With others still bound the announced port must stay.
        catch (e) { if (['EADDRINUSE', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '') && this.#servers.size === 0 && usual !== 0) { this.#port = 0; s = await bind(0); } else throw e; }
      } catch { this.log('direct-listen-failed'); all = false; continue; }
      // WHY checked after the wait: stop() may have run while this listen was in flight; a listener must not outlive it
      if (this.#stopped) { s.close(); continue; }
      if (!this.#servers.size) this.#port = (s.address() as net.AddressInfo).port;
      this.#servers.set(h, s);
    }
    return all;
  }
  /** WHY made and not picked: the same after every start on the same home network, so the address the others remember still answers. WHY from a secret of this device and the network: nobody watching can follow it from one network to another. */
  private usualPort(host: string): number | null {
    const mark = networkMark(host); if (!mark) return null;
    const [ip, mask] = mark.v4.split('/');
    const range = ip.split('.').map((x, i) => Number(x) & Number(mask.split('.')[i])).join('.');
    return 21_000 + createHash('sha256').update('youcoded-mesh/v1/listen-port\0').update(this.#o.identity.signSeed).update(`${range}/${mask}`).digest().readUInt16BE(0) % 10_000;
  }
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#recheck) clearInterval(this.#recheck);
    await this.#syncing.catch(() => { /* benign: a failed re-listen is already logged by its caller; stop() only waits for it to end */ });   // WHY: let a listen already in flight finish (it closes itself, see syncServersNow) before the listeners are counted
    this.#o.discovery?.stop();
    this.#o.knock?.stop();
    for (const p of [...this.#peers.values()]) this.drop(p, 'stopped');
    for (const s of this.#sockets) s.destroy();
    await Promise.all([...this.#servers.values()].map((s) => new Promise<void>((r) => s.close(() => r()))));
    this.#servers.clear();
  }
  /** TEST CONTROL (through the service): cut every connection as a network failure would; nothing redials unless discovery or a caller does. */
  /** After a sleep: drop the connections silent longer than the pings allow, and start over (no pause after a failure, the remembered devices called again). */
  revive(): void { this.#aloneSlot = -1; this.#retry.clear(); for (const p of [...this.#peers.values()]) if (this.now() - p.lastRx > this.#lim.pingMs * 1.5) this.drop(p, 'woke'); }
  dropAll(): void { for (const p of [...this.#peers.values()]) this.drop(p, 'cut'); }
  /** Close every connection to a device that is no longer a current member. */
  revalidate(): void {
    for (const p of [...this.#peers.values()]) if (!this.#o.signKeyFor(p.chan.peer)) this.drop(p, 'removed');
    let gone = false;
    for (const hex of [...this.#last.keys()]) if (!this.#o.signKeyFor(Buffer.from(hex, 'hex'))) gone = this.#last.delete(hex);
    if (gone) this.#o.remembered?.save([...this.#last]);
  }

  // ---------------------------------------------------------------- the two sides of a handshake
  /** `local`: the address of this device the connection is on. A Tailscale address takes callers from Tailscale's range only, every other one private callers only. */
  private okCaller(addr: string | undefined, local: string | undefined): boolean {
    if (!addr) return false;
    if (this.#o.allowLoopback === true && isLoopback(addr)) return true;
    return local && tailnetAddresses().includes(local) ? isTailnetRange(addr) : isPrivateAddress(addr);
  }
  private track(sock: net.Socket): void {
    this.#sockets.add(sock);
    sock.setNoDelay(true);
    sock.on('error', () => { /* benign: a reset or refused connection ends this socket, which its close handler handles */ });
    sock.on('close', () => this.#sockets.delete(sock));
  }
  private deps() { return { identity: this.#o.identity, signKeyFor: this.#o.signKeyFor }; }

  private accept(sock: net.Socket): void {
    this.track(sock);
    const addr = sock.remoteAddress?.replace(/^::ffff:/, '');
    // Refused BEFORE any read: not a private caller, or too many handshakes already (W-3).
    if (!this.okCaller(addr, sock.localAddress?.replace(/^::ffff:/, '')) || this.#stopped || !this.#active || (this.#pre.get(addr as string) ?? 0) >= this.#lim.perAddress || this.#preTotal >= this.#lim.global) { sock.destroy(); return; }
    const a = addr as string;
    this.#pre.set(a, (this.#pre.get(a) ?? 0) + 1); this.#preTotal++;
    // Two clocks: a short one for the whole first message (idle callers are dropped fast), a longer one for the finish. A caller counts as "raw" until
    // its first message passes the keyed check; only then does it take one of the few real-work slots (review F4).
    let raw = true; let keyed = false;
    const releaseRaw = (): void => { if (!raw) return; raw = false; const c = (this.#pre.get(a) ?? 1) - 1; if (c <= 0) this.#pre.delete(a); else this.#pre.set(a, c); this.#preTotal--; };
    const releaseKeyed = (): void => { if (keyed) { keyed = false; this.#keyed--; } };
    const finish = (): void => { releaseRaw(); releaseKeyed(); clearTimeout(first); clearTimeout(deadline); };
    const first = setTimeout(() => { if (raw) { finish(); sock.destroy(); } }, this.#lim.firstMs);
    first.unref?.();
    const deadline = setTimeout(() => { finish(); sock.destroy(); }, this.#lim.handshakeMs);
    deadline.unref?.();
    const resp = new Responder(this.deps(), candidateSlotKeys(this.newestSecret(), this.now()), this.now(), this.#replay);
    let buf = Buffer.alloc(0);
    let stage: 'm1' | 'm3' = 'm1';
    const fail = (e: unknown): void => {
      this.log('direct-inbound-refused', { why: e instanceof HandshakeRefused ? e.code : 'error' });
      // the refusal really was about time, from a member whose own signature held: remember it for the state (see clockSkew())
      if (e instanceof HandshakeRefused && e.code === 'stale' && e.detail) this.noteSkew(e.detail.peer.toString('hex'), e.detail.skewMs);
      finish(); sock.destroy();
    };
    const onData = (d: Buffer): void => {
      buf = Buffer.concat([buf, d]);
      try {
        if (stage === 'm1') {
          if (buf.length > M1_BYTES) throw new HandshakeRefused('bad-length'); // WHY: more than the one fixed message is not a handshake
          if (buf.length < M1_BYTES) return;
          if (this.#keyed >= this.#lim.keyedGlobal) throw new HandshakeRefused('bad-proof'); // (all real-work slots busy: refused before the work)
          const m2 = resp.m1(buf); buf = Buffer.alloc(0); stage = 'm3';
          releaseRaw(); keyed = true; this.#keyed++; clearTimeout(first);
          sock.write(m2);
        } else {
          if (buf.length < M3_BYTES) return;
          // WHY more than M3 is allowed here (and not at M1): the initiator may send its first record right behind M3 in the same packet; those bytes are
          // only read AFTER M3 verified, and are encrypted records, so nothing unauthenticated is parsed.
          const chan = resp.m3(buf.subarray(0, M3_BYTES)); const rest = buf.subarray(M3_BYTES); buf = Buffer.alloc(0);
          sock.off('data', onData); finish();
          this.adopt(sock, chan, false, null, rest);
        }
      } catch (e) { fail(e); }
    };
    sock.on('data', onData);
    sock.on('close', finish);
  }
  /** The current set secret only: it alone opens the direct door and keys the announcements (a removed device never receives it). */
  private newestSecret(): Buffer[] {
    const label = this.#o.currentLabel(); const secret = label === null ? undefined : this.#o.secrets().get(label);
    return secret ? [secret] : [];
  }

  private olderSecrets(): Buffer[] {
    const current = this.#o.currentLabel();
    return current === null ? [] : [...this.#o.secrets()].filter(([label]) => label !== current).map(([, s]) => s);
  }

  // ---------------------------------------------------------------- told where a device is (where.ts)
  readonly #punch = new Map<string, { port: number; at: number }>();
  readonly #punching = new Set<string>();
  readonly #told = new Set<string>();
  // WHY remembered: a firewalled computer can be reached only by a told address, and with the server unreachable nobody tells it again.
  readonly #last = new Map<string, Remembered>();
  #aloneSlot = -1;
  /** While a device told about is not connected, call it again each minute. WHY on the clock's minute: two firewalls let the calls through only when both devices call at once. */
  private callRemembered(): void {
    const slot = Math.floor(this.now() / ALONE_RETRY_MS);
    if (slot === this.#aloneSlot) return;
    this.#aloneSlot = slot;
    // WHY only on the network it was told on: the same private addresses exist elsewhere, and a stranger holding one must not be called.
    for (const [hex, r] of [...this.#last]) {
      if (this.now() - r.at > FORGET_MS) { this.#last.delete(hex); this.#o.remembered?.save([...this.#last]); continue; }
      const local = sameNetworkPair(this.hostsQuiet(), r.where.hosts, this.#o.allowLoopback === true)?.local;
      const here = local ? networkMark(local) : null;
      if (this.hasPeer(hex)) continue;
      const same = !!here && sameNetworkMark(r.net, here);
      const tail = tailnetPair(this.hostsQuiet(), r.where.hosts);
      this.log('direct-recall', { why: same || tail ? 'calling' : here ? 'other-network' : 'network-unknown' });
      if (same && r.mine) {
        const ports = portsForMinute(r.where.punch, r.mine, slot);
        this.call(hex, { ...r.where, punch: ports.theirs }, ports.mine);
      } else if (tail) this.call(hex, { ...r.where, hosts: [tail.remote] }, undefined);
    }
  }
  /** Call every remembered device that is not connected now, without waiting for the minute. */
  private callNow(): void { this.#aloneSlot = -1; this.callRemembered(); }
  /** This device started using the network again (woke, came to the front): listen afresh, call, and say so. */
  async wake(): Promise<void> {
    if (this.#stopped || !this.#started) return;
    if (!this.#active) return this.refreshInterfaces();
    this.revive();
    // WHY the listeners are opened again: an iPhone can leave a sleeping app's listener looking open and answering nothing
    // (in turn with any other change to the listeners)
    // (forgotten as seen: a listener that fails to open again is then tried again by the five-second look)
    this.#syncing = this.#syncing.then(() => true, () => true).then(() => { for (const s of this.#servers.values()) s.close(); this.#servers.clear(); this.#hostsSeen = ''; return true; });
    await this.refreshInterfaces();
    if (this.#stopped || !this.#active) return;
    this.callNow();
    this.#o.knock?.start((from) => this.heardKnock(from));
    this.sayHere();
  }
  // WHY only with another device remembered: with nobody to call back there is nothing to ask for, and on an iPhone asking brings up the system's home-network question
  private sayHere(): void { if (this.#last.size) { this.#knocked = this.now(); this.#o.knock?.send(); } }
  #knocked = 0;
  readonly #knockFrom = new Map<string, number>();
  #strangers = { minute: 0, calls: 0 };
  /** A device on this network just said "I am here" from `from`. It may be anybody: all it gets is a call that only a member can answer. */
  private heardKnock(from: string): void {
    const at = this.now();
    if (this.#stopped || !this.#active || !sameNetworkPair(this.hostsQuiet(), [from], this.#o.allowLoopback === true)) return;
    if (this.hostsQuiet().includes(from) && this.#o.allowLoopback !== true) return;   // (our own knock, looped back)
    if (at - (this.#knockFrom.get(from) ?? -Infinity) < 700) return;
    if (this.#knockFrom.size >= 64) this.#knockFrom.clear();
    this.#knockFrom.set(from, at);
    // WHY the mark, as for the minute calls: only on the network a device was told on; anywhere else a stranger could ask to be called
    const local = sameNetworkPair(this.hostsQuiet(), [from], this.#o.allowLoopback === true)!.local;
    const here = networkMark(local);
    const around = here ? [...this.#last].filter(([, r]) => sameNetworkMark(r.net, here)) : [];
    if (!around.length) return;
    // WHY only a silent one: a device that was asleep no longer holds its old connection, which would stand in the way of the new one; a connection that is in use is never cut by a knock
    for (const p of [...this.#peers.values()]) if (p.sock.remoteAddress?.replace(/^::ffff:/, '') === from && at - p.lastRx > this.#lim.pingMs * 1.5) this.drop(p, 'came-back');
    const known = around.some(([, r]) => r.where.hosts.includes(from));
    if (!known) {
      // WHY few: an address nobody has told us about is called only in case a device of ours moved there
      if (at - this.#strangers.minute > 60_000) this.#strangers = { minute: at, calls: 0 };
      if (++this.#strangers.calls > 10) return;
    }
    for (const [hex, r] of around) {
      if (this.hasPeer(hex) || (known && !r.where.hosts.includes(from))) continue;
      const slot = Math.floor(at / ALONE_RETRY_MS);
      // (no call from the named port to an address nobody told: that try is kept for the real one)
      const ports = known && r.mine ? portsForMinute(r.where.punch, r.mine, slot) : null;
      this.call(hex, { ...r.where, hosts: [from], punch: ports?.theirs ?? r.where.punch }, ports?.mine);
    }
    // WHY said back (not to every knock): when the other side has a firewall too, both must call at the same moment
    if (at - this.#knocked > 3_000) this.sayHere();
  }
  /** What to tell `peerHex` about reaching this device; null while nothing is listening. */
  whereFor(peerHex: string, ask: boolean): Where | null {
    if (this.#stopped || !this.#active || !this.#port) return null;
    const all = this.hostsQuiet().filter((h) => h.includes('.'));
    const hosts = [...all.filter((h) => !isTailnetRange(h)).slice(0, MAX_WHERE_HOSTS - 1), ...all.filter(isTailnetRange).slice(0, 1)];   // (a place is kept for the Tailscale one)
    if (!hosts.length) return null;
    // WHY kept for half a minute: both devices may ask at once, and each must go on naming the same port for this round
    let p = this.#punch.get(peerHex);
    if (!p || this.now() - p.at > PUNCH_PORT_MS) { p = { port: 20_000 + random(2).readUInt16BE() % 40_000, at: this.now() }; this.#punch.set(peerHex, p); }
    return { hosts, port: this.#port, punch: p.port, ask };
  }
  /** A device said where it is: call it (which works when its side can be called), and also call it from the port named to it, at the moment it does the same (which works when neither side can). One try each. */
  reach(peerHex: string, w: Where): void {
    const mine = this.#punch.get(peerHex)?.port;
    const local = sameNetworkPair(this.hostsQuiet(), w.hosts, this.#o.allowLoopback === true)?.local;
    // (an empty mark: known by Tailscale only, so no home network ever matches it)
    const net = (local ? networkMark(local) : null) ?? (tailnetPair(this.hostsQuiet(), w.hosts) ? { v4: '', v6: [] } : null);
    if (net && this.#o.signKeyFor(Buffer.from(peerHex, 'hex'))) { this.#last.set(peerHex, { where: w, mine, net, at: this.now() }); this.#o.remembered?.save([...this.#last]); }
    this.call(peerHex, w, mine);
  }
  private call(peerHex: string, w: Where, mine: number | undefined): void {
    if (this.#stopped || !this.#active || this.hasPeer(peerHex) || !this.#o.signKeyFor(Buffer.from(peerHex, 'hex'))) return;
    const tail = tailnetPair(this.hostsQuiet(), w.hosts);
    if (tail) { this.#told.add(`${tail.remote}:${w.port}`); this.#retry.delete(`${tail.remote}:${w.port}`); this.dial(tail.remote, w.port); }
    const pair = sameNetworkPair(this.hostsQuiet(), w.hosts, this.#o.allowLoopback === true);
    if (!pair) return;
    const direct = `${pair.remote}:${w.port}`; this.#told.add(direct);
    // WHY the pause after a failure does not apply: these calls are already once a minute or on news from that device, and a pause of a full minute outlasted every second one.
    this.#retry.delete(direct);
    this.dial(pair.remote, w.port);
    // WHY one at a time per PORT, not per device: a call made just after start is still waiting when the minute turns, and must not swallow the call for the new minute.
    const punch = `${peerHex} ${mine}`;
    if (!mine || this.#punching.has(punch)) return;
    this.#punching.add(punch);
    const lower = this.#o.identity.deviceId.compare(Buffer.from(peerHex, 'hex')) < 0;
    const sock = net.connect({ host: pair.remote, port: w.punch, localAddress: pair.local, localPort: mine });
    // WHY every outcome logged: a missed call leaves no other trace, and the two computers' lines together say which side did not call.
    let end = 'no-answer'; sock.on('error', (e) => { end = (e as NodeJS.ErrnoException).code ?? 'error'; });
    sock.once('connect', () => { end = 'connected'; });
    sock.once('close', () => { this.#punching.delete(punch); this.log('direct-punch-end', { why: end }); });
    // WHY long enough for several of the system's own re-sends (1 s, 3 s, 7 s): the first call of whichever side is earlier is dropped by the other's firewall
    const give = setTimeout(() => { if (sock.connecting) sock.destroy(); }, PUNCH_MS);
    give.unref?.();
    sock.once('connect', () => clearTimeout(give));
    const ep = `told:${peerHex.slice(0, 8)}`;
    if (lower) { this.initiate(sock, ep, undefined, PUNCH_MS + this.#lim.handshakeMs); return; }
    sock.on('error', () => { /* benign: nobody called back; the relay carries on */ });
    this.#sockets.add(sock); sock.once('close', () => this.#sockets.delete(sock));   // (so that switching off ends a call still being made)
    sock.once('connect', () => this.accept(sock));
  }

  /** Offer an address to try. Called by discovery. Does nothing for an address we are connected to, dialling, or recently failed on. */
  /** `older`: the device there holds only an earlier secret. It is connected to just long enough to be told of the removals (`greet`); nothing else goes to it. */
  dial(host: string, port: number, older?: Uint8Array): void {
    const ep = `${host}:${port}`;
    const reachable = isTailnetRange(host) ? tailnetAddresses().length > 0 : this.okCaller(host, undefined);
    if (this.#stopped || !this.#active || this.#dialing.has(ep) || !reachable) return;
    // WHY our own announcement is not dialled (two-computer run 9): the multicast group loops our own packets back, so every announcement we made was "heard" and dialled, and the handshake then refused it as `self` every
    // retry (about every 15 s). That filled the log with refusals and hid whether the OTHER device was ever heard. Own = one of the addresses we listen on, at the port we listen on.
    if (port === this.#port && this.hostsQuiet().includes(host)) return;
    // WHY logged once per address (so a rig can see discovery working): "heard <address>" is the first sign of another device; the id is only known after the handshake ("direct-connected").
    if (!this.#heard.has(ep)) { if (this.#heard.size >= 64) this.#heard.clear(); this.#heard.add(ep); this.log('direct-heard', { at: this.#told.has(ep) ? 'told' : ep }); }
    // WHY every reason for NOT dialling is said once (two-computer run 8c): after "heard" nothing more was logged, so a rig could not tell "decided not to" from "tried and the network ate it". There is no "dial only when needed" rule:
    // an address that is heard is dialled unless one of these holds.
    for (const p of this.#peers.values()) if (p.endpoint === ep) { this.once(ep, 'not-dialling', 'already-connected'); return; }
    const r = this.#retry.get(ep);
    // WHY the pause can never be longer than its own cap: a clock set BACK after the failure (the very fix for clock skew) would otherwise leave the wait many minutes long
    if (r && this.now() < r.until && r.until - this.now() <= 60_000) { this.once(ep, 'not-dialling', 'waiting-after-failure'); return; }
    if (this.#dialing.size >= 8) { this.once(ep, 'not-dialling', 'too-many-dials-at-once'); return; }
    this.#dialing.add(ep);
    const newest = older ? Buffer.from(older) : this.newestSecret()[0];
    if (!newest) { this.#dialing.delete(ep); this.once(ep, 'not-dialling', 'no-set-secret-yet'); return; }
    this.initiate(net.connect({ host, port }), ep, older, this.#lim.handshakeMs);
  }
  /** The calling side of the handshake on a connection being made. */
  private initiate(sock: net.Socket, ep: string, older: Uint8Array | undefined, limitMs: number): void {
    const newest = older ? Buffer.from(older) : this.newestSecret()[0];
    if (!newest) { sock.destroy(); this.#dialing.delete(ep); return; }
    let why = 'no-answer';   // the reason this try ends with, if it fails: the socket's own error code, or what the handshake refused
    this.once(ep, 'dialling', 'started');
    const ini = new Initiator(this.deps(), newest, this.now());
    const r = this.#retry.get(ep);
    this.track(sock);
    let buf = Buffer.alloc(0);
    let m3: Buffer | null = null;
    let finished = false;
    const end = (ok: boolean): void => {
      if (finished) return; finished = true; clearTimeout(deadline); this.#dialing.delete(ep);
      if (ok) { this.#retry.delete(ep); this.once(ep, 'dial-succeeded', 'link'); return; }
      this.once(ep, 'dial-failed', why);   // (the firewall case shows here: a dropped connection attempt ends as `no-answer`, a refused one as ECONNREFUSED)
      const wait = Math.min(60_000, (r?.wait ?? this.#lim.dialRetryMs / 2) * 2);
      this.#retry.set(ep, { until: this.now() + wait, wait });
      sock.destroy();
    };
    const deadline = setTimeout(() => end(false), limitMs);
    deadline.unref?.();
    sock.on('error', (e) => { why = (e as NodeJS.ErrnoException).code ?? 'error'; });
    sock.on('connect', () => { try { sock.write(ini.m1()); } catch { end(false); } });
    const onData = (d: Buffer): void => {
      buf = Buffer.concat([buf, d]);
      try {
        if (buf.length < M2_BYTES) return;
        m3 = ini.m2(buf.subarray(0, M2_BYTES)); const rest = buf.subarray(M2_BYTES); sock.write(m3);
        sock.off('data', onData);
        const chan = ini.channel(m3);
        end(true);
        this.adopt(sock, chan, true, ep, rest, older !== undefined);
      } catch (e) { why = e instanceof HandshakeRefused ? e.code : 'error'; this.log('direct-outbound-refused', { why }); end(false); }
    };
    sock.on('data', onData);
    sock.on('close', () => end(false));
  }

  // ---------------------------------------------------------------- after the handshake
  private adopt(sock: net.Socket, chan: Channel, weDialed: boolean, endpoint: string | null, leftover: Buffer = Buffer.alloc(0), newsOnly = false): void {
    if (chan.peer.equals(this.#o.identity.deviceId)) { sock.destroy(); return; }
    this.#skewSeen.delete(chan.peer.toString('hex'));
    if (this.#skew.delete(chan.peer.toString('hex'))) this.#change.forEach((cb) => cb());   // a handshake with that device worked: its clock is fine now
    const p = new Peer(sock, chan, weDialed, endpoint, this.now());
    p.newsOnly = newsOnly;
    const old = this.#peers.get(p.hex);
    if (old) {
      // Two connections to the same device (both sides dialled at once): keep the one the LOWER id started, so both ends keep the same one. Same direction twice: the newer.
      const lower = this.#o.identity.deviceId.compare(chan.peer) < 0;
      const startedByLower = (x: Peer): boolean => (x.weDialed ? lower : !lower);
      const keepNew = startedByLower(p) || !startedByLower(old);
      if (!keepNew) { sock.destroy(); return; }
      this.drop(old, 'duplicate');
    }
    this.#peers.set(p.hex, p);
    const kept = this.#last.get(p.hex);
    if (kept) { kept.at = this.now(); this.#o.remembered?.save([...this.#last]); }
    const chunks: Buffer[] = []; let have = 0;
    // WHY `need` and a timer (review N4): the packets of a record are joined ONCE, when the whole record is here (it used to re-join on every packet: quadratic CPU for an 8 MB record sent in tiny pieces),
    // and a record that has begun must finish within recordMs, so a slow trickle cannot hold memory for the idle window.
    let need = 4; let recTimer: NodeJS.Timeout | null = null;
    const clearRec = (): void => { if (recTimer) { clearTimeout(recTimer); recTimer = null; } };
    const feed = (d: Buffer): void => {
      p.lastRx = this.now(); chunks.push(d); have += d.length;
      try {
        for (;;) {
          if (have < need) { if (have > 0 && !recTimer) { recTimer = setTimeout(() => { this.log('direct-record-too-slow'); this.drop(p, 'record-too-slow'); }, this.#lim.recordMs); recTimer.unref?.(); } return; }
          const head = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
          chunks.length = 0; chunks.push(head);
          const len = head.readUInt32BE(0);
          if (len < 16 || len > MAX_RECORD_BYTES) throw new RangeError('record length'); // WHY before reading the body: a hostile length must not make us wait for or allocate gigabytes
          need = 4 + len;
          if (have < need) { if (!recTimer) { recTimer = setTimeout(() => { this.log('direct-record-too-slow'); this.drop(p, 'record-too-slow'); }, this.#lim.recordMs); recTimer.unref?.(); } return; }
          const rec = head.subarray(4, 4 + len);
          const rest = head.subarray(4 + len);
          chunks.length = 0; if (rest.length) chunks.push(rest); have = rest.length; need = 4; clearRec();
          this.onRecord(p, parseAsk(p.chan.open(rec)));
        }
      } catch { this.log('direct-protocol-error'); clearRec(); this.drop(p, 'protocol-error'); }
    };
    p.stopRec = clearRec;
    sock.on('data', feed);
    sock.on('close', () => this.drop(p, 'closed'));
    p.ping = setInterval(() => {
      if (this.now() - p.lastRx > this.#lim.idleMs) { this.drop(p, 'idle'); return; }
      this.write(p, { t: 'ping' });
    }, this.#lim.pingMs);
    p.ping.unref?.();
    this.log('direct-connected', { peer: p.hex.slice(0, 8) });
    // WHY first, ahead of everything this connection will carry: a removal must reach a device before its chats go on to the removed one
    for (const g of this.#o.greet?.(p.hex) ?? []) this.write(p, { t: 'pass', g: g.group, f: g.frame });
    if (newsOnly) { const t = setTimeout(() => this.drop(p, 'told'), this.#lim.newsMs); t.unref?.(); }
    if (leftover.length) feed(leftover);
    this.#conn.forEach((cb) => cb());
    this.#change.forEach((cb) => cb());
  }
  private write(p: Peer, a: Ask): boolean {
    if (p.closed) return false;
    try {
      const rec = p.chan.seal(encodeAsk(a));
      return p.sock.write(Buffer.concat([u32(rec.length), rec])) || true;
    } catch { this.drop(p, 'write-failed'); return false; }
  }
  private drop(p: Peer, why: string): void {
    if (p.closed) return;
    p.closed = true;
    if (p.ping) clearInterval(p.ping);
    p.stopRec?.();
    p.sock.destroy();
    for (const e of p.pending.values()) { clearTimeout(e.timer); e.done('retry'); } // a hold in flight fails; the link offers the same bytes again
    p.pending.clear();
    if (this.#peers.get(p.hex) === p) { this.#peers.delete(p.hex); this.log('direct-disconnected', { why }); this.#change.forEach((cb) => cb()); }
  }
  private onRecord(p: Peer, a: Ask): void {
    if (a.t === 'ping') return;
    if (a.t === 'ack') { const e = p.pending.get(a.i); if (e) { p.pending.delete(a.i); e.done(a.r); } return; }
    if (a.t === 'pass') { this.#pass.forEach((cb) => cb(a.g, p.hex, a.f)); return; }
    // A hold: answered in the order received, one at a time, so acknowledgements keep the sender's order.
    if (p.queued >= MAX_INBOUND_QUEUE) throw new RangeError('queue');
    // WHY counted across all connections (review N4): the per-connection queue alone allowed 256 x 8 MB from one peer; over the total, this connection is dropped and the sender offers again
    const size = a.f.length;
    if (this.#held + size > this.#lim.heldBytes) { this.log('direct-held-over-limit'); throw new RangeError('held bytes'); }
    this.#held += size;
    p.queued++;
    p.chain = p.chain.then(async () => {
      let r: 'kept' | 'retry' = 'retry';
      try { r = this.#acceptor && (await this.#acceptor(a.g, a.f, p.hex)) ? 'kept' : 'retry'; } catch (cause) { reportFailure({ what: 'accept a frame handed over on the direct path (the sender offers it again)', cause, where: 'mesh.direct' }); }
      p.queued--; this.#held -= size;
      this.write(p, { t: 'ack', i: a.i, r });
    });
  }
}
