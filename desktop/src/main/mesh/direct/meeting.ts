// The LOCAL MEETING POINT for pairing on the same wifi (design 5.1: "The meeting point is on the relay, or on the local network once same-wifi
// exists. It stores nothing"; threat model W-7: same requirements as P-1 to P-4, never reachable from outside the local subnet).
//
// It is the relay's meeting point (meeting-client.ts) with a TCP socket on the host device in place of the relay: a short-lived pipe for the
// pairing exchange between exactly two devices. It moves BYTES; the pairing's own key agreement (pair-flow.ts, the code's secret part) decides
// everything that matters, so a hostile pipe can drop or delay a pairing but never complete one. Same event surface as MeetingClient so the
// service can use either:  host: 'peer' {state, gen}, 'message' {gen, bytes}, 'closed';  guest: connect() -> {gen, peer}, 'message', 'ended', 'closed'.
//
// HOW THE GUEST FINDS THE HOST: the typed code's MEETING part (the part that is not secret enough to guess a pairing, only to find a room) keys a
// discovery announcement exactly like a set secret does (discovery.ts); a guest that knows the code can recognise it, nobody else can. The
// meeting key is derived with its own label, so it is not the relay's meeting id (which the relay sees).
//
// RULES: listens only on private-range addresses and only while a pairing is open; one guest at a time (a second is hung up on); the first
// message is one fixed-size proof, 5-second deadline; messages are at most 64 KiB; a meeting ends when asked or after its lifetime.
import { EventEmitter } from 'events';
import net from 'net';
import { LABEL, concat, ctEqual, hmacSha256, random, sha256, u32, utf8 } from '../crypto/bytes';
import { type Discovery, isLoopback, isPrivateAddress } from './discovery';

export const MEETING_MAX_MESSAGE = 64 * 1024;
const CHALLENGE_BYTES = 16; // host -> guest, first, fresh per connection
const HELLO_BYTES = 48;     // guest -> host: guestNonce(16) | mac(32) over the host's challenge AND the guest's nonce
const ACK_BYTES = 32;
/** How long an unproven caller may hold a socket. WHY 2 s (review N2): a real guest sends its proof the moment it sees the challenge, so 5 s only helped idle holders. */
export const MEETING_HANDSHAKE_MS = 2_000;
/** How many unproven sockets (one per address) the host keeps at once. WHY more than 4 and with eviction (review N2): four addresses holding idle sockets used to block every real guest for the whole meeting. */
export const MEETING_MAX_UNPROVEN = 16;

export const localMeetingKey = (meetingPart: Uint8Array): Buffer => sha256(utf8(`${LABEL}direct/local-meet\0`), meetingPart);
// WHY the host speaks first (review F16): a hello that only covered a guest-chosen number could be recorded and replayed to take the guest's seat. Now the proof covers
// a challenge the host made for THIS connection, so a recorded hello is useless on any other connection.
const hello = (key: Buffer, challenge: Buffer, nonce: Buffer): Buffer => hmacSha256(key, concat(utf8('hello'), challenge, nonce));
const ackOf = (key: Buffer, challenge: Buffer, nonce: Buffer): Buffer => hmacSha256(key, concat(utf8('ack'), challenge, nonce));

export interface LocalMeetingOptions {
  meetingPart: Uint8Array;
  /** Private-range addresses to listen on (privateInterfaceAddresses()). */
  bindHosts: string[];
  /** TESTS ONLY. */
  allowLoopback?: boolean;
  discovery?: Discovery | null;
  lifetimeMs?: number;
  handshakeMs?: number;
  now?: () => number;
  log?: (event: string, fields?: Record<string, string | number | boolean>) => void;
}
const okAddr = (a: string | undefined, loop: boolean): boolean => !!a && (isPrivateAddress(a.replace(/^::ffff:/, '')) || (loop && isLoopback(a)));

/** Reads `u32 length | bytes` records from a socket; a length over the cap, or zero, ends the connection before the bytes are awaited. */
function records(sock: net.Socket, onMessage: (b: Buffer) => void, bad: () => void, first?: Buffer): void {
  let buf: Buffer = first ?? Buffer.alloc(0);
  const pump = (): void => {
    for (;;) {
      if (buf.length < 4) return;
      const len = buf.readUInt32BE(0);
      if (len === 0 || len > MEETING_MAX_MESSAGE) { bad(); return; }
      if (buf.length < 4 + len) return;
      const msg = Buffer.from(buf.subarray(4, 4 + len)); buf = buf.subarray(4 + len);
      onMessage(msg);
    }
  };
  sock.on('data', (d: Buffer) => { buf = Buffer.concat([buf, d]); pump(); });
  if (buf.length) pump();
}
const frame = (b: Uint8Array): Buffer => concat(u32(b.length), b);

