// Pairing by a typed short code (T5 part B, finding 7). The QR a person sees carries that same code; there is no second protocol.
//
// It runs CPace (cpace.ts) with the code as the password: 6 characters of a 32-symbol alphabet
// (30 bits). This file is transport-free: it takes and returns BYTES. The relay is only a pipe and
// is ASSUMED HOSTILE (design 5.1, threat model P-1).
//
// Flow (N = new device, E = existing device in the set):
//   N->E pake1 {Y}          E->N pake2 {Y}
//   N->E cN {mac}           E checks the mac: THE GUESS IS COUNTED HERE, on E, before anything
//                           else happens -> E->N cE {mac, commit}   (commit = H(E's fresh nonce nE))
//   N->E hello  (sealed under the session key: name, keys, proof of possession, commit = H(nN))
//   E->N reveal {nE}        (sealed; sent only after E holds N's commit)
//   N->E reveal {nN}        (sealed; sent only after N checked nE against E's commit)
//                           E raises "Add this device?" -- ONLY now, so the name on screen belongs
//                           to someone who proved they hold the code (threat model P-8) AND the
//                           matching number is final. Both screens show the number.
//   E->N welcome (sealed under the session key: signed roster + every set-secret generation, each
//                 HPKE-sealed to N's agreement key)
//
// The matching number (finding 2 of the independent review): number = H(transcript, nN, nE) as
// SAS_DIGITS decimal digits. Each side COMMITS to a fresh random nonce before it has seen the other's
// and only reveals after holding the other's commitment, so a middle party that knows the code (the
// shoulder-surfer case) must fix both of its nonces before it can see either honest one. The number
// on each honest screen then depends on a value the attacker could not know, and it gets exactly one
// try per code (E spends the code at the first confirmed connection): success <= 10^-SAS_DIGITS.
// The old number, a hash of the session key alone, could be ground offline against the other leg.
//
// Failure budget: MAX_FAILURES failed attempts per code, counted on E, then the code is burned. An
// attempt fails when a confirmation does not match, when a pake1 is malformed or a low-order point,
// or when a connection that has done pake1 but not yet confirmed sends anything unparseable. The
// budget is checked BEFORE a confirmation is evaluated, so a 4th guess is never even tested, however
// many connections are open at once. A success also spends the code.
// Why a failed or dropped attempt gives an attacker only the one guess it was built from: E sends
// nothing that depends on the code until N's confirmation checked out, so there is nothing to test
// offline.
//
// onMessage never throws for hostile input: garbage, out-of-order and oversized messages are
// ignored and cost the sender its connection (and, before confirmation, one try).
import { LABEL, concat, ctEqual, hkdfSha256, hmacSha256, random, requireLen, sha256, toBuf, toHex, u32, u64, utf8, type Bytes } from './bytes';
import { aeadOpen, aeadSeal } from './aead';
import { CborValue, asArray, asBytes, asMap, asText, asUint, decode, encode, onlyKeys } from './cbor';
import { CPace, calculateGenerator } from './cpace';
import { MeshCryptoError } from './errors';
import { fingerprintFor, deviceIdFor, INSPECT_CUSTOM, requireAgreeKey, signWith, verifySig, type DeviceIdentity } from './identity';
import { openSecret, sealSecretTo } from './keygen';
import { SET_SECRET_LENGTH, MAX_KEPT_SECRETS } from './keys';
import { MAX_ROSTER_ENTRIES, entryToValue, makeAddEntry, parseEntryValue, freeDeviceName, sanitizeDeviceName, sanitizePlatform, seenForNextEntry, verifyRosterLog, type RosterDevice, type RosterVerifier, type SignedEntry } from './roster';
import { MAX_KNOWN_KEYS, MAX_SET_DEVICES } from './limits';

// ---- product-format constants. The final code format is a PENDING product choice: change here only. ----
/** 32 symbols = exactly 5 bits each. Excludes 0, 1, I and O (look-alikes); L stays because 1 and I are gone. */
export const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const CODE_LENGTH = 6;
export const MAX_FAILURES = 3;
export const INVITE_LIFETIME_MS = 5 * 60_000;
/** After confirmation, how long the user has to answer "Add this device?". */
export const PROMPT_LIFETIME_MS = 2 * 60_000;
export const MIN_ROOM_BYTES = 8; // 64 bits: threat model P-3
export const MAX_CONNECTIONS = 16;
// WHY 4 MiB (was 2): a welcome carries the whole signed roster, up to MAX_ROSTER_ENTRIES entries.
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** Digits of the matching number, a constant on both sides. One guess succeeds with probability 10^-SAS_DIGITS. */
export const SAS_DIGITS = 6;

/** A device name as shown on a screen with the matching number. WHY: a device in the middle knows the number on the other screen and could write it inside its
 *  name, so a run of that many digits (any script, however spaced or punctuated) is dropped. */
const NUMBER_IN_NAME = new RegExp(`\\p{N}(?:[\\p{Z}\\p{P}\\p{S}\\p{M}]*\\p{N}){${SAS_DIGITS - 1},}`, 'gu');
export const nameBesideNumber = (name: string): string => sanitizeDeviceName(name.replace(NUMBER_IN_NAME, ''));
const SAS_NONCE_BYTES = 16;
const HALF_OPEN_TTL_MS = 60_000;

/** Uniform random code. 256 is a multiple of 32, so masking gives each symbol exactly 1/32 (no bias). */
export function generateCode(length = CODE_LENGTH): string {
  const b = random(length);
  let s = '';
  for (let i = 0; i < length; i++) s += CODE_ALPHABET[b[i] & 31];
  return s;
}
/** Accept what a person types: any case, spaces and dashes ignored. Throws 'invalid-code' otherwise. */
export function normalizeCode(input: string, length = CODE_LENGTH): string {
  const s = String(input).toUpperCase().replace(/[\s-]/g, '');
  if (s.length !== length) throw new MeshCryptoError('invalid-code');
  for (const ch of s) if (!CODE_ALPHABET.includes(ch)) throw new MeshCryptoError('invalid-code');
  return s;
}

/**
 * The matching number both screens show (T5 G15, threat model P-4): SAS_DIGITS decimal digits of
 * H(transcript, nonceN, nonceE). `transcript` is the 32-byte hash both sides computed over every
 * pairing message so far; the nonces are the two revealed commit-then-reveal values.
 */
