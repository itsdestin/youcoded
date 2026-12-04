// Same-wifi direct path: the byte-level rules (design 5.2; threat model W-1 to W-5; security MUST 7). Pure functions over bytes:
// no sockets, no files, no logging. direct/peers.ts moves these bytes over TCP.
//
// WHAT THIS GIVES (in plain words)
//  * A stranger on the wifi gets NOTHING back, not even an error: the first message has to carry a proof that the sender holds the
//    set secret (a keyed check), and without it the listener says nothing and hangs up.
//  * Even a holder of the secret is only answered if the device it names is a CURRENT member on the roster (a removed device is
//    held at the first message, before the listener reveals anything about itself).
//  * Then both sides prove who they are with their roster signing keys, over a fresh key exchange (so a recorded conversation
//    cannot be opened later, and nobody can replay an old handshake).
//  * Device ids are sent encrypted, so a passive watcher of the wifi sees only random-looking bytes.
//  * After that every message is encrypted and numbered (a replayed or reordered message fails and the connection ends).
//
// THE THREE HANDSHAKE MESSAGES (all fixed size, so the pre-authentication reader needs no length field to trust):
//   M1 initiator -> responder  ephI(32) | nonce(16) | AEAD(k1, devI)(32) | mac(32)             = 112 bytes
//        mac = HMAC(slotKey, "m1" | everything before it); k1 = HKDF(slotKey, nonce)
//        slotKey = HMAC(a set secret, 15-minute slot): proves "I hold a secret of this set" and hides devI from watchers.
//   M2 responder -> initiator  ephR(32) | AEAD(k2, devR | sigR)(96)                              = 128 bytes
//        k2 = HKDF(DH(ephI, ephR), salt slotKey, hash(M1));  sigR signs hash(M1) | ephR
//   M3 initiator -> responder  AEAD(k3, sigI)(80)                                                = 80 bytes
//        k3 = HKDF(same DH, slotKey, hash(M1 | M2));  sigI signs hash(M1 | M2)
// Traffic keys come from the same DH and the hash of all three messages, one key per direction.
//
// WHY the slot key is tried under EVERY set secret the responder holds (not only the newest): a member that is merely behind (has not
// yet received the newest generation) must still be able to catch up over this path. The secret check is only a cheap gate against
// strangers; who may talk is decided by the roster (a removed device holds an old secret and passes the gate, then is refused by the roster).
import { LABEL, concat, ctEqual, hkdfSha256, hmacSha256, random, sha256, u64, utf8 } from '../crypto/bytes';
import { aeadOpen, aeadSeal } from '../crypto/aead';
import { x25519Dh, x25519PublicFromSecret } from '../crypto/curves';
import { DEVICE_ID_LENGTH, signWith, verifySig, type DeviceIdentity } from '../crypto/identity';

export const SLOT_MS = 15 * 60_000;
export const M1_BYTES = 112;
export const M2_BYTES = 128;
export const M3_BYTES = 80;
/** Biggest sealed frame the link makes (crypto/frames.ts MAX_FRAME_BYTES) plus room for the envelope; a longer length is refused before anything is allocated. */
export const MAX_RECORD_BYTES = 8 * 1024 * 1024 + 64 * 1024;

const ZERO_NONCE = Buffer.alloc(12);
const label = (s: string): Buffer => utf8(`${LABEL}direct/${s}\0`);

export const slotOf = (now: number): number => Math.floor(now / SLOT_MS);
/** The key for one 15-minute slot, from one set secret. */
export const slotKey = (secret: Uint8Array, slot: number): Buffer => hmacSha256(secret, concat(label('slot'), u64(slot)));

/** Every key a responder will try: each secret it holds, for the previous, current and next slot (clock skew, a slot boundary mid-handshake). */
export function candidateSlotKeys(secrets: Iterable<Uint8Array>, now: number): Buffer[] {
  const s = slotOf(now);
  const out: Buffer[] = [];
  for (const sec of secrets) for (const d of [0, -1, 1]) if (s + d >= 0) out.push(slotKey(sec, s + d));
  return out;
}

export interface HandshakeDeps {
  identity: DeviceIdentity;
  /** The signing key of a CURRENT member (undefined: unknown or removed). The only thing that decides who may talk. */
  signKeyFor: (deviceId: Buffer) => Buffer | undefined;
}

/** A refusal. `code` is for logs (never bytes); the connection is simply closed. */
export class HandshakeRefused extends Error {
  constructor(readonly code: 'bad-length' | 'bad-proof' | 'not-member' | 'self' | 'bad-signature' | 'bad-key') { super(`direct handshake refused: ${code}`); this.name = 'HandshakeRefused'; }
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
  // WHY the counter is the nonce: a (key, nonce) pair must never be used twice and TCP keeps order, so a record that does not carry the NEXT number is a replay or a splice.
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
  readonly #d: HandshakeDeps; readonly #key: Buffer; readonly #sk: Buffer; readonly #eph: Buffer;
  #m1: Buffer | null = null; #m2: Buffer | null = null; #dh: Buffer | null = null; #peer: Buffer | null = null;
  /** `key` is the slot key under the newest secret this device holds. */
  constructor(deps: HandshakeDeps, key: Buffer) {
    this.#d = deps; this.#key = key; this.#sk = random(32); this.#eph = x25519PublicFromSecret(this.#sk);
  }
  m1(): Buffer {
    const nonce = random(16);
    const enc = aeadSeal(k1Of(this.#key, nonce), ZERO_NONCE, this.#eph, this.#d.identity.deviceId);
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
  readonly #d: HandshakeDeps; readonly #keys: Buffer[];
  #sk: Buffer | null = null; #key: Buffer | null = null; #m1: Buffer | null = null; #m2: Buffer | null = null; #dh: Buffer | null = null; #peer: Buffer | null = null;
  /** `keys` = candidateSlotKeys(all secrets held, now). */
  constructor(deps: HandshakeDeps, keys: Buffer[]) { this.#d = deps; this.#keys = keys; }
  /** Judge M1. Returns M2 to send, or throws HandshakeRefused: the caller then sends NOTHING and closes (a stranger learns no more than "a port is open"). */
  m1(bytes: Uint8Array): Buffer {
    if (bytes.length !== M1_BYTES) throw new HandshakeRefused('bad-length');
    const m1 = Buffer.from(bytes);
    const body = m1.subarray(0, 80);
    const mac = m1.subarray(80);
    // Every candidate is tried even after a match, so the time taken does not tell a prober which key was close.
    let key: Buffer | null = null;
    for (const k of this.#keys) if (ctEqual(hmacSha256(k, concat(label('m1'), body)), mac) && !key) key = k;
    if (!key) throw new HandshakeRefused('bad-proof');
    let devI: Buffer;
    try { devI = aeadOpen(k1Of(key, body.subarray(32, 48)), ZERO_NONCE, body.subarray(0, 32), body.subarray(48)); } catch { throw new HandshakeRefused('bad-proof'); }
    if (devI.equals(this.#d.identity.deviceId)) throw new HandshakeRefused('self');
    // The membership check comes BEFORE any reply: a removed or unknown device gets silence (security MUST 7, threat model R-2/W-6).
    if (!this.#d.signKeyFor(devI)) throw new HandshakeRefused('not-member');
    this.#key = key; this.#m1 = m1; this.#peer = devI;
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
