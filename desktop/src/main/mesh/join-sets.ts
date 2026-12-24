// JOINING TWO DEVICE SETS (design: every device of both sets ends up in one; owner's decisions 2026-12-22: nothing is asked on the other devices, and removed stays removed).
//
// THE RULE FOR WHICH SET SURVIVES: the set of the device that SHOWED the code (the host, X). The device that typed it (J, set Y) moves into X, and Y's other devices follow by themselves.
//  1. Pairing (crypto/pairing.ts): both people compare the number and say yes, then H admits J.
//  2. J writes into X, on its copy of X's list (`carryOver`): every device of Y that X does not list, every removal Y knows of, and a `merge` entry naming Y. It builds ONE durable "switch" (SetSwitch).
//  3. While still in Y, J posts in Y one `moved` note: X's list and, sealed to each of Y's devices' own keys, X's secrets. Then J commits and restarts in X.
//  4. A device of Y that reads the note (`readNote`) makes the same switch. If it knows a device of Y the note missed, it first adds it to X and posts its own note (the same code as steps 2 and 3).
//
// IDENTIFIERS THAT CHANGE at a move: the set id, therefore the relay room, the roster log, the set secrets, the group names and the link's read positions.
// IDENTIFIERS THAT DO NOT CHANGE: every chat version id (see feedBase()), every line, hash, control entry and project registration; the store and the replicator's folder are untouched.
// The version-id binding rule (replicator/directory.ts) accepts a root id derived from ANY set id the roster records as merged (`legacySetIds`).
import path from 'path';
import fs from 'fs';
import { toHex, ctEqual } from './crypto/bytes';
import { asArray, asBytes, asMap, asUint, encode, type CborValue } from './crypto/cbor';
import { MeshCryptoError } from './crypto/errors';
import { deviceIdFor, setIdFor, type DeviceIdentity } from './crypto/identity';
import { openSecret, sealSecretTo } from './crypto/keygen';
import { parseStatement, secretMatches, verifyStatement } from './crypto/generation';
import { encodeEntry, entryToValue, freeDeviceName, makeAddEntry, makeRemoveEntry, parseEntryValue, seenForNextEntry, signEntry, verifyRosterLog, MAX_ROSTER_ENTRIES, type RosterDevice, type RosterVerifier, type SignedEntry } from './crypto/roster';
import { ensureDir, readFileIfExists, syncDir, writeFileDurable } from './fs-durable';
import { MeshKeyStore, type MeshKeys, type SecretSealer } from './keystore';
import { RelaySyncState } from './relay-sync';
import { RosterStore } from './roster-store';
import { reportFailure } from '../report-failure';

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
 * null (never throws for a bad note). It counts only when: it is signed by a member of THIS device's set that is not removed, this device is one too, the list it carries verifies, is not this
 * set, holds the signer with the same key, holds a `merge` naming this set, and holds this device with its own keys.
 */