export function shortAuthString(p: { transcript: Bytes; nonceN: Bytes; nonceE: Bytes }): string {
  const h = sha256(utf8(LABEL + 'pair/sas/v2\0'), requireLen(p.transcript, 32, 'transcript'), requireLen(p.nonceN, SAS_NONCE_BYTES, 'nonce'), requireLen(p.nonceE, SAS_NONCE_BYTES, 'nonce'));
  // 64 bits mod 10^6: the modulo bias is about 10^-13, far below anything that matters.
  return String(h.readBigUInt64BE(0) % 10n ** BigInt(SAS_DIGITS)).padStart(SAS_DIGITS, '0');
}
const sasCommit = (who: 'N' | 'E', nonce: Bytes): Buffer => sha256(utf8(LABEL + 'pair/sas-commit/' + who + '\0'), requireLen(nonce, SAS_NONCE_BYTES, 'nonce'));

/** A running hash over every pairing message, in order, as raw wire bytes. Both honest sides build the same one. */
class Transcript {
  private readonly parts: Buffer[] = [];
  add(tag: string, bytes: Bytes): void {
    this.parts.push(concat(u32(tag.length), utf8(tag), u32(bytes.length), bytes));
  }
  digest(): Buffer {
    return sha256(utf8(LABEL + 'pair/transcript\0'), ...this.parts);
  }
}

const sidFor = (room: Bytes): Buffer => sha256(utf8(LABEL + 'pair/sid\0'), room).subarray(0, 16);
const PAIR_CI: Buffer = encode([LABEL + 'pair', 'code']);
const pairKeys = (isk: Bytes, sid: Bytes) => ({
  kcN: hkdfSha256(isk, sid, utf8(LABEL + 'pair/confirm-N')),
  kcE: hkdfSha256(isk, sid, utf8(LABEL + 'pair/confirm-E')),
  kNE: hkdfSha256(isk, sid, utf8(LABEL + 'pair/enc-aes256gcm-N2E')),
  kEN: hkdfSha256(isk, sid, utf8(LABEL + 'pair/enc-aes256gcm-E2N')),
});
const confirmMac = (k: Bytes, who: 'N' | 'E'): Buffer => hmacSha256(k, utf8(LABEL + 'pair/confirm/' + who));

// Each key now carries two messages per direction (hello then reveal; reveal then welcome), so the nonce is
// the message's index under that key (0, 1): never repeated under one key. The first message of each
// direction keeps the all-zero nonce it always had.
const nonceAt = (n: number): Buffer => concat(Buffer.alloc(4), u64(n));
function seal(key: Bytes, sid: Bytes, dir: string, n: number, obj: CborValue): Buffer {
  return aeadSeal(key, nonceAt(n), concat(sid, utf8(dir)), encode(obj));
}
function open(key: Bytes, sid: Bytes, dir: string, n: number, ct: Buffer): CborValue {
  if (ct.length < 16) throw new MeshCryptoError('malformed', 'sealed');
  let plain: Buffer;
  try {
    plain = aeadOpen(key, nonceAt(n), concat(sid, utf8(dir)), ct);
  } catch {
    throw new MeshCryptoError('auth-failed', 'sealed');
  }
  return decode(plain);
}
const readReveal = (v: CborValue): Buffer => {
  const m = asMap(v, 'reveal');
  onlyKeys(m, ['n'], 'reveal');
  return asBytes(m.n, 'nonce', SAS_NONCE_BYTES);
};
// Proofs of possession are bound to THIS session through a hash of the PAKE output, so a signed blob cannot be reused elsewhere.
// N signs only its own keys (it does not know E's yet); E signs both, so E's proof also pins which new device it admitted.
const popN = (isk: Bytes, signKey: Bytes, agreeKey: Bytes): Buffer => concat(utf8(LABEL + 'pair-pop-N\0'), sha256(isk), signKey, agreeKey);
const popE = (isk: Bytes, n: { signKey: Bytes; agreeKey: Bytes }, e: { signKey: Bytes; agreeKey: Bytes }): Buffer =>
  concat(utf8(LABEL + 'pair-pop-E\0'), sha256(isk), n.signKey, n.agreeKey, e.signKey, e.agreeKey);

const msg = (t: string, extra: { [k: string]: CborValue } = {}): Buffer => encode({ t, ...extra });

/**
 * A pairing invite. The code is held in #private fields: the caller reads them by
 * name when it must show them, but JSON.stringify, util.inspect and toString never print them.
 */
export class Invite {
  /** Meeting point. Random, NEVER derived from the secret (a relay could otherwise test guesses against it). */
  readonly room: Buffer;
  readonly expiresAt: number;
  readonly #secret: Buffer;
  readonly #code: string;
  constructor(o: { room: Buffer; secret: Buffer; code: string; expiresAt: number }) {
    this.room = o.room;
    this.expiresAt = o.expiresAt;
    this.#secret = o.secret;
    this.#code = o.code;
  }
  /** The password fed to CPace: the typed code's characters. SECRET. */
  get secret(): Buffer {
    return this.#secret;
  }
  /** For a typed code, the characters to show (the room part is displayed separately by the caller). SECRET. */
  get code(): string {
    return this.#code;
  }
  toString(): string {
    return '[Invite]';
  }
  toJSON(): { room: string; expiresAt: number } {
    return { room: this.room.toString('hex'), expiresAt: this.expiresAt };
  }
  [INSPECT_CUSTOM](): string {
    return this.toString();
  }
}

export interface ExistingState {
  setId: Bytes;
  /** generation -> 32-byte set secret */
  secrets: Map<number, Bytes>;
  /** generation -> its signed statement (crypto/generation.ts), when the host has one. */
  stmts?: Map<number, Bytes>;
  /** The signed roster log, genesis first. */
  roster: SignedEntry[];
}
// ---- JOINING TWO SETS (design 2.4 "Pairing a device that already has its own chats/devices", 5.1 "Joining two sets"; threat model P-7).
// A device that is ALREADY in a set (even a set of one) sends, inside its sealed hello, its own set's signed roster log. The host (whose set
// SURVIVES: the set of the device that opened the invite) checks it, and BOTH people must say yes: the host's yes sends an `offer` (what the host's
// set holds, no secret in it); the joiner's yes sends `agree`; only then does the host build the welcome and make anything durable. Either "no"
// leaves both devices exactly as they were. A device with no set pairs as before (no extra messages).
export interface DeviceSummary {
  /** Device id, hex. */
  id: string;
  name: string;
  platform: string;
  /** First 8 hex characters of the key fingerprint, shown next to the name. */
  fingerprint: string;
}
/** What a device holds, as the combine-or-cancel screen shows it. Asserted by the device itself (a count is information, never trusted for security). `projects` null = this device cannot say yet. */
export interface HoldingCounts {
  chats: number;
  projects: number | null;
}
export interface JoiningInfo {
  /** The set the joining device leaves behind (hex). */
  setId: string;
  /** The joining device's id (hex). */
  joiner: string;
  /** Every device of that set that will end up together with the host's, the joining device first. Read from the signed roster, never from a claim. */
  devices: DeviceSummary[];
  counts: HoldingCounts | null;
  /** Devices of the HOST's set that the joining set has removed: joining removes them here too. */
  willRemove: DeviceSummary[];
}
/** What the host sends the joiner once its person said yes. */
export interface MergeOffer {
  setId: string;
  devices: DeviceSummary[];
  counts: HoldingCounts | null;
  /** How many devices the merged set will have. */
  total: number;
}
export interface MergeDeclaration {
  /** The joining device's own roster log (its set), so the host can read who comes along. */
  roster: SignedEntry[];
  counts: HoldingCounts | null;
}
/** Why a merge is refused before anything changes (named, never silent). */
export type MergeRefusal = 'bad-roster' | 'not-in-own-set' | 'removed-device' | 'same-set' | 'too-many-devices' | 'too-many-keys';

