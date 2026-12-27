// Same-wifi direct path: the byte-level rules (design 5.2; threat model W-1 to W-5; security MUST 7). Pure functions over bytes:
// no sockets, no files, no logging. direct/peers.ts moves these bytes over TCP.
//
// WHAT THIS GIVES (in plain words)
//  * A stranger on the wifi gets NOTHING back, not even an error: the first message has to carry a proof that the sender holds the
//    set secret (a keyed check), and without it the listener says nothing and hangs up.
//  * Even a holder of the secret is only answered if the device it names is a member on the listener's roster. A listener that has
//    heard of a removal holds that device at the first message, before revealing anything about itself. One that has not heard yet
//    still takes it for a member until it hears (from the relay or another member): with neither reachable, for as long as that lasts.
//  * Then both sides prove who they are with their roster signing keys, over a fresh key exchange (so a recorded conversation
//    cannot be opened later, and nobody can replay an old handshake).
//  * Device ids are sent encrypted, so a passive watcher of the wifi sees only random-looking bytes.
//  * After that every message is encrypted and numbered (a replayed or reordered message fails and the connection ends).
//
// THE THREE HANDSHAKE MESSAGES (all fixed size, so the pre-authentication reader needs no length field to trust). Full byte layouts: PROTOCOL.md.
//   M1 initiator -> responder  ephI(32) | nonce(16) | AEAD(k1, devI | time | sigI0)(104) | mac(32)   = 184 bytes
//        mac = HMAC(slotKey, "m1" | everything before it); k1 = HKDF(slotKey, nonce)
//        slotKey = HMAC(the NEWEST set secret, 15-minute slot): proves "I hold the current secret of this set" and hides devI from watchers.
//        sigI0 = the initiator's signature (roster key) over ephI | nonce | time | slot: it PROVES the sender is the device it names.
//   M2 responder -> initiator  ephR(32) | AEAD(k2, devR | sigR)(96)                              = 128 bytes
//        k2 = HKDF(DH(ephI, ephR), salt slotKey, hash(M1));  sigR signs hash(M1) | ephR
//   M3 initiator -> responder  AEAD(k3, sigI)(80)                                                = 80 bytes
//        k3 = HKDF(same DH, slotKey, hash(M1 | M2));  sigI signs hash(M1 | M2)
// Traffic keys come from the same DH and the hash of all three messages, one key per direction.
//
// WHY THE FIRST MESSAGE IS SIGNED AND TIMED (security review F1, F2): the responder answers ONLY a message that (a) passes the keyed check,
// (b) names a current roster member, (c) carries that member's own signature over it and (d) is fresh (a small time window) and not seen
// before. So a device whose removal the listener knows of (it still holds old secrets and can name a current member) gets zero bytes: it
// cannot sign for the member it names, and it cannot sign for itself because it is no longer on the roster. A recorded M1 replayed later gets zero bytes.
//
// WHY ONLY THE NEWEST SECRET (F1, F13): a removed device keeps every secret it ever held, and the oldest is shared by everybody ever paired.
// The direct door and the announcements are keyed by the newest generation the listener holds, which a removed device never
// receives once the listener has it. COST, said plainly:
// a member that is merely behind (has not yet received the newest generation) cannot use the direct door; it catches up through the relay
// (the removal bundle is a relay frame sealed for exactly this), after which the door opens for it. With no relay, a behind member stays out
// until it gets the secret some other way.
import { LABEL, concat, ctEqual, hkdfSha256, hmacSha256, random, sha256, u64, utf8 } from '../crypto/bytes';
import { aeadOpen, aeadSeal } from '../crypto/aead';
import { x25519Dh, x25519PublicFromSecret } from '../crypto/curves';
import { DEVICE_ID_LENGTH, signWith, verifySig, type DeviceIdentity } from '../crypto/identity';

export const SLOT_MS = 15 * 60_000;
export const M1_BYTES = 184;
/** How far the initiator's clock may be from the responder's (design review F2). Wider than a slot edge needs, narrow enough to shrink a replay oracle to minutes. */
export const M1_WINDOW_MS = 120_000;
export const M2_BYTES = 128;
export const M3_BYTES = 80;
/** Biggest sealed frame the link makes (crypto/frames.ts MAX_FRAME_BYTES) plus room for the envelope; a longer length is refused before anything is allocated. */
export const MAX_RECORD_BYTES = 8 * 1024 * 1024 + 64 * 1024;

