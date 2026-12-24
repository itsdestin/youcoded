// Signed entries and the device roster (T5 C8; design 5.1 "Roster", 6.2).
//
// CONVERGENCE BY CONSTRUCTION (second-round review 2026-11-14, N1-N3, N7; T5 gaps G6-G8). The roster state (who is a member, who was
// removed, names, which entries count) is a PURE FUNCTION OF THE SET of valid signed entries a device holds. Order of arrival,
// duplicates and timing play no part: two devices holding the same set hold the same state, so "patch one interleaving at a time" is over.
//  * An entry is held only when its signature verifies against the key of an `add` we hold and every entry it cites is held. An entry that
//    cannot be judged YET is not part of the set (device-core.ts parks it, bounded per delivering member, and asks for what it rests on);
//    junk that does not verify is ignored as if never seen and costs nobody anything (N2).
//  * Entries form a DAG through `seen` (signed). Canonical order = (depth, id). Whether an entry has any EFFECT ("void" or not) is decided
//    from the set alone:
//      - its signer must have been introduced by an effective `add` among its ancestors, else void (a ghost admitted by a void entry is no
//        member, and nothing it signs counts);
//      - `add` of a device already introduced is void (a key is never overwritten);
//      - REMOVED IS GONE FOR GOOD (owner's decision 2026-12-22): removals only add up and none cancels another. A removal counts whether or not
//        its signer was itself removed at the same time; only one written after its signer had SEEN that signer's own removal does not. So two
//        devices that remove each other while apart are both out, and a removed device can never come back. Trade-off, accepted: with a stolen
//        device's keys and a relay that does not stop it, a thief can back-date removals of the other devices, which then pair again;
//      - every other entry a removed device signed that the removal did NOT see (not an ancestor of it) is void, as is anything signed after
//        seeing its own removal. So a removed member can never hand out further changes, and devices it admitted concurrently are not members
//        (N7). A device a removed member admitted EARLIER stays a member until removed by hand (it may be honest: the owner's phone, paired
//        through a laptop that was later lost).
// The shared SECRET follows the roster the same way (crypto/generation.ts, device-core.ts): its identity names the exact set of excluded
// devices it was made for, there is a derived order of who makes the next one with takeover, and any holder can re-seal the same secret.
//
// WHAT THE VERIFIER GUARANTEES: signatures and ids; `seen` names entries already held, no repeats, genesis names nothing and is a self-add;
// `add` bodies are well formed; per-device quota of MAX_ENTRIES_PER_DEVICE and a reserve of removals when the log is nearly full.
// WHAT IT NO LONGER ENFORCES AT ARRIVAL: "entry has seen its signer's previous entry" (a fork by one device is harmless now: each entry is
// judged by its own ancestors) and the removed-signer rules, which are state (void), not refusal, so arrival order cannot change them.
//
// Entry id and signature (gap G5, previously unspecified):
//   id        = SHA-256( LABEL+"entry\0" || canonical{chat, kind, body, seen, at, device} )
//   signature = Ed25519( LABEL+"entry-sig\0" || id )
// The id depends only on content, so two devices compute the same id; the signature covers the
// id, so any edit to any field breaks it. `witness` and `cutoff` entries use the same rule.
import { LABEL, concat, ctEqual, sha256, toHex, utf8, type Bytes } from './bytes';
import { CborValue, asArray, asBytes, asMap, asText, asUint, decode, encode, type CborMap } from './cbor';
import { MeshCryptoError, guard } from './errors';
import { foldAt, plausibleAt } from '../control/clock';
import { deviceIdFor, requireAgreeKey, setIdFor, signWith, verifySig, type DeviceIdentity } from './identity';
import { FRAME_VERSION } from './frames';
import { MAX_KNOWN_KEYS, MAX_SET_DEVICES, ROSTER_MAX_PER_SIGNER } from './limits';

// WHY 16384 (was 8192: raised with the lifetime key limit, so 60 signers' whole allowance still fits): a log has to be verifiable in one welcome message even when long; ancestry
// bookkeeping is n*n/8 bytes (8 MiB at the cap), still small.
export const MAX_ROSTER_ENTRIES = 16384;
export const MAX_DEVICE_NAME = 40;
const MAX_PLATFORM = 32;
// WHY 64 (was 1024 at parse): `seen` names the CURRENT heads, never every id, so it stays small
// however long the log grows; the old cap let a pairing build an entry its own receiver refused.
export const MAX_SEEN = 64;

export interface SignedEntry {
  id: Buffer;
  kind: string;
  /** The SIGNER's device id. */
  device: Buffer;
  chat: string | null;
  body: CborValue;
  seen: Buffer[];
  at: number;
  signature: Buffer;
  /** Names a reader must understand to act on this entry (PROTOCOL.md "Versions"). Absent when there are none. */
  must?: string[];
  /** Envelope fields this build does not know. They, and `must`, are under the id and the signature. */
  extra?: Record<string, CborValue>;
}
export interface EntryFields {
  kind: string;
  body: CborValue;
  /** Ids of entries this one has seen: order never depends on clocks. */
  seen?: Bytes[];
  at: number;
  chat?: string | null;
  must?: string[];
  extra?: Record<string, CborValue>;
}