/** The devices of a roster that are members now (not removed), in a form a screen can show. */
export const summarize = (v: RosterVerifier, only?: (d: RosterDevice) => boolean): DeviceSummary[] =>
  [...v.devices.values()]
    .filter((d) => !v.removed.has(toHex(d.deviceId)) && (!only || only(d)))
    .map((d) => ({ id: toHex(d.deviceId), name: d.name, platform: d.platform, fingerprint: toBuf(fingerprintFor(d.signKey, d.agreeKey)).toString('hex').slice(0, 8) }));
const countsValue = (c: HoldingCounts | null): CborValue => (c ? { chats: c.chats, projects: c.projects } : null);
function readCounts(v: unknown): HoldingCounts | null {
  if (v === null || v === undefined) return null;
  const m = asMap(v, 'counts');
  onlyKeys(m, ['chats', 'projects'], 'counts');
  return { chats: asUint(m.chats, 'chats', 1e9), projects: m.projects === null ? null : asUint(m.projects, 'projects', 1e9) };
}
const readSummaries = (v: unknown): DeviceSummary[] =>
  asArray(v, 'devices', MAX_SET_DEVICES * 2).map((x) => {
    const m = asMap(x, 'device');
    onlyKeys(m, ['id', 'name', 'platform', 'fingerprint'], 'device');
    return { id: toHex(asBytes(m.id, 'id', 16)), name: sanitizeDeviceName(asText(m.name, 'name', 200)), platform: sanitizePlatform(asText(m.platform, 'platform', 200)), fingerprint: asText(m.fingerprint, 'fingerprint', 16) };
  });
const summariesValue = (d: DeviceSummary[]): CborValue => d.map((x) => ({ id: Buffer.from(x.id, 'hex'), name: x.name, platform: x.platform, fingerprint: x.fingerprint }));

export interface AddPromptInfo {
  /** Sanitised (control/bidi stripped, 40 chars). */
  name: string;
  platform: string;
  /** Short key fingerprint, to show on the prompt next to the name (threat model P-5). */
  fingerprint: string;
  /** Matching number to show on both screens. */
  sas: string;
  /** Present when the new device already has a set of its own (joining two sets): who comes along and what they hold. */
  joining?: JoiningInfo;
}
export interface ExistingOptions {
  /**
   * Called when a device has proven it holds the code. Return true/false to answer immediately, or
   * return undefined and call `decide()` later (the normal case: a human answers).
   */
  onAddPrompt: (info: AddPromptInfo, conn: string) => boolean | undefined;
  /** Called with the new signed `add` entry when a welcome is sent; the caller persists it. */
  onAdded?: (entry: SignedEntry) => void;
  now?: () => number;
  /**
   * TEST SEAMS ONLY (like FrameSender's `session`): production never sets these.
   * `newCode` supplies the typed code instead of a random one, so an attack test can play a middle
   * party that already knows it. `testHooks.revealNonce` reveals a nonce other than the committed one.
   */
  newCode?: () => string;
  testHooks?: { revealNonce?: Buffer; /** a host that lies about its own device list in the offer (a spliced third set) */ lieInOffer?: DeviceSummary[] };
  /** What this device (the host) holds, shown to the joining device when two sets join. */
  hostCounts?: () => HoldingCounts | null;
}

interface Conn {
  stage: 'await-confirm' | 'await-hello' | 'await-reveal' | 'await-decision' | 'await-agree';
  sid: Buffer;
  k: ReturnType<typeof pairKeys>;
  isk: Buffer;
  born: number;
  tr: Transcript;
  nonceE: Buffer;
  commitN?: Buffer;
  sas?: string;
  pending?: { name: string; platform: string; signKey: Buffer; agreeKey: Buffer; deadline: number; merge?: { v: RosterVerifier; entries: SignedEntry[]; counts: HoldingCounts | null } };
}

/** The existing device. */
export class Existing {
  readonly events: string[] = [];
  readonly #conns = new Map<string, Conn>();
  readonly #now: () => number;
  readonly #id: DeviceIdentity;
  readonly #state: ExistingState;
  readonly #o: ExistingOptions;
  #invite?: Invite;
  /** The code-dependent CPace generator, derived ONCE per invite (see cpace.ts G21). */
  #generator?: Buffer;
  #failures = 0;
  #evaluated = 0;
  #burned = false;
  #used = false;

  constructor(id: DeviceIdentity, state: ExistingState, o: ExistingOptions) {
    this.#id = id;
    this.#state = state;
    this.#o = o;
    this.#now = o.now ?? Date.now;
  }
  toString(): string {
    return '[Existing]';
  }
  toJSON(): { events: string[] } {
    return { events: this.events };
  }
  [INSPECT_CUSTOM](): string {
    return this.toString();
  }

