// JOINING TWO DEVICE SETS (design: every device of both sets ends up in one; owner's decisions 2026-12-22: nothing is asked on the other devices, and removed stays removed).
//
// THE RULE FOR WHICH SET SURVIVES: the set of the device that SHOWED the code (the host, X). The device that typed it (J, set Y) moves into X, and Y's other devices follow by themselves.
//  1. Pairing (crypto/pairing.ts): both people compare the number and say yes, then H admits J.
//  2. J writes into X, on its copy of X's list (`carryOver`): every device of Y that X does not list, every removal Y knows of, and a `merge` entry naming Y.
//  3. J writes into Y's list one `moved` note: X's list and, sealed to each of Y's devices' own keys (J's own included), X's secrets. The saved note IS the decision.
//  4. Every device of Y, J included, follows the note the same way (join-flow.ts). One that knows a device of Y the note missed adds it to X and writes its own note first.
//
// IDENTIFIERS THAT CHANGE at a move: the set id, therefore the relay room, the roster log, the set secrets, the group names and the link's read positions.
// IDENTIFIERS THAT DO NOT CHANGE: every chat version id (see feedBase()), every line, hash, control entry and project registration; the store and the replicator's folder are untouched.
// The version-id binding rule (replicator/directory.ts) accepts a root id derived from ANY set id the roster records as merged (`legacySetIds`).
import path from 'path';
import fs from 'fs';
import { toHex, ctEqual } from './crypto/bytes';
import { asArray, asBytes, asMap, asUint, encode, type CborValue } from './crypto/cbor';
import { MeshCryptoError } from './crypto/errors';
import { deviceIdFor, type DeviceIdentity } from './crypto/identity';
import { openSecret, sealSecretTo } from './crypto/keygen';
import { parseStatement, secretMatches, verifyStatement } from './crypto/generation';
import { entryToValue, freeDeviceName, makeAddEntry, makeRemoveEntry, parseEntryValue, seenForNextEntry, signEntry, verifyRosterLog, MAX_ROSTER_ENTRIES, type RosterDevice, type RosterVerifier, type SignedEntry } from './crypto/roster';
import { readFileIfExists, writeFileDurable } from './fs-durable';

/** A join refused BEFORE anything changed: a named reason, never silence. */
export class JoinRefused extends Error {
  constructor(readonly why: 'too-many-devices' | 'same-set' | 'removed-device' | 'too-big' | 'offer-mismatch' | 'not-in-set' | 'bad-offer' | 'joining-another' | 'hosting-invite', readonly detail?: string) {
    super(`join refused: ${why}${detail ? ` (${detail})` : ''}`);
    this.name = 'JoinRefused';
  }
}

// ---------------------------------------------------------------- the two roster entry kinds
/** Most set ids one `merge` entry may list (a set that was itself built from many merges). */
const MAX_LEGACY = 16;
/** A `moved` note must fit one frame with room to spare. */
const MAX_MOVED_BYTES = 512 * 1024;

const memo = new WeakMap<readonly SignedEntry[], Buffer[]>();
/** Every set id this set has absorbed, from the `merge` entries that have an effect (signature checked by the roster, signer introduced, not voided). A pure function of the roster entries, so every device agrees. */
export function legacySetIds(entries: readonly SignedEntry[], v: RosterVerifier | null): Buffer[] {
  const hit = memo.get(entries);
  if (hit) return hit;
  const out: Buffer[] = [];
  // WHY devices still here are read first: there are only MAX_LEGACY places, and a removed device could otherwise fill them all with made-up ids
  const ranked = v ? [...entries.filter((e) => !v.removed.has(toHex(e.device))), ...entries.filter((e) => v.removed.has(toHex(e.device)))] : [];
  if (v) for (const e of ranked) {
    if (e.kind !== 'merge') continue;
    const f = v.facts.get(toHex(e.id));
    // WHY no check on the signer being a member NOW (security review finding 3): an effective `merge` stays effective when its signer is removed later. Whether it is effective at all is the roster's
    // own verdict (signed by a device introduced among its ancestors, not voided by a removal that preceded it). A member can sign a merge naming ANY set ids; that is harmless, because a chat
    // version id binds chat, writer and nonce and the writer signs every announcement, so naming a set id never lets anyone claim an id for someone else.
    if (!f || f.void) continue;
    try {
      const m = asMap(e.body, 'merge body');
      for (const s of asArray(m.from, 'from', MAX_LEGACY)) { const id = asBytes(s, 'set id', 32); if (out.length < MAX_LEGACY && !out.some((o) => o.equals(id))) out.push(id); }
    } catch { /* benign: a merge entry whose body does not read has no effect, like any entry of an unknown shape */ }
  }
  memo.set(entries, out);
  return out;
}

/** In the SURVIVING set: "devices of these earlier sets are now here". Its only job is to let every member accept chat versions whose ids were derived from those set ids. */
export const makeMergeEntry = (signer: DeviceIdentity, from: Buffer[], seen: Buffer[], at: number): SignedEntry =>
  signEntry(signer, { kind: 'merge', body: { from }, seen, at });