// ---- versions (PROTOCOL.md "Versions")
/** The `must` names this build understands. None yet: a later build adds its own here (a test does, to stand for the update). */
export const UNDERSTANDS = new Set<string>();
export const understood = (e: SignedEntry): boolean => (e.must ?? []).every((n) => UNDERSTANDS.has(n));
const MAX_MUST = 8;
const MAX_MUST_NAME = 64;
/** Fields this build does not know, per entry: enough for any real addition, too small to fill a log with. */
export const MAX_UNKNOWN_BYTES = 16 * 1024;
const ENVELOPE = ['id', 'kind', 'device', 'chat', 'body', 'seen', 'at', 'signature', 'must'];
/** False when what this build does not know in `e` (envelope fields; body fields beyond `known`, also inside the maps named by `nested`; the whole body of a kind it does not know) is over the cap. */
export function unknownFits(e: SignedEntry, known: readonly string[] | undefined, nested: Record<string, readonly string[]> = {}): boolean {
  const strange: CborValue[] = [e.extra ?? {}];
  const isMap = (v: unknown): v is Record<string, CborValue> => !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array);
  const rest = (v: Record<string, CborValue>, ok: readonly string[]): void => { strange.push(Object.fromEntries(Object.entries(v).filter(([k]) => !ok.includes(k))) as CborValue); };
  if (known === undefined) strange.push(e.body);
  else if (isMap(e.body)) {
    rest(e.body, known);
    for (const [k, v] of Object.entries(e.body)) if (known.includes(k) && nested[k] && isMap(v)) rest(v, nested[k]);
  }
  // (each part costs a byte or two even when empty, which the cap does not notice)
  return encode(strange).length <= MAX_UNKNOWN_BYTES;
}
/** The body fields of the device-list kinds (join-sets.ts writes `merge` and `moved`). */
const ROSTER_BODY: Record<string, readonly string[]> = {
  add: ['name', 'platform', 'signKey', 'agreeKey'], remove: ['target', 'cutoff'], hello: ['frames'], rename: ['name'], 'super-host': ['to'], merge: ['from'], moved: ['to', 'roster', 'secrets', 'stmts'],
};

const entryRest = (e: { chat: string | null; kind: string; body: CborValue; seen: Bytes[]; at: number; device: Bytes; must?: string[]; extra?: Record<string, CborValue> }): CborValue => ({
  ...e.extra,
  ...(e.must?.length ? { must: e.must } : {}),
  chat: e.chat,
  kind: e.kind,
  body: e.body,
  seen: e.seen,
  at: e.at,
  device: e.device,
});
const entryId = (rest: CborValue): Buffer => sha256(utf8(LABEL + 'entry\0'), encode(rest));
const entrySigMessage = (id: Bytes): Buffer => concat(utf8(LABEL + 'entry-sig\0'), id);

export function signEntry(signer: DeviceIdentity, f: EntryFields): SignedEntry {
  if ((f.seen?.length ?? 0) > MAX_SEEN) throw new MeshCryptoError('invalid-argument', 'too many seen ids');
  const seen = (f.seen ?? []).map((s) => Buffer.from(s));
  const base = { chat: f.chat ?? null, kind: f.kind, body: f.body, seen, at: f.at, device: signer.deviceId, ...(f.must?.length ? { must: f.must } : {}), ...(f.extra ? { extra: f.extra } : {}) };
  const id = entryId(entryRest(base));
  return { ...base, id, signature: signWith(signer, entrySigMessage(id)) };
}

/** True only if the id matches the content AND the signature verifies under `signKey`. Never throws. */
export function verifyEntry(e: SignedEntry, signKey: Bytes): boolean {
  try {
    if (!ctEqual(deviceIdFor(signKey), e.device)) return false;
    const want = entryId(entryRest(e));
    return ctEqual(e.id, want) && verifySig(signKey, entrySigMessage(want), e.signature);
  } catch {
    return false;
  }
}

export const entryToValue = (e: SignedEntry): CborValue => ({ ...e.extra, ...(e.must?.length ? { must: e.must } : {}), id: e.id, kind: e.kind, device: e.device, chat: e.chat, body: e.body, seen: e.seen, at: e.at, signature: e.signature });
export const encodeEntry = (e: SignedEntry): Buffer => encode(entryToValue(e));

/** Parse of an entry from a decoded value (the signature is NOT checked here; call verifyEntry). */
export function parseEntryValue(v: unknown): SignedEntry {
  return guard(() => {
    const m = asMap(v, 'entry');
    const must = m.must === undefined ? undefined : asArray(m.must, 'must', MAX_MUST).map((n) => asText(n, 'must', MAX_MUST_NAME));
    if (must && !must.length) bad('must');   // WHY: absent and empty would be two spellings of one entry
    const extra = Object.fromEntries(Object.entries(m).filter(([k]) => !ENVELOPE.includes(k)));
    if (encode(extra as CborValue).length > MAX_UNKNOWN_BYTES) bad('unknown fields');
    return {
      ...(must ? { must } : {}),
      ...(Object.keys(extra).length ? { extra: extra as Record<string, CborValue> } : {}),
      id: asBytes(m.id, 'id', 32),
      kind: asText(m.kind, 'kind', 64),
      device: asBytes(m.device, 'device', 16),
      chat: m.chat === null ? null : asText(m.chat, 'chat', 256),
      // WHY: a missing body parsed as `undefined` re-encodes identically, a second spelling of one entry.
      body: m.body === undefined ? bad('body') : (m.body as CborValue),
      seen: asArray(m.seen, 'seen', MAX_SEEN).map((s) => asBytes(s, 'seen id', 32)),
      at: asUint(m.at, 'at'),
      signature: asBytes(m.signature, 'signature', 64),
    };
  });
}
const bad = (what: string): never => {
  throw new MeshCryptoError('malformed', what);
};
export const parseEntry = (bytes: Uint8Array): SignedEntry => parseEntryValue(decode(bytes));