export function readNote(o: { entry: SignedEntry; me: DeviceIdentity; v: RosterVerifier }): MoveNote | 'missed' | null {
  const { entry, me, v } = o;
  try {
    if (entry.kind !== 'moved' || v.facts.get(toHex(entry.id))?.void !== false) return null;
    const signer = toHex(entry.device); const mine = toHex(me.deviceId);
    if (signer === mine || v.removed.has(signer) || !v.devices.has(signer) || v.removed.has(mine) || !v.devices.has(mine)) return null;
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

// ---------------------------------------------------------------- the durable switch
/** The steps of a switch in order, named so a test can stop the process between any two of them. */
export const SWITCH_STEPS = ['feed-base', 'next-roster-written', 'plan-written', 'next-keys-written', 'keys-committed', 'link-state-removed', 'relay-queue-written', 'roster-archived', 'roster-in-place'] as const;
export type SwitchStep = (typeof SWITCH_STEPS)[number];

export interface SwitchMaterial {
  setId: Buffer;
  secrets: Map<number, Buffer>;
  stmts: Map<number, Buffer>;
  roster: SignedEntry[];
  /** Ids (hex) of entries this device signed that the surviving set's relay has to be told about. */
  tellRelay: string[];
}

/**
 * ONE switch from one set to another, crash-safe. The state on disk tells where a kill left it:
 *   <mesh>/next/roster.log + <mesh>/next/keys.bin       PREPARED: the merge is decided, this device is still a member of its old set and finishes by delivering
 *                                                        the news to its companions and then committing (resume()).
 *   <mesh>/next/roster.log alone, live keys = old set   an unfinished preparation: removed (NOT merged).
 *   <mesh>/next/roster.log alone, live keys = new set   COMMITTED but the files not yet moved into place: finished (MERGED).
 * THE COMMIT POINT is one atomic rename of next/keys.bin over keys.bin. Before it the device is, on every restart, exactly what it was; after it the device
 * is a member of the new set and the rest is finished on every restart until done. The old set's roster log is kept under sets/<old id>/ (public data only).
 * WHY keys.bin carries the commit: it holds the set id and the secrets, so a device can never read one set's roster with the other set's secrets.
 */
export class SetSwitch {
  constructor(private readonly o: { dir: string; sealer: SecretSealer; keys: MeshKeyStore; now: () => number; crash?: (step: SwitchStep) => void }) {}
  private get next(): string { return path.join(this.o.dir, 'next'); }
  private step(s: SwitchStep): void { this.o.crash?.(s); }

  /** State of the folder: 'none' | 'prepared' | 'partial' (unfinished preparation) | 'committed' (finish moving files). */
  /** `liveSetId` defaults to the set id of the key file as it is now (a folder whose roster belongs to THAT set is a committed switch, never to be thrown away). */
  async state(liveSetIdArg?: Buffer | null): Promise<'none' | 'prepared' | 'partial' | 'committed'> {
    const liveSetId = liveSetIdArg !== undefined ? liveSetIdArg : ((await this.o.keys.load())?.setId ?? null);
    const hasKeys = !!(await readFileIfExists(path.join(this.next, 'keys.bin')));
    const hasRoster = !!(await readFileIfExists(path.join(this.next, 'roster.log')));
    if (hasKeys) return 'prepared';
    // a folder with nothing usable in it is what a kill during its first step leaves
    // WHY async stat: a synchronous existence check would block the main thread (tests/main-blocking-calls.test.ts)
    if (!hasRoster) return (await pathExists(this.next)) ? 'partial' : 'none';
    const r = new RosterStore(this.next, this.o.now);
    await r.load();
    if (r.size === 0) return 'partial';
    const nextSet = setIdFor(asMap(r.entries[0].body, 'add').signKey as Buffer);
    return liveSetId && nextSet.equals(liveSetId) ? 'committed' : 'partial';
  }
  /** Step 1: write everything for the new set beside the live files. The device is unchanged until commit(). */
  async prepare(cur: MeshKeys, m: SwitchMaterial, feedSetId: Buffer | null, moved: SignedEntry | null): Promise<void> {
    await ensureDir(this.next);
    await fs.promises.rm(path.join(this.next, 'building'), { recursive: true, force: true });
    if (feedSetId) { await writeFeedBase(this.o.dir, feedSetId); }
    this.step('feed-base');
    const r = new RosterStore(this.next, this.o.now);
    await r.load();
    for (const e of m.roster) await r.append(e); // each entry verified and fsynced
    this.step('next-roster-written');
    // WHY the plan is written BEFORE the keys move into place (security review finding 6): moving the keys is what makes the folder "prepared", and a kill between the two used to leave a prepared
    // folder with no plan (nobody would then tell the relay about the admitted devices). Now "prepared" always has its plan.
    await writeFileDurable(path.join(this.next, 'plan.json'), Buffer.from(JSON.stringify({ tellRelay: m.tellRelay })), 0o600);
    // the `moved` note, signed now and kept: a restart after a kill delivers exactly this one
    if (moved) await writeFileDurable(path.join(this.next, 'moved.bin'), encodeEntry(moved), 0o600);
    this.step('plan-written');
    // WHY built in a side folder and moved in whole: a keys file with a generated identity and no secrets must never exist under the name that means "prepared"
    const side = path.join(this.next, 'building');
    const ks = new MeshKeyStore(side, this.o.sealer);
    await ks.update((k) => { k.identity = cur.identity; k.setId = m.setId; k.secrets = new Map(m.secrets); k.stmts = new Map(m.stmts); k.receiverSaves = cur.receiverSaves; });
    await fs.promises.rename(path.join(side, 'keys.bin'), path.join(this.next, 'keys.bin'));
    await syncDir(this.next);
    await fs.promises.rm(side, { recursive: true, force: true });
    this.step('next-keys-written');
  }
  /** Step 2: the commit, then finish moving files (also what a restart runs for a 'committed' folder). */
  async commit(): Promise<void> {
    await this.o.keys.adoptFile(path.join(this.next, 'keys.bin'));
    this.step('keys-committed');
    await this.finish();
  }
  /** Idempotent: every step can run again after a kill. */
  async finish(): Promise<void> {
    const dir = this.o.dir;
    const plan = await this.loadPlan();
    // the old set's read positions mean nothing in the new room
    await fs.promises.rm(path.join(dir, 'link-state.bin'), { force: true });
    this.step('link-state-removed');
    // the relay queue of the new set: the adds this device signed for its companions (the old queue belonged to the old room)
    await fs.promises.rm(path.join(dir, 'relay-sync.json'), { force: true });
    if (plan.tellRelay.length > 0) { const rs = new RelaySyncState(dir); for (const id of plan.tellRelay) await rs.enqueue(id); await rs.idle(); }
    this.step('relay-queue-written');
    const live = path.join(dir, 'roster.log');
    const nextRoster = path.join(this.next, 'roster.log');
    if (await readFileIfExists(nextRoster)) {
      // the old log goes to sets/<id>/ (only when it IS the old one: after the first rename a rerun finds none). That folder is also how a device knows a set it has been in: no note sends it back.
      const old = await readFileIfExists(live);
      if (old) {
        const oldSet = (await this.oldSetHex(live)) ?? 'unknown';
        const arch = path.join(dir, 'sets', oldSet);
        await ensureDir(arch);
        await fs.promises.rename(live, path.join(arch, 'roster.log'));
        await syncDir(dir);
      }
      this.step('roster-archived');
      await fs.promises.rename(nextRoster, live);
      await syncDir(dir);
      this.step('roster-in-place');
    }
    await fs.promises.rm(this.next, { recursive: true, force: true });
  }
  /** The set id (hex) of the roster log in `file`, or null when there is none. */
  private async oldSetHex(file: string): Promise<string | null> {
    if (!(await readFileIfExists(file))) return null;
    const r = new RosterStore(path.dirname(file), this.o.now);
    await r.load();
    return r.size > 0 ? toHex(setIdFor(asMap(r.entries[0].body, 'add').signKey as Buffer)) : null;
  }
  /** Remove an unfinished preparation (the merge did not happen). */
  async discard(): Promise<void> { await fs.promises.rm(this.next, { recursive: true, force: true }); }
  private async loadPlan(): Promise<{ tellRelay: string[] }> {
    const raw = await readFileIfExists(path.join(this.next, 'plan.json'));
    if (raw) {
      try { return { tellRelay: (JSON.parse(raw.toString('utf8')) as { tellRelay?: string[] }).tellRelay ?? [] }; }
      catch (cause) { reportFailure({ what: 'read the plan of a device-set switch (the relay hears of the new devices from the other members instead)', cause, where: 'mesh.join' }); }
    }
    return { tellRelay: [] };
  }
  /** The prepared keys' set id (what the device will be a member of once it commits), or null. */
  async preparedKeys(): Promise<MeshKeys | null> { return new MeshKeyStore(this.next, this.o.sealer).load(); }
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