// ---------------------------------------------------------------- what one set writes into the other
export interface Carried {
  /** The surviving set's list with this device's new entries on the end. */
  roster: SignedEntry[];
  /** Ids (hex) of the new entries the surviving set's relay must be told about. */
  tellRelay: string[];
  /** Devices of the old set this device admitted. */
  added: RosterDevice[];
}
/**
 * Write what the old set knows into the surviving set's list, signed by this device: every device the old set lists that the surviving one does not, every removal the old set knows of, and
 * (once) a `merge` entry naming the old set. Used by the joining device and, for whatever its note missed, by every device that follows.
 * A device the old set REMOVED and the surviving set never heard of is added and removed at once. WHY: what it wrote (chat names, tags, lines) is in the history that moves over, and a device
 * that does not know its key refuses all of it and everything written after it (chats went blank). The relay is not told about such a device at all.
 */
export function carryOver(o: { me: DeviceIdentity; old: readonly SignedEntry[]; into: readonly SignedEntry[]; now: number }): Carried {
  const old = verifyRosterLog(o.old);
  const x = verifyRosterLog(o.into);
  if (ctEqual(old.setId, x.setId)) throw new JoinRefused('same-set');
  const roster = [...o.into];
  const tellRelay: string[] = []; const added: RosterDevice[] = []; const adds: string[] = [];
  const seen = (): Buffer[] => seenForNextEntry(roster, o.me.deviceId);
  const push = (e: SignedEntry): string => { roster.push(e); return toHex(e.id); };
  // WHY `must` is carried over: a device this build cannot use in the old set stays one in the surviving set
  const mustOf = new Map<string, string[]>();
  for (const e of o.old) if (e.kind === 'add' && e.must && !old.facts.get(toHex(e.id))?.void) mustOf.set(toHex(deviceIdFor(asBytes(asMap(e.body, 'add body').signKey, 'signKey', 32))), e.must);
  const add = (d: RosterDevice, name = d.name): string => { const id = push(makeAddEntry(o.me, { name, platform: d.platform, signKey: d.signKey, agreeKey: d.agreeKey }, seen(), o.now, mustOf.get(toHex(d.deviceId)))); adds.push(id); return id; };
  for (const id of [...old.removed].sort()) {
    const d = old.devices.get(id) as RosterDevice;
    if (!x.devices.has(id)) { add(d); push(makeRemoveEntry(o.me, d.deviceId, seen(), o.now)); }
    else if (!x.removed.has(id)) tellRelay.push(push(makeRemoveEntry(o.me, d.deviceId, seen(), o.now)));
  }
  for (const d of old.active().sort((a, b) => Buffer.compare(a.deviceId, b.deviceId))) {
    if (d.deviceId.equals(o.me.deviceId) || x.devices.has(toHex(d.deviceId))) continue;
    // WHY here too: two groups joining may each have a device of one name
    tellRelay.push(add(d, freeDeviceName(d.name, verifyRosterLog(roster).active().map((a) => a.name)))); added.push(d);
  }
  const have = legacySetIds(o.into, x);
  const names = [old.setId, ...legacySetIds(o.old, old).filter((s) => !s.equals(old.setId))].slice(0, MAX_LEGACY);
  if (!names.every((n) => have.some((h) => h.equals(n)))) push(makeMergeEntry(o.me, names, seen(), o.now));
  // an add the list voids (past MAX_SET_DEVICES or MAX_KNOWN_KEYS) must not pass as done
  let after: RosterVerifier;
  try { after = verifyRosterLog(roster); } catch (e) { if (e instanceof MeshCryptoError) throw new JoinRefused('too-many-devices'); throw e; }
  if (adds.some((id) => after.facts.get(id)?.void)) throw new JoinRefused('too-many-devices');
  return { roster, tellRelay, added };
}

/** The `moved` note, posted in the OLD set: the surviving set's list and, sealed to each listed device's own key, its secrets. */
export function movedBody(o: { me: DeviceIdentity; to: Buffer; roster: readonly SignedEntry[]; devices: readonly RosterDevice[]; secrets: Map<number, Buffer>; stmts: Map<number, Buffer> }): CborValue {
  const secrets: { [dev: string]: CborValue } = {};
  for (const d of o.devices) secrets[toHex(d.deviceId)] = Object.fromEntries([...o.secrets].map(([g, S]) => [String(g), sealSecretTo(d.agreeKey, o.to, g, S, o.me.deviceId, d.deviceId)]));
  const body: CborValue = { to: o.to, roster: o.roster.map(entryToValue), secrets, stmts: Object.fromEntries([...o.stmts].map(([g, m]) => [String(g), Buffer.from(m)])) };
  if (encode(body).length > MAX_MOVED_BYTES) throw new JoinRefused('too-big', 'the merged device list is too large to hand over');
  return body;
}
export const makeMovedEntry = (signer: DeviceIdentity, body: CborValue, seen: Buffer[], at: number): SignedEntry => signEntry(signer, { kind: 'moved', body, seen, at });