  /** Make a one-time invite. `room` comes from the relay's meeting-point allocator (>= 8 random bytes); random if omitted. */
  openInvite(room: Bytes = random(MIN_ROOM_BYTES)): Invite {
    if (room.length < MIN_ROOM_BYTES) throw new MeshCryptoError('invalid-argument', 'meeting point too short');
    this.#conns.clear();
    this.#failures = this.#evaluated = 0;
    this.#burned = this.#used = false;
    const code = (this.#o.newCode ?? generateCode)();
    const secret = utf8(code);
    const roomCopy = Buffer.from(room);
    // WHY here, once: the generator depends only on (code, room), all fixed for this invite. Deriving it
    // per incoming pake1 let the relay trigger the variable-time, code-dependent maths at will.
    this.#generator = calculateGenerator(secret, PAIR_CI, sidFor(roomCopy));
    this.#invite = new Invite({ room: roomCopy, secret, code, expiresAt: this.#now() + INVITE_LIFETIME_MS });
    return this.#invite;
  }
  get failureCount(): number {
    return this.#failures;
  }
  get evaluatedCount(): number {
    return this.#evaluated;
  }
  get isBurned(): boolean {
    return this.#burned;
  }
  get isSpent(): boolean {
    return this.#used;
  }
  private budgetLeft(): boolean {
    return !!this.#invite && !this.#burned && !this.#used && this.#failures < MAX_FAILURES && this.#now() < this.#invite.expiresAt;
  }
  private fail(why: string): void {
    this.#failures++;
    this.events.push('fail:' + why);
    if (this.#failures >= MAX_FAILURES) {
      this.#burned = true;
      this.events.push('burned');
    }
  }
  /** The transport reports a closed connection. */
  dropConnection(conn: string): void {
    this.#conns.delete(conn);
  }

  /** Feed one message from one connection (any connection: the pipe is hostile). Returns messages for THAT connection. */
  onMessage(conn: string, bytes: Uint8Array): Buffer[] {
    try {
      return this.handle(conn, bytes);
    } catch (e) {
      if (e instanceof MeshCryptoError) {
        // WHY: a connection that did pake1 but has not confirmed is still an ATTEMPT AT THE CODE; garbage there
        // must cost a try like a wrong confirmation does, or the sender gets free work out of us.
        if (this.#conns.get(conn)?.stage === 'await-confirm') this.fail('malformed');
        this.#conns.delete(conn);
        return [];
      }
      throw e; // a bug in this file, not hostile input
    }
  }

  private handle(conn: string, bytes: Uint8Array): Buffer[] {
    if (bytes.length > MAX_MESSAGE_BYTES || !this.#invite || !this.#generator) return [];
    const m = asMap(decode(bytes), 'pairing message');
    const t = asText(m.t, 't', 16);
    const c = this.#conns.get(conn);

    if (t === 'pake1') {
      if (!this.budgetLeft()) return [msg('closed')];
      let Y: Buffer;
      try {
        onlyKeys(m, ['t', 'Y'], 'pake1');
        Y = asBytes(m.Y, 'Y', 32);
      } catch (e) {
        if (e instanceof MeshCryptoError) this.fail('bad pake1'); // a malformed attempt at the code costs a try
        throw e;
      }
      if (this.#conns.size >= MAX_CONNECTIONS) {
        // Bound memory: first drop half-open connections that have sat idle, then the oldest half-open one. WHY not just refuse: opening a connection costs nothing and tries no
        // code, so a few of them shut the real device out. The real one confirms within one round trip; a connection past that stage is never dropped.
        for (const [k, v] of this.#conns) if (v.stage === 'await-confirm' && this.#now() - v.born > HALF_OPEN_TTL_MS) this.#conns.delete(k);
        if (this.#conns.size >= MAX_CONNECTIONS) {
          const oldest = [...this.#conns].find(([, v]) => v.stage === 'await-confirm');
          if (!oldest) return [msg('busy')];
          this.#conns.delete(oldest[0]);
        }
      }
      const sid = sidFor(this.#invite.room);
      const cp = new CPace({ prs: this.#invite.secret, ci: PAIR_CI, sid, role: 'responder', generator: this.#generator });
      const isk = cp.finish({ Y, AD: Buffer.alloc(0) });
      if (!isk) {
        this.fail('low-order point');
        return [msg('rejected')];
      }
      const pake2 = msg('pake2', { Y: cp.Y });
      const tr = new Transcript();
      tr.add('pake1', bytes);
      tr.add('pake2', pake2);
      this.#conns.set(conn, { stage: 'await-confirm', sid, k: pairKeys(isk, sid), isk, born: this.#now(), tr, nonceE: random(SAS_NONCE_BYTES) });
      this.events.push('pake1');
      return [pake2];
    }
    if (!c) return []; // out of order or injected: ignored, not counted

    if (t === 'cN' && c.stage === 'await-confirm') {
      onlyKeys(m, ['t', 'mac'], 'cN');
      const mac = asBytes(m.mac, 'mac', 32);
      if (!this.budgetLeft()) {
        this.#conns.delete(conn);
        return [msg('closed')]; // checked BEFORE evaluating: no 4th guess
      }
      this.#evaluated++;
      if (!ctEqual(mac, confirmMac(c.k.kcN, 'N'))) {
        this.#conns.delete(conn);
        this.fail('bad confirmation');
        return [msg('rejected')];
      }
      this.#used = true; // one successful pairing per code
      c.stage = 'await-hello';
      this.events.push('confirm-ok');
      // E COMMITS to its matching-number nonce here, before it has seen anything from N beyond the proof of the code.
      const cE = msg('cE', { mac: confirmMac(c.k.kcE, 'E'), commit: sasCommit('E', c.nonceE) });
      c.tr.add('cN', bytes);
      c.tr.add('cE', cE);
      return [cE];
    }

    if (t === 'hello' && c.stage === 'await-hello') {
      onlyKeys(m, ['t', 'ct'], 'hello');
      const hi = asMap(open(c.k.kNE, c.sid, 'N2E', 0, asBytes(m.ct, 'ct')), 'hello body');
      onlyKeys(hi, ['name', 'platform', 'signKey', 'agreeKey', 'pop', 'commit', 'merge'], 'hello body');
      const n = {
        name: sanitizeDeviceName(asText(hi.name, 'name', 200)),
        platform: sanitizePlatform(asText(hi.platform, 'platform', 200)),
        signKey: asBytes(hi.signKey, 'signKey', 32),
        // WHY: refuse a weak key here (typed error, connection dropped) rather than throw later from decide().
        agreeKey: requireAgreeKey(hi.agreeKey, 'agreeKey'),
      };
      const commitN = asBytes(hi.commit, 'commit', 32);
      if (!verifySig(n.signKey, popN(c.isk, n.signKey, n.agreeKey), asBytes(hi.pop, 'pop', 64))) throw new MeshCryptoError('bad-signature', 'pop');
      c.tr.add('hello', bytes);
      c.commitN = commitN;
      let merge: NonNullable<Conn['pending']>['merge'];
      if (hi.merge !== undefined && hi.merge !== null) {
        // the joining device's own set (its signed roster log) rides in the sealed hello; it is read and verified here, never taken on its word
        const mm = asMap(hi.merge, 'merge');
        onlyKeys(mm, ['roster', 'counts'], 'merge');
        const entries = asArray(mm.roster, 'roster', MAX_ROSTER_ENTRIES).map((v) => parseEntryValue(v));
        let v: RosterVerifier | null = null;
        try { v = verifyRosterLog(entries); } catch { v = null; }
        // a log that does not verify is refused by name (below, at the reveal), not dropped silently
        merge = { v: v as RosterVerifier, entries, counts: readCounts(mm.counts) };
      }
      c.pending = { ...n, deadline: this.#now() + PROMPT_LIFETIME_MS, ...(merge ? { merge } : {}) };
      c.stage = 'await-reveal';
      // E reveals only now that it holds N's commitment (so neither side can pick its nonce after seeing the other's).
      // WHY the name rides here: sealed under the key only a holder of the code has, so the relay cannot read it, and the new
      // device has it by the time it shows the matching number.
      let name: string | undefined;
      try { name = verifyRosterLog(this.#state.roster).devices.get(toHex(this.#id.deviceId))?.name; } catch { /* benign: without it the other screen simply shows no name */ }
      return [msg('reveal', { ct: seal(c.k.kEN, c.sid, 'E2N', 0, { n: this.#o.testHooks?.revealNonce ?? c.nonceE, ...(name ? { name } : {}) }) })];
    }

    if (t === 'reveal' && c.stage === 'await-reveal' && c.commitN && c.pending) {
      onlyKeys(m, ['t', 'ct'], 'reveal');
      const nonceN = readReveal(open(c.k.kNE, c.sid, 'N2E', 1, asBytes(m.ct, 'ct')));
      // WHY: a nonce that does not hash to the earlier commitment means the number could have been chosen after the fact.
      if (!ctEqual(sasCommit('N', nonceN), c.commitN)) throw new MeshCryptoError('auth-failed', 'matching number commitment');
      c.sas = shortAuthString({ transcript: c.tr.digest(), nonceN, nonceE: c.nonceE });
      c.stage = 'await-decision';
      const n = c.pending;
      let joining: JoiningInfo | undefined;
      if (n.merge) {
        // WHY refused HERE, before any person is asked (threat model P-7, "loud named failure"): a join that can never work (too many devices, a device this set
        // already knows) must not first ask two people to approve it.
        const why = this.mergeRefusal(n);
        if (why) {
          this.#conns.delete(conn);
          this.events.push('refused:' + why.code);
          return [msg('refused', { why: why.code, have: why.have, joining: why.joining, max: MAX_SET_DEVICES })];
        }
        const theirs = n.merge.v;
        // WHY said to the host's person: a device of THIS set that the joining set has removed will be removed here too by this join
        const willRemove = summarize(verifyRosterLog(this.#state.roster), (d) => theirs.removed.has(toHex(d.deviceId)));
        joining = { setId: toHex(theirs.setId), joiner: toHex(deviceIdFor(n.signKey)), devices: summarize(theirs), counts: n.merge.counts, willRemove };
      } else {
        // WHY refused before anyone is asked: a set can only ever know MAX_KNOWN_KEYS devices, removed ones included, and saying yes to a new one past that used to end in an unexplained closed code
        let full: { have: number } | null = null;
        try { const x = verifyRosterLog(this.#state.roster); if (x.knownDeviceIds().length >= MAX_KNOWN_KEYS && !x.devices.has(toHex(deviceIdFor(n.signKey)))) full = { have: x.active().length }; } catch { /* benign: a fault in this device's own list is found when the welcome is built */ }
        if (full) {
          this.#conns.delete(conn);
          this.events.push('refused:too-many-keys');
          return [msg('refused', { why: 'too-many-keys', have: full.have, joining: 1, max: MAX_SET_DEVICES })];
        }
      }
      this.events.push('prompt'); // the only place "Add this device?" can be raised
      const answer = this.#o.onAddPrompt({ name: n.name, platform: n.platform, fingerprint: toBuf(fingerprintFor(n.signKey, n.agreeKey)).toString('hex').slice(0, 8), sas: c.sas, ...(joining ? { joining } : {}) }, conn);
      return answer === undefined ? [] : this.decide(conn, answer);
    }
    if (t === 'agree' && c.stage === 'await-agree' && c.pending) {
      // The joining person said yes too. WHY only now does anything secret leave: both people have seen both device lists and both agreed.
      onlyKeys(m, ['t', 'ct'], 'agree');
      const a = asMap(open(c.k.kNE, c.sid, 'N2E', 2, asBytes(m.ct, 'ct')), 'agree body');
      onlyKeys(a, ['yes'], 'agree body');
      if (a.yes !== true) throw new MeshCryptoError('malformed', 'agree');
      this.#conns.delete(conn);
      if (this.#now() > c.pending.deadline) return [msg('closed')];
      return this.welcomeFor(c, c.pending);
    }
    if (t === 'declined' && c.stage === 'await-agree') {
      // the joining person said no: nothing was added, nothing was sent
      this.#conns.delete(conn);
      this.events.push('joiner-declined');
      return [];
    }
    return [];
  }

  /** What makes a merge impossible, or null. Everything is judged from signed rosters, never from claims. */
  private mergeRefusal(p: NonNullable<Conn['pending']>): { code: MergeRefusal; have: number; joining: number } | null {
    const j = p.merge;
    if (!j || !j.v) return { code: 'bad-roster', have: 0, joining: 0 };
    const me = deviceIdFor(p.signKey);
    const jd = j.v.devices.get(toHex(me));
    if (!jd || j.v.removed.has(toHex(me)) || !ctEqual(jd.signKey, p.signKey) || !ctEqual(jd.agreeKey, p.agreeKey)) return { code: 'not-in-own-set', have: 0, joining: 0 };
    let x: RosterVerifier;
    try { x = verifyRosterLog(this.#state.roster); } catch { return { code: 'bad-roster', have: 0, joining: 0 }; }
    const have = x.active().length;
    const companions = j.v.active().filter((d) => !d.deviceId.equals(me));
    const info = { have, joining: companions.length + 1 };
    if (ctEqual(j.v.setId, x.setId)) return { code: 'same-set', ...info };
    // a device either set has removed is never let back in through the other: the joining one here, and this one by the joining set
    if (x.removed.has(toHex(me)) || j.v.removed.has(toHex(deviceIdFor(this.#id.signKey)))) return { code: 'removed-device', ...info };
    // Every device of both sets ends up listed once; one that either set removed stays removed (join-sets.ts carryOver).
    const keys = new Set([...x.knownDeviceIds(), ...j.v.knownDeviceIds(), toHex(me)]);
    const gone = new Set([...x.removed, ...j.v.removed]);
    const active = new Set([...x.active(), ...companions].map((d) => toHex(d.deviceId)).concat(toHex(me)));
    for (const g of gone) active.delete(g);
    // WHY one more place: a device only the joining set has ever removed is added and removed again on the way, which needs a free place for a moment
    const passing = [...j.v.removed].some((d) => !x.devices.has(d)) ? 1 : 0;
    if (active.size > MAX_SET_DEVICES || (passing && have + (x.devices.has(toHex(me)) ? 0 : 1) >= MAX_SET_DEVICES)) return { code: 'too-many-devices', ...info };
    if (keys.size > MAX_KNOWN_KEYS) return { code: 'too-many-keys', ...info };
    return null;
  }

  /** The human's answer to "Add this device?" for the connection that raised the prompt. */
  decide(conn: string, approved: boolean): Buffer[] {
    const c = this.#conns.get(conn);
    if (!c || c.stage !== 'await-decision' || !c.pending) return [];
    const p = c.pending;
    if (!approved || this.#now() > p.deadline) { this.#conns.delete(conn); return [msg(approved ? 'closed' : 'declined')]; }
    // WHY for EVERY join (owner's decision 2026-12-22): this person said yes, now the person at the NEW device must compare the number and say yes too (and, joining two sets,
    // see what is being joined). Without it a live code plus a hostile relay could capture a new device that never asked anyone. Nothing is added or sent yet.
    // The offer carries no secret (it is sealed only because everything after the code is).
      try {
        const x = verifyRosterLog(this.#state.roster);
        const me = deviceIdFor(p.signKey);
        const all = new Set([...x.active(), ...(p.merge ? p.merge.v.active() : [])].map((d) => toHex(d.deviceId)).concat(toHex(me)));
        for (const g of [...x.removed, ...(p.merge ? p.merge.v.removed : [])]) all.delete(g);
        const offer: MergeOffer = { setId: toHex(this.#state.setId), devices: this.#o.testHooks?.lieInOffer ?? summarize(x), counts: this.#o.hostCounts?.() ?? null, total: all.size };
        c.stage = 'await-agree';
        p.deadline = this.#now() + PROMPT_LIFETIME_MS; // a fresh window: the second person needs time to read both lists
        this.events.push('offer-sent');
        return [msg('offer', { ct: seal(c.k.kEN, c.sid, 'E2N', 1, { setId: Buffer.from(this.#state.setId), devices: summariesValue(offer.devices), counts: countsValue(offer.counts), total: offer.total }) })];
      } catch (e) {
        this.#conns.delete(conn);
        if (e instanceof MeshCryptoError) return [msg('closed')];
        throw e;
      }
  }

  /** Build the welcome (the only message that carries secrets): index 2 under the host-to-joiner key, after the offer. */
  private welcomeFor(c: Conn, p: NonNullable<Conn['pending']>): Buffer[] {
    try {
      // Only now does anything sealed under the set secret leave this device (threat model P-8).
      const devId = deviceIdFor(p.signKey);
      // WHY: a device already on this roster and not removed (a pairing whose welcome was lost, a device joining a second time) is not added again (a key is never added twice);
      // it proved the code and both people agreed, so it simply gets the welcome again.
      let current: RosterVerifier | null = null;
      try { current = verifyRosterLog(this.#state.roster); } catch { current = null; }
      const already = !!current && current.active().some((d) => d.deviceId.equals(devId));
      // WHY heads only: `seen` cites this device's own latest entry plus the current heads, never every id,
      // so the entry stays small however long the roster is (it used to break past 1024 entries).
      const add = already ? null : makeAddEntry(this.#id, { name: freeDeviceName(p.name, current?.active().map((d) => d.name) ?? []), platform: p.platform, signKey: p.signKey, agreeKey: p.agreeKey }, seenForNextEntry(this.#state.roster, this.#id.deviceId), this.#now());
      // WHY (third review, serious 2): an add the roster would void (set full at MAX_SET_DEVICES, too many keys) must not be handed to a new device as if it had worked. verifyRosterLog throws for the arrival limits and marks the rest void.
      if (add) {
        let probe: ReturnType<typeof verifyRosterLog> | null = null;
        try { probe = verifyRosterLog([...this.#state.roster, add]); } catch (e) {
          // only the limits matter here; any other fault in this device's own roster is what N's own checks are for
          if (e instanceof MeshCryptoError && /too many device keys/.test(e.message)) throw e;
        }
        if (probe?.facts.get(toHex(add.id))?.void) throw new MeshCryptoError('bad-roster', 'set full');
      }
      const secrets: { [gen: string]: CborValue } = {};
      for (const [g, S] of this.#state.secrets) secrets[String(g)] = sealSecretTo(p.agreeKey, this.#state.setId, g, S, this.#id.deviceId, devId);
      const welcome = {
        setId: this.#state.setId,
        roster: (add ? [...this.#state.roster, add] : [...this.#state.roster]).map(entryToValue),
        secrets,
        stmts: Object.fromEntries([...(this.#state.stmts ?? [])].map(([g, m]) => [String(g), Buffer.from(m)])),
        signKey: this.#id.signKey,
        agreeKey: this.#id.agreeKey,
        pop: signWith(this.#id, popE(c.isk, p, this.#id)),
      };
      const sealed = seal(c.k.kEN, c.sid, 'E2N', 2, welcome as CborValue);
      this.events.push('welcome-sent');
      if (add) this.#o.onAdded?.(add);
      return [msg('welcome', { ct: sealed })];
    } catch (e) {
      // WHY: decide() is called from UI code, not through onMessage; a refusal here (for instance a key that
      // cannot be sealed to) must end this pairing, not escape into the caller's click handler.
      if (e instanceof MeshCryptoError) return [msg('closed')];
      throw e;
    }
  }
}

/** The result of a successful pairing. The set secrets are #private: readable by name, never printed. */
export class PairingSuccess {
  readonly ok = true as const;
  readonly setId: Buffer;
  readonly roster: SignedEntry[];
  readonly devices: Map<string, RosterDevice>;
  readonly existing: { signKey: Buffer; agreeKey: Buffer; deviceId: Buffer };
  /** Matching number to show; compare with the existing device's screen. */
  readonly sas: string;
  readonly #secrets: Map<number, Buffer>;
  constructor(o: { setId: Buffer; secrets: Map<number, Buffer>; stmts?: Map<number, Buffer>; roster: SignedEntry[]; devices: Map<string, RosterDevice>; existing: { signKey: Buffer; agreeKey: Buffer; deviceId: Buffer }; sas: string }) {
    this.setId = o.setId;
    this.roster = o.roster;
    this.devices = o.devices;
    this.existing = o.existing;
    this.sas = o.sas;
    this.#secrets = o.secrets;
    this.stmts = o.stmts ?? new Map();
  }
  /** generation -> signed statement, as the host held it (public data; checked by the device layer). */
  readonly stmts: Map<number, Buffer>;
  /** generation -> set secret. SECRET. */
  get secrets(): Map<number, Buffer> {
    return this.#secrets;
  }
  toString(): string {
    return `[PairingSuccess ${this.setId.toString('hex').slice(0, 8)}]`;
  }
  toJSON(): { ok: true; setId: string; sas: string } {
    return { ok: true, setId: this.setId.toString('hex'), sas: this.sas };
  }
  [INSPECT_CUSTOM](): string {
    return this.toString();
  }
}
export type PairingResult = PairingSuccess | { ok: false; why: string };

export interface NewDeviceInvite {
  room: Bytes;
  secret: Bytes;
}

/** The new device. */
export class NewDevice {
  result: PairingResult | null = null;
  private stage: 'start' | 'await-pake2' | 'await-cE' | 'await-reveal' | 'await-offer' | 'await-agree' | 'await-welcome' | 'failed' | 'done' = 'start';
  /** Joining two sets: this device's own set (sent in the hello), and what the host offered back. */
  readonly #merge?: MergeDeclaration;
  #offer?: MergeOffer;
  readonly #id: DeviceIdentity;
  readonly #me: { name: string; platform: string };
  readonly #hooks?: { revealNonce?: Buffer };
  readonly #cp: CPace;
  readonly #sid: Buffer;
  readonly #tr = new Transcript();
  readonly #nonceN = random(SAS_NONCE_BYTES);
  #commitE?: Buffer;
  #isk?: Buffer;
  #k?: ReturnType<typeof pairKeys>;
  #sas?: string;
  /**
   * `testHooks` is a TEST SEAM ONLY: `revealNonce` reveals a nonce other than the committed one, to prove the
   * other side refuses it. Production never passes it.
   */
  constructor(id: DeviceIdentity, invite: NewDeviceInvite, me: { name: string; platform: string }, testHooks?: { revealNonce?: Buffer }, merge?: MergeDeclaration) {
    this.#id = id;
    this.#merge = merge;
    // WHY cleaned on the way OUT too: the same functions guard every path, and a name the other side
    // would refuse for length should not abort a pairing the user started.
    this.#me = { name: sanitizeDeviceName(me.name), platform: sanitizePlatform(me.platform) };
    this.#hooks = testHooks;
    this.#sid = sidFor(invite.room);
    this.#cp = new CPace({ prs: invite.secret, ci: PAIR_CI, sid: this.#sid, role: 'initiator' });
  }
  toString(): string {
    return `[NewDevice ${this.stage}]`;
  }
  toJSON(): { stage: string; result: PairingResult | null } {
    return { stage: this.stage, result: this.result };
  }
  [INSPECT_CUSTOM](): string {
    return this.toString();
  }
  get stageName(): string {
    return this.stage;
  }
  start(): Buffer {
    this.stage = 'await-pake2';
    const pake1 = msg('pake1', { Y: this.#cp.Y });
    this.#tr.add('pake1', pake1);
    return pake1;
  }
  private failWith(why: string): Buffer[] {
    this.stage = 'failed';
    this.result = { ok: false, why };
    return [];
  }
  onMessage(bytes: Uint8Array): Buffer[] {
    try {
      return this.handle(bytes);
    } catch (e) {
      if (e instanceof MeshCryptoError) return []; // injected junk: ignored, still waiting
      throw e;
    }
  }
  private handle(bytes: Uint8Array): Buffer[] {
    if (bytes.length > MAX_MESSAGE_BYTES || this.stage === 'failed' || this.stage === 'done') return [];
    const m = asMap(decode(bytes), 'pairing message');
    const t = asText(m.t, 't', 16);
    if (t === 'rejected' || t === 'closed' || t === 'busy') return this.failWith(t);
    if (t === 'refused' && this.stage !== 'await-pake2') {
      // the host judged the two sets cannot be joined (too many devices, a device it already knows ...): a named reason, no person was asked
      const why = asText(m.why, 'why', 32);
      this.#refusal = { why, have: asUint(m.have, 'have', 1e6), joining: asUint(m.joining, 'joining', 1e6) };
      return this.failWith('refused:' + why);
    }
    if (t === 'pake2' && this.stage === 'await-pake2') {
      onlyKeys(m, ['t', 'Y'], 'pake2');
      const isk = this.#cp.finish({ Y: asBytes(m.Y, 'Y', 32), AD: Buffer.alloc(0) });
      if (!isk) return this.failWith('low-order');
      this.#isk = isk;
      this.#k = pairKeys(isk, this.#sid);
      this.stage = 'await-cE';
      this.#tr.add('pake2', bytes);
      const cN = msg('cN', { mac: confirmMac(this.#k.kcN, 'N') });
      this.#tr.add('cN', cN);
      return [cN];
    }
    if (t === 'cE' && this.stage === 'await-cE' && this.#k && this.#isk) {
      onlyKeys(m, ['t', 'mac', 'commit'], 'cE');
      if (!ctEqual(asBytes(m.mac, 'mac', 32), confirmMac(this.#k.kcE, 'E'))) return this.failWith('E failed confirmation');
      this.#commitE = asBytes(m.commit, 'commit', 32);
      this.#tr.add('cE', bytes);
      this.stage = 'await-reveal';
      // Only now, with the other side proven to hold the code, does this device reveal its name and keys.
      // It also COMMITS to its matching-number nonce, before it has seen E's.
      const hello = { name: this.#me.name, platform: this.#me.platform, signKey: this.#id.signKey, agreeKey: this.#id.agreeKey, pop: signWith(this.#id, popN(this.#isk, this.#id.signKey, this.#id.agreeKey)), commit: sasCommit('N', this.#nonceN),
        ...(this.#merge ? { merge: { roster: this.#merge.roster.map(entryToValue), counts: countsValue(this.#merge.counts) } } : {}) };
      const out = msg('hello', { ct: seal(this.#k.kNE, this.#sid, 'N2E', 0, hello) });
      this.#tr.add('hello', out);
      return [out];
    }
    if (t === 'reveal' && this.stage === 'await-reveal' && this.#k && this.#commitE) {
      onlyKeys(m, ['t', 'ct'], 'reveal');
      const body = asMap(open(this.#k.kEN, this.#sid, 'E2N', 0, asBytes(m.ct, 'ct')), 'reveal');
      onlyKeys(body, ['n', 'name'], 'reveal');
      const nonceE = asBytes(body.n, 'nonce', SAS_NONCE_BYTES);
      if (body.name !== undefined) this.#peerName = sanitizeDeviceName(asText(body.name, 'name', 200));
      // WHY: E's nonce must hash to the commitment E sent BEFORE it saw ours; otherwise the number is not trustworthy.
      if (!ctEqual(sasCommit('E', nonceE), this.#commitE)) return this.failWith('matching number commitment broken');
      this.#sas = shortAuthString({ transcript: this.#tr.digest(), nonceN: this.#nonceN, nonceE });
      this.stage = 'await-offer';
      return [msg('reveal', { ct: seal(this.#k.kNE, this.#sid, 'N2E', 1, { n: this.#hooks?.revealNonce ?? this.#nonceN }) })];
    }
    if (t === 'offer' && this.stage === 'await-offer' && this.#k) {
      onlyKeys(m, ['t', 'ct'], 'offer');
      const o = asMap(open(this.#k.kEN, this.#sid, 'E2N', 1, asBytes(m.ct, 'ct')), 'offer body');
      onlyKeys(o, ['setId', 'devices', 'counts', 'total'], 'offer body');
      this.#offer = { setId: toHex(asBytes(o.setId, 'setId', 32)), devices: readSummaries(o.devices), counts: readCounts(o.counts), total: asUint(o.total, 'total', 1e6) };
      this.stage = 'await-agree'; // waits for THIS device's person: agree(true | false)
      return [];
    }
    if (t === 'declined' && (this.stage === 'await-welcome' || this.stage === 'await-offer' || this.stage === 'await-agree')) return this.failWith('declined');
    if (t === 'welcome' && this.stage === 'await-welcome' && this.#k && this.#isk) {
      const w = asMap(open(this.#k.kEN, this.#sid, 'E2N', 2, asBytes(m.ct, 'ct')), 'welcome');
      onlyKeys(w, ['setId', 'roster', 'secrets', 'stmts', 'signKey', 'agreeKey', 'pop'], 'welcome');
      return this.finishWelcome(w);
    }
    return [];
  }
  private finishWelcome(w: { [k: string]: CborValue }): Buffer[] {
    const e = { signKey: asBytes(w.signKey, 'signKey', 32), agreeKey: requireAgreeKey(w.agreeKey, 'agreeKey') };
    const isk = this.#isk as Buffer;
    if (!verifySig(e.signKey, popE(isk, this.#id, e), asBytes(w.pop, 'pop', 64))) return this.failWith('E proof of possession');
    const entries = asArray(w.roster, 'roster', MAX_ROSTER_ENTRIES).map((v) => parseEntryValue(v));
    let verified;
    try {
      verified = verifyRosterLog(entries);
    } catch {
      return this.failWith('bad roster');
    }
    const setId = asBytes(w.setId, 'setId', 32);
    // WHY: the set id (also the relay room) must be the one derived from the genesis device's key, so E cannot hand us a roster for a different room.
    if (!ctEqual(setId, verified.setId)) return this.failWith('set id does not match roster');
    const eId = deviceIdFor(e.signKey);
    const eDev = verified.devices.get(toHex(eId));
    if (!eDev || !ctEqual(eDev.agreeKey, e.agreeKey)) return this.failWith('existing device not in roster');
    const me = verified.devices.get(toHex(this.#id.deviceId));
    if (!me || !ctEqual(me.signKey, this.#id.signKey) || !ctEqual(me.agreeKey, this.#id.agreeKey)) return this.failWith('roster does not contain me');
    // WHY: `devices` lists removed devices too. A welcome from one, or one that would leave this device removed, is not a set to join.
    if (verified.removed.has(toHex(eId)) || verified.removed.has(toHex(this.#id.deviceId))) return this.failWith('welcome shows a removed device');
    // WHY (a third set cannot be spliced in): what this person agreed to is the OFFER. The welcome's roster must hold exactly the offered devices (plus this one), or the
    // pairing is refused and nothing is stored.
    // (this device itself may already be on the host's list: a join that was begun before and not finished is simply done again)
    const offered = new Set((this.#offer?.devices ?? []).map((d) => d.id));
    offered.delete(toHex(this.#id.deviceId));
    const got = new Set(summarize(verified).map((d) => d.id));
    got.delete(toHex(this.#id.deviceId));
    if (!this.#offer || toHex(setId) !== this.#offer.setId || got.size !== offered.size || [...got].some((g) => !offered.has(g))) return this.failWith('welcome does not match offer');
    const sealed = asMap(w.secrets, 'secrets');
    const gens = Object.keys(sealed);
    if (gens.length === 0 || gens.length > MAX_KEPT_SECRETS) return this.failWith('secrets');
    const secrets = new Map<number, Buffer>();
    for (const g of gens) {
      const gen = asUint(Number(g), 'gen', 0xffffffff);
      if (String(gen) !== g) return this.failWith('secrets');
      const S = openSecret(this.#id.agreeSecret, asBytes(sealed[g], 'sealed secret'), setId, gen, eId, this.#id.deviceId);
      if (S.length !== SET_SECRET_LENGTH) return this.failWith('secrets');
      secrets.set(gen, S);
    }
    const stmts = new Map<number, Buffer>();
    if (w.stmts !== undefined) for (const [g, m] of Object.entries(asMap(w.stmts, 'stmts'))) stmts.set(asUint(Number(g), 'gen', 0xffffffff), asBytes(m, 'stmt'));
    this.stage = 'done';
    this.result = new PairingSuccess({ setId, secrets, stmts, roster: entries, devices: verified.devices, existing: { ...e, deviceId: eId }, sas: this.#sas as string });
    return [];
  }
  #peerName?: string;
  /** The host's name, only alongside the matching number the person compares: it is what the host calls itself, nothing more. */
  get peerName(): string | undefined {
    return this.#sas ? this.#peerName : undefined;
  }
  /** The matching number, available once E's nonce has been revealed and checked against its commitment. */
  get sas(): string | undefined {
    return this.#sas;
  }
  /** Joining two sets: what the host's set holds, once the host's person said yes. Null until then (and for an ordinary pairing). */
  get offer(): MergeOffer | undefined {
    return this.stage === 'await-agree' ? this.#offer : undefined;
  }
  /** Why the host refused the join (a named code with the numbers), when it did. */
  get refusal(): { why: string; have: number; joining: number } | undefined {
    return this.#refusal;
  }
  #refusal?: { why: string; have: number; joining: number };
  /** This device's person's answer to the offer. `true` lets the host build the welcome; `false` ends the pairing with nothing changed on either side. */
  agree(yes: boolean): Buffer[] {
    if (this.stage !== 'await-agree' || !this.#k) return [];
    if (!yes) { this.failWith('declined-here'); return [msg('declined')]; }
    this.stage = 'await-welcome';
    return [msg('agree', { ct: seal(this.#k.kNE, this.#sid, 'N2E', 2, { yes: true }) })];
  }
}