const ZERO_NONCE = Buffer.alloc(12);
// WHY "direct2": the first generation of this protocol sealed with ChaCha20-Poly1305. Every key here (slot key, k1..k3, traffic keys) derives from this label, so an
// old-cipher peer never passes the keyed check and gets the same silence a stranger gets, instead of garbled bytes.
const label = (s: string): Buffer => utf8(`${LABEL}direct2/${s}\0`);

export const slotOf = (now: number): number => Math.floor(now / SLOT_MS);
/** The key for one 15-minute slot, from one set secret. */
export const slotKey = (secret: Uint8Array, slot: number): Buffer => hmacSha256(secret, concat(label('slot'), u64(slot)));

/** Every key a responder will try: for the previous, current and next slot (clock skew, a slot boundary mid-handshake). Callers pass the NEWEST secret only (see the header). */
export function candidateSlotKeys(secrets: Iterable<Uint8Array>, now: number): Buffer[] {
  const s = slotOf(now);
  const out: Buffer[] = [];
  for (const sec of secrets) for (const d of [0, -1, 1]) if (s + d >= 0) out.push(slotKey(sec, s + d));
  return out;
}

/** Remembers recent valid first messages so a recorded one is refused when replayed. Bounded; only entries that already passed every check are added, so a stranger cannot fill it. */
export class ReplayCache {
  readonly #seen = new Map<string, number>();
  constructor(private readonly max = 128, private readonly ttlMs = 2 * M1_WINDOW_MS + 60_000) {}
  /** true if `mac` was already seen (and still remembered); otherwise remember it and return false. */
  check(mac: Uint8Array, now: number): boolean {
    for (const [k, t] of this.#seen) if (now - t > this.ttlMs) this.#seen.delete(k); else break;
    const k = Buffer.from(mac).toString('hex');
    if (this.#seen.has(k)) return true;
    // WHY the oldest is dropped when full: a flood of GENUINE members' handshakes is out of scope; memory must stay bounded.
    if (this.#seen.size >= this.max) this.#seen.delete(this.#seen.keys().next().value as string);
    this.#seen.set(k, now);
    return false;
  }
}

export interface HandshakeDeps {
  identity: DeviceIdentity;
  /** The signing key of a CURRENT member (undefined: unknown or removed). The only thing that decides who may talk. */
  signKeyFor: (deviceId: Buffer) => Buffer | undefined;
}

/** A refusal. `code` is for logs (never bytes); the connection is simply closed. */
export class HandshakeRefused extends Error {
  /** Only for `stale`, and only when the message is really that member's own (its signature held): who, and how far its clock is from ours (its clock minus ours, ms). */
  constructor(readonly code: 'bad-length' | 'bad-proof' | 'not-member' | 'self' | 'bad-signature' | 'bad-key' | 'stale' | 'replay', readonly detail?: { peer: Buffer; skewMs: number }) { super(`direct handshake refused: ${code}`); this.name = 'HandshakeRefused'; }
}

export interface Channel {
  /** The authenticated device on the other end. */
  peer: Buffer;
  seal(plain: Uint8Array): Buffer;
  /** Throws on a forged, replayed or reordered record. */
  open(record: Uint8Array): Buffer;
}

class Keys {
  #send = 0; #recv = 0;
  constructor(private readonly sendKey: Buffer, private readonly recvKey: Buffer, readonly peer: Buffer) {}
  // WHY the counter is the nonce (AES-GCM: a repeat would leak the authentication key; each Keys object has its own random-per-handshake key and starts at 0): a (key, nonce) pair must never be used twice and TCP keeps order, so a record that does not carry the NEXT number is a replay or a splice.
  seal(plain: Uint8Array): Buffer { return aeadSeal(this.sendKey, concat(Buffer.alloc(4), u64(this.#send++)), Buffer.alloc(0), plain); }
  open(record: Uint8Array): Buffer { const out = aeadOpen(this.recvKey, concat(Buffer.alloc(4), u64(this.#recv)), Buffer.alloc(0), record); this.#recv++; return out; }
}

const k1Of = (key: Buffer, nonce: Buffer): Buffer => hkdfSha256(key, nonce, label('k1'));
const hs = (dh: Buffer, key: Buffer, name: string, th: Buffer): Buffer => hkdfSha256(dh, key, concat(label(name), th));
const sigMsg = (who: 'R' | 'I', ...parts: Buffer[]): Buffer => concat(label(`sig-${who}`), ...parts);

function trafficKeys(dh: Buffer, key: Buffer, th: Buffer): { i2r: Buffer; r2i: Buffer } {
  return { i2r: hs(dh, key, 'i2r', th), r2i: hs(dh, key, 'r2i', th) };
}

export class Initiator {
  readonly #d: HandshakeDeps; readonly #key: Buffer; readonly #sk: Buffer; readonly #eph: Buffer; readonly #now: number; readonly #slot: number;
  #m1: Buffer | null = null; #m2: Buffer | null = null; #dh: Buffer | null = null; #peer: Buffer | null = null;
  /** `newest` is the newest set secret this device holds; `now` is this device's clock (ms). */
  constructor(deps: HandshakeDeps, newest: Uint8Array, now: number) {
    this.#d = deps; this.#slot = slotOf(now); this.#key = slotKey(newest, this.#slot); this.#now = now; this.#sk = random(32); this.#eph = x25519PublicFromSecret(this.#sk);
  }
  m1(): Buffer {
    const nonce = random(16);
    const t = u64(this.#now);
    const sig0 = signWith(this.#d.identity, concat(label('sig-I0'), this.#eph, nonce, t, u64(this.#slot)));
    const enc = aeadSeal(k1Of(this.#key, nonce), ZERO_NONCE, this.#eph, concat(this.#d.identity.deviceId, t, sig0));
    const body = concat(this.#eph, nonce, enc);
    this.#m1 = concat(body, hmacSha256(this.#key, concat(label('m1'), body)));
    return this.#m1;
  }
  /** Check M2 (the responder proves it is a current member), answer with M3. Throws HandshakeRefused. */
  m2(bytes: Uint8Array): Buffer {
    if (!this.#m1 || bytes.length !== M2_BYTES) throw new HandshakeRefused('bad-length');
    const m2 = Buffer.from(bytes);
    const ephR = m2.subarray(0, 32);
    let plain: Buffer;
    try {
      this.#dh = x25519Dh(this.#sk, ephR);
      plain = aeadOpen(hs(this.#dh, this.#key, 'k2', sha256(this.#m1)), ZERO_NONCE, Buffer.alloc(0), m2.subarray(32));
    } catch { throw new HandshakeRefused('bad-proof'); }
    const devR = plain.subarray(0, DEVICE_ID_LENGTH);
    if (devR.equals(this.#d.identity.deviceId)) throw new HandshakeRefused('self');
    const key = this.#d.signKeyFor(devR);
    if (!key) throw new HandshakeRefused('not-member');
    if (!verifySig(key, sigMsg('R', sha256(this.#m1), ephR), plain.subarray(DEVICE_ID_LENGTH))) throw new HandshakeRefused('bad-signature');
    this.#peer = Buffer.from(devR); this.#m2 = m2;
    const th2 = sha256(this.#m1, m2);
    const sig = signWith(this.#d.identity, sigMsg('I', th2));
    return aeadSeal(hs(this.#dh, this.#key, 'k3', th2), ZERO_NONCE, Buffer.alloc(0), sig);
  }
  /** After M3 was sent: the encrypted channel. */
  channel(m3: Buffer): Channel {
    if (!this.#m1 || !this.#m2 || !this.#dh || !this.#peer) throw new HandshakeRefused('bad-proof');
    const k = trafficKeys(this.#dh, this.#key, sha256(this.#m1, this.#m2, m3));
    return new Keys(k.i2r, k.r2i, this.#peer);
  }
}

export class Responder {
  readonly #d: HandshakeDeps; readonly #keys: Buffer[]; readonly #now: number; readonly #replay: ReplayCache;
  #sk: Buffer | null = null; #key: Buffer | null = null; #m1: Buffer | null = null; #m2: Buffer | null = null; #dh: Buffer | null = null; #peer: Buffer | null = null;
  /** `keys` = candidateSlotKeys([newest secret], now); `replay` is shared by every handshake of the listener. */
  constructor(deps: HandshakeDeps, keys: Buffer[], now: number, replay: ReplayCache) { this.#d = deps; this.#keys = keys; this.#now = now; this.#replay = replay; }
  /** Judge M1. Returns M2 to send, or throws HandshakeRefused: the caller then sends NOTHING and closes (a stranger, a removed device or a replayer learns no more than "a port is open"). */
  m1(bytes: Uint8Array): Buffer {
    if (bytes.length !== M1_BYTES) throw new HandshakeRefused('bad-length');
    const m1 = Buffer.from(bytes);
    const body = m1.subarray(0, 152);
    const mac = m1.subarray(152);
    // Every candidate is tried even after a match, so the time taken does not tell a prober which key was close.
    let key: Buffer | null = null;
    for (const k of this.#keys) if (ctEqual(hmacSha256(k, concat(label('m1'), body)), mac) && !key) key = k;
    if (!key) throw new HandshakeRefused('bad-proof');
    const nonce = body.subarray(32, 48);
    let plain: Buffer;
    try { plain = aeadOpen(k1Of(key, nonce), ZERO_NONCE, body.subarray(0, 32), body.subarray(48)); } catch { throw new HandshakeRefused('bad-proof'); }
    const devI = plain.subarray(0, DEVICE_ID_LENGTH); const t = plain.subarray(16, 24); const sig0 = plain.subarray(24);
    if (devI.equals(this.#d.identity.deviceId)) throw new HandshakeRefused('self');
    // The membership check comes BEFORE any reply: a removed or unknown device gets silence (security MUST 7, threat model R-2/W-6).
    const signKey = this.#d.signKeyFor(devI);
    if (!signKey) throw new HandshakeRefused('not-member');
    const sent = Number(t.readBigUInt64BE());
    if (!Number.isSafeInteger(sent)) throw new HandshakeRefused('stale');
    // WHY the initiator's own signature before ANY reply (review F1): the keyed check only shows the sender holds a secret, and a removed
    // device holds secrets; naming a current member is free. Only the member itself can sign this.
    const slot = slotOf(sent);
    if (!verifySig(signKey, concat(label('sig-I0'), body.subarray(0, 32), nonce, t, u64(slot)), sig0)) throw new HandshakeRefused('bad-signature');
    // Fresh: within the window of this device's clock. WHY after the signature (clock-skew state): only the member's own message can say "your clock is off by this much"; before it, anyone holding the secret could make a device show a false warning.
    // (Beyond one 15-minute slot the keyed check above already fails, which looks the same as a stranger; that is not guessed at.)
    if (Math.abs(sent - this.#now) > M1_WINDOW_MS) throw new HandshakeRefused('stale', { peer: Buffer.from(devI), skewMs: sent - this.#now });
    if (this.#replay.check(mac, this.#now)) throw new HandshakeRefused('replay'); // (after the signature, so only genuine messages are remembered)
    this.#key = key; this.#m1 = m1; this.#peer = Buffer.from(devI);
    this.#sk = random(32);
    const ephR = x25519PublicFromSecret(this.#sk);
    try { this.#dh = x25519Dh(this.#sk, body.subarray(0, 32)); } catch { throw new HandshakeRefused('bad-key'); }
    const th1 = sha256(m1);
    const sig = signWith(this.#d.identity, sigMsg('R', th1, ephR));
    this.#m2 = concat(ephR, aeadSeal(hs(this.#dh, key, 'k2', th1), ZERO_NONCE, Buffer.alloc(0), concat(this.#d.identity.deviceId, sig)));
    return this.#m2;
  }
  /** Check M3 (the initiator proves it holds the key of the device it named). Returns the channel. */
  m3(bytes: Uint8Array): Channel {
    if (!this.#m1 || !this.#m2 || !this.#dh || !this.#key || !this.#peer || bytes.length !== M3_BYTES) throw new HandshakeRefused('bad-length');
    const m3 = Buffer.from(bytes);
    const th2 = sha256(this.#m1, this.#m2);
    let sig: Buffer;
    try { sig = aeadOpen(hs(this.#dh, this.#key, 'k3', th2), ZERO_NONCE, Buffer.alloc(0), m3); } catch { throw new HandshakeRefused('bad-proof'); }
    // Looked up again, not remembered from M1: a removal that arrived while the handshake ran must count.
    const key = this.#d.signKeyFor(this.#peer);
    if (!key) throw new HandshakeRefused('not-member');
    if (!verifySig(key, sigMsg('I', th2), sig)) throw new HandshakeRefused('bad-signature');
    const k = trafficKeys(this.#dh, this.#key, sha256(this.#m1, this.#m2, m3));
    return new Keys(k.r2i, k.i2r, this.#peer);
  }
}