export interface MoveNote {
  toSetId: Buffer;
  roster: SignedEntry[];
  secrets: Map<number, Buffer>;
  stmts: Map<number, Buffer>;
}
/**
 * A device reads a `moved` note found in its own set's list. Returns what it needs to follow; `missed` for a genuine note that was not sealed to this device (another follower passes it on); or
 * null (never throws for a bad note). It counts only when: it is signed by this device itself, or by a member of THIS device's set that is not removed while this device is one too; and the list it carries verifies, is not this
 * set, holds the signer with the same key, holds a `merge` naming this set, and holds this device with its own keys.
 */
export function readNote(o: { entry: SignedEntry; me: DeviceIdentity; v: RosterVerifier }): MoveNote | 'missed' | null {
  const { entry, me, v } = o;
  try {
    if (entry.kind !== 'moved') return null;
    const signer = toHex(entry.device); const mine = toHex(me.deviceId);
    if (!v.devices.has(signer) || !v.devices.has(mine)) return null;
    // WHY only for another's note: this device's own note is a decision its person already made; a removal arriving now does not undo it
    if (signer !== mine && (v.facts.get(toHex(entry.id))?.void !== false || v.removed.has(signer) || v.removed.has(mine))) return null;
    const b = asMap(entry.body, 'moved body');
    const to = asBytes(b.to, 'to', 32);
    const entries = asArray(b.roster, 'roster', MAX_ROSTER_ENTRIES).map((e) => parseEntryValue(e));
    const x = verifyRosterLog(entries);
    const from = x.devices.get(signer);
    if (!ctEqual(x.setId, to) || ctEqual(to, v.setId) || !from || x.removed.has(signer) || !ctEqual(from.signKey, v.devices.get(signer)!.signKey) || !legacySetIds(entries, x).some((s) => s.equals(v.setId))) return null;
    const sealedMap = asMap(b.secrets, 'secrets')[mine];
    if (sealedMap === undefined) return x.devices.has(mine) && x.removed.has(mine) ? null : 'missed';
    const meX = x.devices.get(mine);
    if (!meX || x.removed.has(mine) || !ctEqual(meX.signKey, me.signKey) || !ctEqual(meX.agreeKey, me.agreeKey)) return null;
    const stmtMap = asMap(b.stmts, 'stmts');
    const secrets = new Map<number, Buffer>(); const stmts = new Map<number, Buffer>();
    const creator = asMap(entries[0].body, 'add').signKey as Buffer;
    for (const [g, sealed] of Object.entries(asMap(sealedMap, 'sealed secrets'))) {
      const gen = asUint(Number(g), 'gen', 0xffffffff);
      if (String(gen) !== g) return null;
      const S = openSecret(me.agreeSecret, asBytes(sealed, 'sealed'), to, gen, entry.device, me.deviceId);
      const rawStmt = stmtMap[g];
      if (rawStmt !== undefined) {
        // a statement that does not verify against its secret is dropped (the secret is kept for reading), exactly as a pairing welcome's are
        try {
          const st = parseStatement(asBytes(rawStmt, 'stmt'));
          const mk = x.devices.get(toHex(st.minter));
          if (mk && st.label === gen && verifyStatement(st, mk.signKey, to, creator) && secretMatches(st, S)) stmts.set(gen, asBytes(rawStmt, 'stmt'));
        } catch { /* benign: see above */ }
      }
      secrets.set(gen, S);
    }
    if (secrets.size === 0 || secrets.size > 256) return null;
    return { toSetId: to, roster: entries, secrets, stmts };
  } catch (e) {
    if (e instanceof MeshCryptoError) return null;
    throw e;
  }
}

// ---------------------------------------------------------------- the chat-version base
/** The set id chat version ids are derived from on this device (kept across a switch so no chat gets a second version). */
const feedBaseFile = (dir: string): string => path.join(dir, 'feed', 'base-set-id');
export async function readFeedBase(dir: string): Promise<Buffer | null> {
  const raw = await readFileIfExists(feedBaseFile(dir));
  const h = raw?.toString('utf8').trim();
  return h && /^[0-9a-f]{64}$/.test(h) ? Buffer.from(h, 'hex') : null;
}
/** Written ONCE (the first time chats are copied) and never changed. */
export async function writeFeedBase(dir: string, setId: Buffer): Promise<void> {
  if (await readFeedBase(dir)) return;
  await writeFileDurable(feedBaseFile(dir), Buffer.from(toHex(setId)), 0o600);
}
/** True when chats were ever copied on this device (so a base is needed). */
export async function chatsEverCopied(dir: string): Promise<boolean> {
  return pathExists(path.join(dir, 'store'));
}
/** Existence check that never blocks the main thread. Only "not there" counts as absent; any other failure is thrown, not hidden. */
async function pathExists(p: string): Promise<boolean> {
  try { await fs.promises.stat(p); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; }
}