// ---- device names shown to people (threat model P-5) ----
// ONE function for names and one for platforms, applied wherever a string from outside becomes a
// value (parse time) and wherever one is built, so no path can show or store a raw one.
// Removed: control, format (bidi marks/overrides, zero-width, soft hyphen, tag characters),
// surrogate and private-use characters, line/paragraph separators, and the blank-looking letters
// (hangul fillers U+115F/1160/3164/FFA0, braille blank U+2800, combining grapheme joiner U+034F,
// khmer vowel inherents). Runs of spaces collapse. Emptiness is checked AFTER stripping.
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}\u034F\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]/gu;
export function sanitizeDeviceName(raw: string): string {
  const cleaned = Array.from(String(raw).replace(UNSAFE_CHARS, '').replace(/\p{Z}+/gu, ' ').trim()).slice(0, MAX_DEVICE_NAME).join('').trim();
  return cleaned || 'Unnamed device';
}
/** The name a JOINING device is saved under: "name 2", then 3, when a device already listed has it. Names are never changed afterwards by this. */
export function freeDeviceName(name: string, taken: readonly string[]): string {
  const used = new Set(taken.map((t) => t.toLowerCase()));
  const want = sanitizeDeviceName(name);
  let out = want;
  for (let n = 2; used.has(out.toLowerCase()); n++) out = `${Array.from(want).slice(0, MAX_DEVICE_NAME - ` ${n}`.length).join('').trim()} ${n}`;
  return out;
}
/** Platform strings ("linux", "android", "Win32 (x64)"): allow-list of ASCII letters, digits and a little punctuation. */
export function sanitizePlatform(raw: string): string {
  const cleaned = String(raw).replace(/[^A-Za-z0-9 ._+/()-]/g, '').replace(/ +/g, ' ').trim().slice(0, MAX_PLATFORM).trim();
  return cleaned || 'unknown';
}

// ---- roster entry kinds ----
export interface RosterDeviceInfo {
  name: string;
  platform: string;
  signKey: Buffer;
  agreeKey: Buffer;
}
export interface RosterDevice extends RosterDeviceInfo {
  deviceId: Buffer;
}

const addBody = (d: RosterDeviceInfo): CborValue => ({ name: sanitizeDeviceName(d.name), platform: sanitizePlatform(d.platform), signKey: d.signKey, agreeKey: d.agreeKey });

/** The first entry of a set: the first device adds itself. setId derives from this device's signing key. */
export const makeGenesisEntry = (self: DeviceIdentity, name: string, platform: string, at: number): SignedEntry =>
  signEntry(self, { kind: 'add', body: addBody({ name, platform, signKey: self.signKey, agreeKey: self.agreeKey }), seen: [], at });
/** An existing device admits a new one. */
export const makeAddEntry = (signer: DeviceIdentity, device: RosterDeviceInfo, seen: Bytes[], at: number, must?: string[]): SignedEntry =>
  signEntry(signer, { kind: 'add', body: addBody(device), seen, at, ...(must ? { must } : {}) });
/** `cutoff` is carried opaquely; its meaning is the decide layer's. */
export const makeRemoveEntry = (signer: DeviceIdentity, target: Bytes, seen: Bytes[], at: number, cutoff?: CborValue): SignedEntry =>
  signEntry(signer, { kind: 'remove', body: { target, cutoff }, seen, at });
/** A device's first entry of its own: "I finished joining". Until a device has signed something it is only "pending" (review N8). */
export const makeHelloEntry = (signer: DeviceIdentity, seen: Bytes[], at: number, frames: number = FRAME_VERSION): SignedEntry => signEntry(signer, { kind: 'hello', body: { frames }, seen, at });
/** The ONE super-host role marker. A device signs "the super-host is `to`" or "there is none" (`to: null`, which is how the holder switches off).
 *  WHY a single statement about the whole set: the newest wins (one written after seeing another; between two that did not see each other, signed time, then signer id, then entry id) and every device honours only the newest, so a holder that
 *  was asleep during a move stops acting by itself when it sees the newer one. WHY only the holder's own statement may TAKE the role (`to` must be the signer, see `fold`): any
 *  member could otherwise name a device that never agreed, and the set would believe someone keeps its chats. A removed device's statement is voided like any other entry of its own. */
export const makeSuperHostEntry = (signer: DeviceIdentity, to: Bytes | null, seen: Bytes[], at: number): SignedEntry =>
  signEntry(signer, { kind: 'super-host', body: { to: to === null ? null : Buffer.from(to) }, seen, at });