export class LocalMeetingHost extends EventEmitter {
  readonly #o: LocalMeetingOptions;
  readonly #key: Buffer;
  readonly #servers: net.Server[] = [];
  readonly #socks = new Set<net.Socket>();
  #guest: net.Socket | null = null;
  #gen = 0;
  #port = 0;
  #closed = false;
  #life: NodeJS.Timeout | null = null;
  /** Unproven sockets by address, oldest first (a Map keeps insertion order): at most one per address, so the oldest can be dropped to make room. */
  readonly #pre = new Map<string, net.Socket>();
  constructor(o: LocalMeetingOptions) { super(); this.#o = o; this.#key = localMeetingKey(o.meetingPart); }
  get port(): number { return this.#port; }
  async start(): Promise<number> {
    for (const h of this.#o.bindHosts) {
      if (!okAddr(h, this.#o.allowLoopback === true)) { this.#o.log?.('local-meeting-bind-refused'); continue; }
      const s = net.createServer((sock) => this.accept(sock));
      s.on('error', () => this.#o.log?.('local-meeting-listen-error'));
      try { await new Promise<void>((res, rej) => { s.once('error', rej); s.listen(this.#port, h, () => { s.off('error', rej); res(); }); }); } catch { continue; }
      if (!this.#port) this.#port = (s.address() as net.AddressInfo).port;
      this.#servers.push(s);
    }
    if (!this.#port) throw new Error('local-meeting-no-address');
    this.#o.discovery?.start({ port: () => this.#port, secrets: () => [this.#key], now: this.#o.now ?? Date.now, found: () => { /* the host does not dial */ } });
    this.#life = setTimeout(() => this.close(), this.#o.lifetimeMs ?? 5 * 60_000);
    this.#life.unref?.();
    return this.#port;
  }
  private accept(sock: net.Socket): void {
    this.#socks.add(sock);
    sock.on('error', () => { /* benign: a reset ends this socket; the close handler cleans up */ });
    sock.on('close', () => { this.#socks.delete(sock); });
    // One guest at a time, private callers only, and ONE unproven connection per address (review F17: one idle address used to lock everyone out).
    const addr = sock.remoteAddress ?? '';
    if (this.#closed || this.#guest || this.#pre.has(addr) || !okAddr(sock.remoteAddress, this.#o.allowLoopback === true)) { sock.destroy(); return; }
    // WHY the oldest is dropped when full (review N2): a newcomer from a fresh address is as likely a real guest as an attacker; letting idle holders keep their seats let a few addresses starve pairing.
    // Each address still holds at most one seat, so an attacker needs as many addresses as seats AND must keep reconnecting faster than real guests arrive.
    while (this.#pre.size >= MEETING_MAX_UNPROVEN) { const [oldAddr, oldSock] = this.#pre.entries().next().value as [string, net.Socket]; this.#pre.delete(oldAddr); oldSock.destroy(); }
    this.#pre.set(addr, sock);
    let proven = false; let released = false;
    const release = (): void => { if (!released) { released = true; if (this.#pre.get(addr) === sock) this.#pre.delete(addr); } };
    sock.on('close', release);
    const deadline = setTimeout(() => { if (!proven) { release(); sock.destroy(); } }, this.#o.handshakeMs ?? MEETING_HANDSHAKE_MS);
    deadline.unref?.();
    const challenge = random(CHALLENGE_BYTES);
    sock.write(challenge);
    let buf = Buffer.alloc(0);
    const onData = (d: Buffer): void => {
      buf = Buffer.concat([buf, d]);
      if (buf.length < HELLO_BYTES) return;
      const nonce = buf.subarray(0, 16);
      // Wrong proof: hang up (a stranger learns nothing but the random challenge). The first 48 bytes only; anything behind them is a record, read after the proof.
      if (!ctEqual(hello(this.#key, challenge, nonce), buf.subarray(16, HELLO_BYTES)) || this.#guest) { release(); clearTimeout(deadline); sock.destroy(); return; }
      proven = true; release(); clearTimeout(deadline);
      sock.off('data', onData);
      this.#guest = sock;
      const gen = ++this.#gen;
      sock.write(ackOf(this.#key, challenge, nonce));
      this.emit('peer', { state: 'on', gen });
      sock.on('close', () => { if (this.#guest === sock) { this.#guest = null; this.emit('peer', { state: 'off', gen }); } });
      records(sock, (bytes) => this.emit('message', { gen, bytes }), () => sock.destroy(), buf.subarray(HELLO_BYTES));
    };
    sock.on('data', onData);
  }
  /** Send one pairing message to the guest that is connected. Throws when there is none. */
  send(bytes: Uint8Array): void {
    if (!this.#guest || bytes.length > MEETING_MAX_MESSAGE) throw new Error('meeting-not-open');
    this.#guest.write(frame(bytes));
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#life) clearTimeout(this.#life);
    this.#o.discovery?.stop();
    // Let a last message (the welcome or a refusal) leave before the socket goes.
    const g = this.#guest;
    for (const s of this.#servers) s.close();
    setTimeout(() => { g?.destroy(); for (const s of this.#socks) s.destroy(); }, 200).unref?.();
    this.emit('closed', 1000);
  }
}

export class LocalMeetingGuest extends EventEmitter {
  readonly #key: Buffer;
  #sock: net.Socket | null = null;
  #open = false;
  constructor(private readonly o: { meetingPart: Uint8Array; discovery?: Discovery | null; allowLoopback?: boolean; handshakeMs?: number; now?: () => number }) { super(); this.#key = localMeetingKey(o.meetingPart); }
  get isOpen(): boolean { return this.#open; }
  /** Connect to a host at a known address (a test, or an address the guest was given). */
  connectTo(host: string, port: number): Promise<{ gen: number; peer: boolean }> {
    return new Promise((resolve, reject) => {
      if (!okAddr(host, this.o.allowLoopback === true)) { reject(new Error('meeting-address-refused')); return; }
      const sock = net.connect({ host, port });
      this.#sock = sock;
      let settled = false;
      const fail = (e: string): void => { if (!settled) { settled = true; reject(new Error(e)); } };
      const nonce = random(16);
      const deadline = setTimeout(() => { fail('meeting-timeout'); sock.destroy(); }, this.o.handshakeMs ?? 5_000);
      deadline.unref?.();
      sock.on('error', () => fail('meeting-connect-failed'));
      let buf: Buffer = Buffer.alloc(0);
      let challenge: Buffer | null = null;
      const onData = (d: Buffer): void => {
        buf = Buffer.concat([buf, d]);
        if (!challenge) {
          if (buf.length < CHALLENGE_BYTES) return;
          challenge = Buffer.from(buf.subarray(0, CHALLENGE_BYTES)); buf = buf.subarray(CHALLENGE_BYTES);
          sock.write(concat(nonce, hello(this.#key, challenge, nonce)));
        }
        if (buf.length < ACK_BYTES) return;
        if (!ctEqual(ackOf(this.#key, challenge, nonce), buf.subarray(0, ACK_BYTES))) { fail('meeting-refused'); sock.destroy(); return; }
        clearTimeout(deadline); sock.off('data', onData);
        this.#open = true; settled = true;
        records(sock, (bytes) => this.emit('message', { gen: 1, bytes }), () => sock.destroy(), buf.subarray(ACK_BYTES));
        resolve({ gen: 1, peer: true });
      };
      sock.on('data', onData);
      sock.on('close', () => { this.#open = false; clearTimeout(deadline); fail('meeting-closed'); this.emit('ended', 'closed'); this.emit('closed', 1000); });
    });
  }
  /** Find the host through discovery (the code's meeting part keys the announcement) and connect to the first one that answers the proof. */
  connect(): Promise<{ gen: number; peer: boolean }> {
    const d = this.o.discovery;
    if (!d) return Promise.reject(new Error('no-discovery'));
    return new Promise((resolve, reject) => {
      let tried = false;
      const stop = setTimeout(() => { d.stop(); reject(new Error('meeting-not-found')); }, 30_000);
      stop.unref?.();
      d.start({ port: () => 0, secrets: () => [this.#key], now: this.o.now ?? Date.now, found: (h, p) => {
        if (tried) return;
        tried = true;
        this.connectTo(h, p).then((r) => { clearTimeout(stop); d.stop(); resolve(r); }, () => { tried = false; /* try the next announcement */ });
      } });
    });
  }
  send(bytes: Uint8Array): void {
    if (!this.#sock || !this.#open || bytes.length > MEETING_MAX_MESSAGE) throw new Error('meeting-not-open');
    this.#sock.write(frame(bytes));
  }
  close(): void { this.#open = false; this.#sock?.destroy(); }
}