function readSuperHost(body: unknown): Buffer | null {
  const m = asMap(body, 'super-host body');
  return m.to === null ? null : asBytes(m.to, 'super-host to', 16);
}
/** The time the role comparison looks at: the control log's own `foldAt` (one set of limits, control/clock.ts). WHY a ceiling: `at` is any whole number a member picks, and a far-future value must not be able to win every later race.
 *  A time past 1 January 2100 counts as no time at all, so it loses to any real time and a tie is broken by ids. A fixed number, never "now": every device must pick the same winner. */
export const roleAt = foldAt;
export const makeRenameEntry = (signer: DeviceIdentity, name: string, seen: Bytes[], at: number): SignedEntry =>
  signEntry(signer, { kind: 'rename', body: { name: sanitizeDeviceName(name) }, seen, at });

function readAdd(body: unknown): RosterDeviceInfo {
  const m: CborMap = asMap(body, 'add body');
  // WHY sanitise HERE: this is the one place every add (genesis, pairing welcome, keeper log) is read,
  // so a verified roster never carries a raw name; the signature still covers the raw bytes sent.
  return {
    name: sanitizeDeviceName(asText(m.name, 'name', 200)),
    platform: sanitizePlatform(asText(m.platform, 'platform', 200)),
    signKey: asBytes(m.signKey, 'signKey', 32),
    // WHY: a weak (low-order) agreement key would make every later sealing to this device throw, and
    // lets any member poison key rotation; refuse it where it is parsed, with the module's typed error.
    agreeKey: requireAgreeKey(m.agreeKey, 'agreeKey'),
  };
}

/** What the verifier can prove about one entry. */
export interface EntryFacts {
  /** Position in the canonical order (depth, then id): the same on every device that holds the same set. */
  index: number;
  /** Signer's device id, hex. */
  signer: string;
  kind: string;
  /** The entry's `seen` closure contains an effective removal of its own signer: the signer knew it was removed. */
  signerKnewOwnRemoval: boolean;
  /** True when the entry has no effect (see "VOID" in the header). It still counts as an ancestor. */
  void: boolean;
  /** Why it has no effect (diagnostics only). */
  why?: string;
}

export interface VerifiedRoster {
  setId: Buffer;
  /** Every device that was effectively introduced, by hex device id. Includes removed devices (see file header). */
  devices: Map<string, RosterDevice>;
  /** Per entry id (hex). */
  facts: Map<string, EntryFacts>;
  /** True iff entry `a` is in the `seen` closure of entry `b` (so `a` provably came first). False for unknown ids or a === b. */
  happenedBefore(a: Bytes, b: Bytes): boolean;
}

// WHY QUOTAS (review finding 4): any member can write valid entries as fast as it can sign them (renames change nothing and are
// nearly free), so the log needs a per-device ceiling that every device computes the same way from the log alone. 512 is far above
// what a person produces (a handful of renames over years) and 16 devices x 512 stays under the hard cap.
// (Third review, finding 6: 512 became 256 so that MAX_KNOWN_KEYS signers can never fill the log; the relay uses the same number.)
export const MAX_ENTRIES_PER_DEVICE = ROSTER_MAX_PER_SIGNER;
export { MAX_KNOWN_KEYS, MAX_SET_DEVICES };
// WHY RESERVE (finding 4, "full-log dead end"): when the log is nearly full, adds and renames are refused but a REMOVE is still
// accepted, so a device that somehow fills the log can still be removed.
export const ROSTER_REMOVE_RESERVE = 64;

/** THE CAP INVARIANT (third review, "volume defeats a limit"). Every limit in this layer obeys one rule:
 *    1. it is counted PER SIGNER, against the entry's verified signer (a signature that checked), never against whoever delivered it;
 *    2. when it is reached it drops only THAT signer's own excess, never another signer's entry;
 *    3. what is dropped is chosen from the set alone (canonical order), so no device's answer depends on arrival order.
 *  So a hostile member that floods can only lose its own entries; no honest device's entry is ever displaced by it. The caps: entries per
 *  signer (MAX_ENTRIES_PER_DEVICE), parked entries per delivering member and stale secrets per minter (device-core.ts), waiting
 *  frames per relay-stamped writer (link.ts), roster entries answered per peer (device-core.ts). Generic test: tests/mesh/round3.test.ts. */
// WHY no limit on how many devices one signer may add or remove (2026-12-22): there used to be 4 adds and 8 removals for the life of a device, which
// ordinary re-pairing used up, silently. What bounds the work and the size of the set is MAX_KNOWN_KEYS (keys ever named) and MAX_SET_DEVICES.
// WHY every kind of entry is judged against its signer's removal, not a list of kinds: the list missed the joining entries, and a kind added later must be covered
// without anyone remembering to add it. `merge` alone still counts when written at the same moment as the removal (never after seeing it): it records older groups whose
// chats were already handed over, and dropping it would make those unreadable. join-sets.ts legacySetIds ranks a removed device's records last.
const COUNTS_BESIDE_REMOVAL = new Set(['merge']);

interface Computed {
  setId: Buffer;
  devices: Map<string, RosterDevice>;
  removed: Set<string>;
  confirmed: Set<string>;
  voided: Set<string>;
  facts: Map<string, EntryFacts>;
  pos: Map<string, number>;
  rows: Uint32Array[];
  admitted: Map<string, number>;
  /** removal entry ids (hex) that are effective, by target */
  removalsOf: Map<string, string[]>;
  /** The newest effective `super-host` statement: who holds the role (hex device id) or null for "none". `undefined` = nobody ever wrote one. */
  superHost: { to: string | null } | undefined;
}

/**
 * Roster state: a pure function of the SET of signed entries held (order of arrival, duplicates and timing play no part).
 * `prepare(entry)` checks what can be checked for ONE entry on arrival and returns a `commit()` that adds it to the set; the state is then
 * recomputed from the whole set (cached signature checks; near-linear), so there is no order in which two devices holding the same set
 * can disagree. See the header "CONVERGENCE BY CONSTRUCTION".
 */
export class RosterVerifier implements VerifiedRoster {
  readonly #raw = new Map<string, SignedEntry>();
  readonly #order: SignedEntry[] = [];
  readonly #depth = new Map<string, number>();
  readonly #keyOf = new Map<string, Buffer>();
  readonly #perDevice = new Map<string, number>();
  /** device (hex) -> ids (hex) of every held `add` that names its key: the entry that introduces a signer must be among its own ancestors. */
  readonly #introAdds = new Map<string, Set<string>>();
  #calc: Computed | null = null;
  #setId: Buffer | undefined;
  get size(): number {
    return this.#order.length;
  }
  get headroom(): number {
    return MAX_ROSTER_ENTRIES - this.#order.length;
  }
  countOf(deviceHex: string): number {
    return this.#perDevice.get(deviceHex) ?? 0;
  }
  get setId(): Buffer {
    return this.#setId as Buffer;
  }
  private get c(): Computed {
    if (!this.#calc) this.#calc = this.compute();
    return this.#calc;
  }
  get devices(): Map<string, RosterDevice> {
    return this.c.devices;
  }
  get facts(): Map<string, EntryFacts> {
    return this.c.facts;
  }
  /** The newest effective `super-host` statement (see `makeSuperHostEntry`): `{ to }` with the holder's hex id or null for "none"; `undefined` when no such statement exists. */
  superHostEntry(): { to: string | null } | undefined {
    return this.c.superHost;
  }
  /** The largest signed time among held `super-host` statements that look real (not more than a day past `nowMs`): a device writing its own next one goes above it. */
  latestRoleAt(nowMs: number): number {
    let m = 0;
    for (const e of this.#order) if (e.kind === 'super-host' && plausibleAt(e.at, nowMs)) m = Math.max(m, e.at);
    return m;
  }
  /** Members this build cannot use (their `add` lists a `must` it does not understand). They stay members: keys, signatures and removals work; nothing is started on or handed to them. */
  unusable(): Set<string> {
    const out = new Set<string>();
    for (const e of this.#order) {
      if (e.kind !== 'add' || understood(e) || this.c.facts.get(toHex(e.id))?.void !== false) continue;
      out.add(toHex(deviceIdFor(readAdd(e.body).signKey)));
    }
    return out;
  }
  /** The newest message version each device has stated in a signed entry of its own (only entries that count). */
  statedFrames(): Map<string, number> {
    const out = new Map<string, number>();
    for (const e of this.#order) {
      if (e.kind !== 'hello' || this.c.facts.get(toHex(e.id))?.void !== false) continue;
      const v = (e.body as { frames?: unknown } | null)?.frames;
      if (typeof v === 'number') out.set(toHex(e.device), Math.max(v, out.get(toHex(e.device)) ?? 0));
    }
    return out;
  }
  /** Devices whose own signed entries show a newer YouCoded than this one: a newer message version, or a `super-host` statement this build cannot read (and none it can read since).
   *  WHY signed only: a message that cannot be read cannot be verified either, so it never says anything about anyone. */
  newer(): Set<string> {
    const out = new Set([...this.statedFrames()].filter(([, v]) => v > FRAME_VERSION).map(([d]) => d));
    for (const e of this.#order) {
      if (e.kind !== 'super-host') continue;
      const f = this.c.facts.get(toHex(e.id)); const d = toHex(e.device);
      if (f?.why === 'not-understood') out.add(d); else if (f?.void === false && !(this.statedFrames().get(d)! > FRAME_VERSION)) out.delete(d);
    }
    return out;
  }
  /** Devices removed by an effective removal. */
  get removed(): Set<string> {
    return this.c.removed;
  }
  /** Devices that have signed an effective entry of their own (or created the set): pairing completed. Others are "pending". */
  get confirmed(): Set<string> {
    return this.c.confirmed;
  }
  /** Ids (hex) of entries with no effect. */
  get voided(): Set<string> {
    return this.c.voided;
  }
  /** The signing key an `add` we hold gives this device id (member or not), or undefined. */
  keyFor(deviceHex: string): Buffer | undefined {
    return this.#keyOf.get(deviceHex);
  }
  /** Every device that any held `add` names, member or not (hex ids). */
  knownDeviceIds(): string[] {
    return [...this.#keyOf.keys()];
  }
  /** Introduced, not removed. */
  active(): RosterDevice[] {
    const c = this.c;
    return [...c.devices.entries()].filter(([id]) => !c.removed.has(id)).map(([, d]) => d);
  }
  /** Effective removal entries (hex ids) of a device. */
  removalsOf(deviceHex: string): string[] {
    return this.c.removalsOf.get(deviceHex) ?? [];
  }
  happenedBefore(a: Bytes, b: Bytes): boolean {
    const c = this.c;
    const ia = c.pos.get(toHex(a));
    const ib = c.pos.get(toHex(b));
    if (ia === undefined || ib === undefined || ia === ib) return false;
    const row = c.rows[ib];
    const w = ia >>> 5;
    return w < row.length && (row[w] & (1 << (ia & 31))) !== 0;
  }

  prepare(e: SignedEntry): () => void {
    const i = this.#order.length;
    if (i >= MAX_ROSTER_ENTRIES) throw new MeshCryptoError('bad-roster', 'size');
    if (i >= MAX_ROSTER_ENTRIES - ROSTER_REMOVE_RESERVE && e.kind !== 'remove') throw new MeshCryptoError('bad-roster', 'log nearly full: only removals');
    const idHex = toHex(e.id);
    if (this.#raw.has(idHex)) throw new MeshCryptoError('bad-roster', 'duplicate entry');
    let signKey: Buffer | undefined;
    let genesisSetId: Buffer | undefined;
    if (i === 0) {
      if (e.kind !== 'add') throw new MeshCryptoError('bad-roster', 'genesis must be an add');
      const self = readAdd(e.body);
      signKey = self.signKey;
      if (!ctEqual(deviceIdFor(self.signKey), e.device)) throw new MeshCryptoError('bad-roster', 'genesis must be self-signed');
      genesisSetId = setIdFor(self.signKey);
      if (e.seen.length !== 0) throw new MeshCryptoError('bad-roster', 'genesis cannot cite earlier entries');
    } else {
      signKey = this.#keyOf.get(toHex(e.device));
      // WHY: the signer's key comes from an `add` we hold; without one the entry cannot be judged yet (the caller parks it, bounded).
      if (!signKey) throw new MeshCryptoError('bad-roster', 'signer not yet in roster');
      if (e.seen.length === 0) throw new MeshCryptoError('bad-roster', 'entry names no earlier state');
    }
    if (!verifyEntry(e, signKey)) throw new MeshCryptoError('bad-entry', e.kind);
    const signerHex = toHex(e.device);
    if ((this.#perDevice.get(signerHex) ?? 0) >= MAX_ENTRIES_PER_DEVICE) throw new MeshCryptoError('bad-roster', 'device quota');
    let depth = 1;
    const cited = new Set<string>();
    for (const s of e.seen) {
      const k = toHex(s);
      const d = this.#depth.get(k);
      if (d === undefined) throw new MeshCryptoError('bad-roster', 'seen names an unknown or later entry');
      if (cited.has(k)) throw new MeshCryptoError('bad-roster', 'seen repeats an entry');
      cited.add(k);
      if (d + 1 > depth) depth = d + 1;
    }
    // WHY (third review, volume): an entry whose signer was not introduced by an add among ITS OWN ancestors can never have an effect (compute()
    // voids it as 'no-intro'), so it is not held. This is decided from the entry and what it cites alone (every cited entry is held by now), never
    // from arrival order, and it stops a ghost tree (ghosts of ghosts nobody admitted) from ever taking space in the log.
    if (i > 0 && !this.introducedAmong(signerHex, e.seen)) throw new MeshCryptoError('bad-roster', 'signer not introduced among its ancestors');
    // Shapes only (the rules that need the whole set run in compute()).
    let newKey: Buffer | undefined;
    if (!unknownFits(e, ROSTER_BODY[e.kind])) throw new MeshCryptoError('bad-roster', 'entry too large');
    if (e.kind === 'add') {
      const info = readAdd(e.body);
      newKey = info.signKey;
      // WHY here: refused on arrival, from this entry and what is held, so the log never grows past the lifetime key limit.
      if (i > 0 && !ctEqual(deviceIdFor(newKey), e.device)) {
        if (!this.#keyOf.has(toHex(deviceIdFor(newKey))) && this.#keyOf.size >= MAX_KNOWN_KEYS) throw new MeshCryptoError('bad-roster', 'too many device keys');
      }
    } else if (e.kind === 'rename') {
      sanitizeDeviceName(asText(asMap(e.body, 'rename body').name, 'name', 200));
    } else if (e.kind === 'super-host') {
      readSuperHost(e.body); // shape only here (a refused shape is never held); who wins is decided in compute()
    } else if (e.kind === 'remove') {
      asBytes(asMap(e.body, 'remove body').target, 'target', 16);
    }
    return () => {
      if (i === 0) this.#setId = genesisSetId;
      this.#raw.set(idHex, e);
      this.#order.push(e);
      this.#depth.set(idHex, depth);
      this.#perDevice.set(signerHex, (this.#perDevice.get(signerHex) ?? 0) + 1);
      if (newKey) {
        const id = toHex(deviceIdFor(newKey));
        if (!this.#keyOf.has(id)) this.#keyOf.set(id, newKey);
        const set = this.#introAdds.get(id) ?? new Set<string>();
        set.add(idHex);
        this.#introAdds.set(id, set);
      }
      this.#calc = null;
    };
  }
  /** True when some held `add` that names `deviceHex`'s key is among the ancestors of an entry citing `seen` (or is one of them). */
  private introducedAmong(deviceHex: string, seen: readonly Bytes[]): boolean {
    const intros = this.#introAdds.get(deviceHex);
    if (!intros) return false;
    const visited = new Set<string>();
    const stack = seen.map((x) => toHex(x));
    while (stack.length) {
      const k = stack.pop() as string;
      if (visited.has(k)) continue;
      if (intros.has(k)) return true;
      visited.add(k);
      const ent = this.#raw.get(k);
      if (ent) for (const q of ent.seen) stack.push(toHex(q));
    }
    return false;
  }
  /** prepare + commit in one step (no disk in between). */
  add(e: SignedEntry): void {
    this.prepare(e)();
  }

  private compute(): Computed {
    const order = [...this.#order].sort((x, y) => (this.#depth.get(toHex(x.id)) as number) - (this.#depth.get(toHex(y.id)) as number) || Buffer.compare(x.id, y.id));
    const n = order.length;
    const pos = new Map<string, number>();
    order.forEach((e, p) => pos.set(toHex(e.id), p));
    const rows: Uint32Array[] = [];
    for (let p = 0; p < n; p++) {
      const row = new Uint32Array((p + 32) >>> 5);
      for (const s of order[p].seen) {
        const j = pos.get(toHex(s)) as number;
        row[j >>> 5] |= 1 << (j & 31);
        const pr = rows[j];
        for (let w = 0; w < pr.length; w++) row[w] |= pr[w];
      }
      rows.push(row);
    }
    const inClosure = (of: number, x: number): boolean => (rows[of][x >>> 5] & (1 << (x & 31))) !== 0;
    return { ...this.fold(order, rows, pos, inClosure, this.removalsThatCount(order, inClosure)), pos, rows };
  }

  /** The removals that count (canonical positions). WHY one pass over each entry's OWN ancestors: whether an entry counts here can never be changed
   *  by one that arrives later, so a removal once seen is never undone and every device holding the same entries agrees. */
  private removalsThatCount(order: SignedEntry[], inClosure: (of: number, x: number) => boolean): Set<number> {
    const counted = new Set<number>();
    const admits = new Map<string, number[]>(); // device -> positions of the adds that really admitted it
    const removals = new Map<string, number[]>(); // device -> positions of the counted removals of it
    order.forEach((e, p) => {
      const signer = toHex(e.device);
      if (p > 0 && !(admits.get(signer) ?? []).some((a) => inClosure(p, a))) return;
      if ((removals.get(signer) ?? []).some((q) => inClosure(p, q))) return; // written knowing it was removed
      if (e.kind === 'add') {
        const id = toHex(deviceIdFor(readAdd(e.body).signKey));
        admits.set(id, [...(admits.get(id) ?? []), p]);
      } else if (e.kind === 'remove') {
        const target = removeTarget(e);
        if (!this.#keyOf.has(target)) return; // names a device nobody introduced
        counted.add(p);
        removals.set(target, [...(removals.get(target) ?? []), p]);
      }
    });
    return counted;
  }

  private fold(order: SignedEntry[], rows: Uint32Array[], pos: Map<string, number>, inClosure: (of: number, x: number) => boolean, counted: Set<number>): Omit<Computed, 'pos' | 'rows'> {
    const n = order.length;
    const devices = new Map<string, RosterDevice>();
    const admitted = new Map<string, number>(); // device -> canonical position of its effective introducing add
    const removed = new Set<string>();
    const confirmed = new Set<string>();
    const voided = new Set<string>();
    const facts = new Map<string, EntryFacts>();
    const removalsOf = new Map<string, number[]>();
    const roleVotes: Array<{ at: number; signer: string; id: string; to: string | null; pos: number }> = []; // every effective `super-host` statement; the winner is picked after the loop
    const killers = new Map<string, number[]>(); // target -> positions of the counted removals of it
    for (const q of counted) {
      const t = removeTarget(order[q]);
      killers.set(t, [...(killers.get(t) ?? []), q]);
    }
    let setId: Buffer = this.#setId as Buffer;
    for (let p = 0; p < n; p++) {
      const e = order[p];
      const idHex = toHex(e.id);
      const signer = toHex(e.device);
      let isVoid = false;
      let why = '';
      let knew = false;
      // WHY a counted removal is not judged again here: it stands even when its signer is being removed, or was admitted by an entry that
      // turned out void, at the same moment (removals only add up).
      if (p > 0 && !counted.has(p)) {
        const ip = admitted.get(signer);
        if (ip === undefined || !inClosure(p, ip)) { isVoid = true; why = 'no-intro'; } // no effective introduction among its ancestors
        for (const q of killers.get(signer) ?? []) {
          if (inClosure(q, p)) continue; // made before the removal and seen by it: it stands
          if (inClosure(p, q)) { knew = true; isVoid = true; why = 'knew-removal'; break; } // it knew it was removed
          if (!isVoid && !COUNTS_BESIDE_REMOVAL.has(e.kind)) { isVoid = true; why = 'concurrent-with-own-removal'; }
        }
        if (!isVoid && e.kind === 'remove') { isVoid = true; why = 'unknown-target'; }
      }
      // WHY `add` and `remove` still count: a device a member admitted must stay known and a removal must always be obeyed, or a lost phone keeps receiving chats. Any other statement this build does not understand has no effect.
      if (!isVoid && p > 0 && !understood(e) && e.kind !== 'add' && e.kind !== 'remove' && e.kind !== 'hello') { isVoid = true; why = 'not-understood'; }
      if (!isVoid) {
        if (e.kind === 'add') {
          const info = readAdd(e.body);
          const id = toHex(deviceIdFor(info.signKey));
          if (p > 0 && admitted.has(id)) { isVoid = true; why = 'duplicate-add'; } // a key can never be overwritten
          // WHY (third review, serious 2): at most MAX_SET_DEVICES active devices (one constant, app and relay), decided in canonical order so every
          // device agrees. A hostile member can therefore never make the set too big for a new secret to be sealed and read.
          else if (p > 0 && [...devices.keys()].filter((d) => !removed.has(d)).length >= MAX_SET_DEVICES) { isVoid = true; why = 'set-full'; }
          else {
            admitted.set(id, p);
            devices.set(id, { ...info, deviceId: deviceIdFor(info.signKey) });
            if (p === 0) { setId = setIdFor(info.signKey); confirmed.add(id); }
          }
        } else if (e.kind === 'rename') {
          const cur = devices.get(signer);
          if (cur) devices.set(signer, { ...cur, name: sanitizeDeviceName(asText(asMap(e.body, 'rename body').name, 'name', 200)) });
        } else if (e.kind === 'super-host') {
          const to = readSuperHost(e.body);
          // WHY ignored, not counted as "none": a statement naming someone else must not move the role OR take it away from its holder
          const named = to === null ? null : toHex(to);
          if (named === null || named === signer) roleVotes.push({ at: roleAt(e.at), signer, id: idHex, to: named, pos: p });
        } else if (e.kind === 'remove') {
          const target = removeTarget(e);
          removed.add(target);
          removalsOf.set(target, [...(removalsOf.get(target) ?? []), p]);
        }
      }
      if (isVoid) voided.add(idHex); else if (p > 0 || e.kind === 'add') confirmed.add(signer);
      facts.set(idHex, { index: p, signer, kind: e.kind, signerKnewOwnRemoval: knew, void: isVoid, why });
    }
    // only devices the list actually holds count as removed (a removal can name one whose admission is void)
    for (const t of removed) if (!devices.has(t)) removed.delete(t);
    const removalsHex = new Map<string, string[]>();
    for (const [t, ps] of removalsOf) removalsHex.set(t, ps.map((q) => toHex(order[q].id)));
    // WHY decided here, after every removal is known: a statement signed by a device that is removed (and gated void) never gets here, and a statement NAMING a removed or unknown device counts as "none".
    // "Newest" is what was written knowing the others: a statement another one had seen (it is among its ancestors) is out, whatever its clock said, so a device whose date is far ahead
    // cannot hold the role for good. Only statements that did not see each other are ordered by the clamped signed time, then signer id, then entry id: a pure function of the held set.
    let superHost: Computed['superHost'];
    if (roleVotes.length) {
      const latest = roleVotes.filter((v) => !roleVotes.some((o) => o !== v && inClosure(o.pos, v.pos)));
      latest.sort((a, b) => b.at - a.at || (a.signer < b.signer ? -1 : a.signer > b.signer ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const w = latest[0];
      superHost = { to: w.to !== null && devices.has(w.to) && !removed.has(w.to) ? w.to : null };
    }
    return { setId, devices, removed, confirmed, voided, facts, admitted, removalsOf: removalsHex, superHost };
  }
}

const removeTarget = (e: SignedEntry): string => toHex(asBytes(asMap(e.body, 'remove body').target, 'target', 16));

/**
 * Verify a roster log given in any causal order (each entry after the entries it cites). Throws MeshCryptoError('bad-roster'|'bad-entry'|
 * 'malformed'|'low-order-point').
 */
export function verifyRosterLog(entries: readonly SignedEntry[]): RosterVerifier {
  if (entries.length === 0 || entries.length > MAX_ROSTER_ENTRIES) throw new MeshCryptoError('bad-roster', 'size');
  const v = new RosterVerifier();
  for (const e of entries) v.add(e);
  return v;
}

/** Entries no other entry cites yet (the current heads), newest first. Does not verify anything. */
export function rosterHeads(entries: readonly SignedEntry[]): Buffer[] {
  const cited = new Set<string>();
  for (const e of entries) for (const s of e.seen) cited.add(toHex(s));
  const heads: Buffer[] = [];
  for (let i = entries.length - 1; i >= 0; i--) if (!cited.has(toHex(entries[i].id))) heads.push(entries[i].id);
  return heads;
}

/**
 * What `seen` a device should put on its NEXT entry: its own latest entry (the verifier requires it)
 * plus the current heads, capped at MAX_SEEN. Always small, however long the log is.
 */
export function seenForNextEntry(entries: readonly SignedEntry[], signer: Bytes): Buffer[] {
  const out: Buffer[] = [];
  const have = new Set<string>();
  const add = (id: Buffer): void => {
    const k = toHex(id);
    if (out.length < MAX_SEEN && !have.has(k)) {
      have.add(k);
      out.push(id);
    }
  };
  for (let i = entries.length - 1; i >= 0; i--) if (ctEqual(entries[i].device, signer)) {
    add(entries[i].id);
    break;
  }
  for (const h of rosterHeads(entries)) add(h);
  return out;
}
