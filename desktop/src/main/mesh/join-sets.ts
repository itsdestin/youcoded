// JOINING TWO DEVICE SETS (design 2.4 "Pairing a device that already has its own chats/devices", 5.1 "Joining two sets", threat model P-7).
//
// THE RULE FOR WHICH SET SURVIVES (the only one, deterministic and simple): the set of the device that OPENED THE INVITE (the host, whose person
// approves "Add this device?") survives, unchanged: same set id, same relay room, same secrets, same roster log. The joining device's set is
// ABANDONED: every device that was in it moves into the surviving set. WHY this rule: the design says "the pairing device joins the other set in the
// ordinary way", and a surviving set needs no change at all on the host's side, so every other member of that set learns about the merge
// from nothing but ordinary roster entries signed by a device it already trusts.
//
// WHAT HAPPENS (J = the joining device, in set Y; H = the host, in set X; C = another device of Y, maybe asleep):
//  1. Pairing (crypto/pairing.ts) with BOTH people agreeing: J sends its own roster log in the sealed hello, H's person says yes, H sends an offer
//     (what X holds), J's person says yes, and only then does H admit J (relay told first, log written second: the ordinary add).
//  2. J, holding X's welcome, signs one `add` in X for each active companion C of Y plus one `merge` entry naming Y's set id (and every set id Y itself
//     had merged), and builds ONE durable "switch" (below). Nothing is half done at any crash point (see SetSwitch).
//  3. While still a member of Y, J signs a `moved` entry in Y's own roster. It carries X's roster and, sealed to each companion's own key, X's set
//     secrets. Y's members receive it through the ordinary roster exchange (the relay keeps it for the ones that are off) and verify it with the
//     keys they already trust: J signed it, J is a member of Y that was not removed. A companion that follows it makes the same kind of switch.
//  4. J commits (an atomic rename of its key file), then restarts as a member of X.
//
// IDENTIFIERS THAT CHANGE at a join, for every device that moves (J and each companion): the set id, therefore the relay room, the roster log, the
// set secrets (X's replace Y's), the name of every chat group and of the control group (they are derived from the set id), the link's read positions.
// IDENTIFIERS THAT DO NOT CHANGE: every chat version id (derived once from the set id the chat was first copied under and kept, see feedBase()),
// every line, hash, control entry and project registration; the store and the replicator's own folder are untouched.
// The version-id binding rule (replicator/directory.ts) accepts a root id derived from ANY set id the roster records as merged (`legacySetIds`).
// (Not minted: a NEW generation. A device added to X by a join gets every secret X holds, exactly as one added by a pairing does; Y's secrets are
// never given to any device of X and X's current secret was never held by a removed device of either set. See the report.)
import path from 'path';
import fs from 'fs';
import { toHex, ctEqual } from './crypto/bytes';
import { asArray, asBytes, asMap, asUint, encode, onlyKeys, type CborValue } from './crypto/cbor';
import { MeshCryptoError } from './crypto/errors';
import { deviceIdFor, setIdFor, type DeviceIdentity } from './crypto/identity';
import { openSecret, sealSecretTo } from './crypto/keygen';
import { parseStatement, secretMatches, verifyStatement } from './crypto/generation';
import { entryToValue, makeAddEntry, parseEntryValue, seenForNextEntry, signEntry, verifyRosterLog, MAX_ROSTER_ENTRIES, type RosterDevice, type RosterVerifier, type SignedEntry } from './crypto/roster';
import { MAX_ADMISSIONS_PER_SIGNER, MAX_SET_DEVICES } from './crypto/limits';
import { ensureDir, readFileIfExists, syncDir, writeFileDurable } from './fs-durable';
import { MeshKeyStore, type MeshKeys, type SecretSealer } from './keystore';
import { RelaySyncState } from './relay-sync';
import { RosterStore } from './roster-store';

/** A join refused BEFORE anything changed: a named reason, never silence. */
export class JoinRefused extends Error {
  constructor(readonly why: 'too-many-devices' | 'too-many-companions' | 'device-known' | 'same-set' | 'removed-device' | 'too-big' | 'offer-mismatch' | 'not-in-set' | 'bad-offer', readonly detail?: string) {
    super(`join refused: ${why}${detail ? ` (${detail})` : ''}`);
    this.name = 'JoinRefused';
  }
}

// ---------------------------------------------------------------- the two roster entry kinds
/** Most set ids one `merge` entry may list (a set that was itself built from many merges). */
const MAX_LEGACY = 16;
/** A `moved` entry must fit one frame with room to spare. */
const MAX_MOVED_BYTES = 512 * 1024;

/** In the SURVIVING set, signed by the joining device: "devices of these earlier sets are now here". Its only job is to let every member accept chat versions whose ids were derived from those set ids. */
export const makeMergeEntry = (signer: DeviceIdentity, from: Buffer[], seen: Buffer[], at: number): SignedEntry =>
  signEntry(signer, { kind: 'merge', body: { from }, seen, at });
/** In the ABANDONED set, signed by the joining device: "this set is moving to `to`; here is its roster and (sealed to you) its secrets". */
export const makeMovedEntry = (signer: DeviceIdentity, body: CborValue, seen: Buffer[], at: number): SignedEntry =>
  signEntry(signer, { kind: 'moved', body, seen, at });

const memo = new WeakMap<readonly SignedEntry[], Buffer[]>();
/** Every set id this set has absorbed, from the `merge` entries that have an effect (signature checked by the roster, signer introduced, not removed). A pure function of the roster entries, so every device agrees. */
export function legacySetIds(entries: readonly SignedEntry[], v: RosterVerifier | null): Buffer[] {
  const hit = memo.get(entries);
  if (hit) return hit;
  const out: Buffer[] = [];
  if (v) for (const e of entries) {
    if (e.kind !== 'merge') continue;
    const f = v.facts.get(toHex(e.id));
    if (!f || f.void || v.removed.has(toHex(e.device))) continue;
    try {
      const m = asMap(e.body, 'merge body');
      onlyKeys(m, ['from'], 'merge body');
      for (const s of asArray(m.from, 'from', MAX_LEGACY)) { const id = asBytes(s, 'set id', 32); if (out.length < MAX_LEGACY && !out.some((o) => o.equals(id))) out.push(id); }
    } catch { /* benign: a merge entry whose body does not read has no effect, like any entry of an unknown shape */ }
  }
  memo.set(entries, out);
  return out;
}

// ---------------------------------------------------------------- what a joiner builds from a welcome
export interface JoinPlan {
  /** The surviving set. */
  toSetId: Buffer;
  /** The surviving set's secrets and statements (the welcome's). */
  secrets: Map<number, Buffer>;
  stmts: Map<number, Buffer>;
  /** The merged roster: the welcome's entries, then this device's adds for its companions, then its `merge` entry. */
  roster: SignedEntry[];
  /** Devices that moved along (the old set's other members), in the order their adds were signed. */
  companions: RosterDevice[];
  /** The set ids recorded as merged. */
  legacy: Buffer[];
}

/**
 * Build the merged roster. `welcomeRoster` is the surviving set's log as the host sent it (it already contains this device's own add).
 * Refuses by name, before anything is written: a device the surviving set already knows (removed or not), too many companions for one signer,
 * a merged set over MAX_SET_DEVICES.
 */
export function planJoin(o: { me: DeviceIdentity; oldRoster: readonly SignedEntry[]; welcomeRoster: readonly SignedEntry[]; secrets: Map<number, Buffer>; stmts: Map<number, Buffer>; now: number }): JoinPlan {
  const old = verifyRosterLog(o.oldRoster);
  const x = verifyRosterLog(o.welcomeRoster);
  if (ctEqual(old.setId, x.setId)) throw new JoinRefused('same-set');
  const companions = old.active().filter((d) => !d.deviceId.equals(o.me.deviceId)).sort((a, b) => Buffer.compare(a.deviceId, b.deviceId));
  const known = new Set(x.knownDeviceIds());
  for (const c of companions) if (known.has(toHex(c.deviceId))) throw new JoinRefused('device-known', c.name);
  if (companions.length > MAX_ADMISSIONS_PER_SIGNER) throw new JoinRefused('too-many-companions', `${companions.length} other devices`);
  if (x.active().length + companions.length > MAX_SET_DEVICES) throw new JoinRefused('too-many-devices', `${x.active().length + companions.length} of ${MAX_SET_DEVICES}`);
  const roster = [...o.welcomeRoster];
  for (const c of companions) roster.push(makeAddEntry(o.me, { name: c.name, platform: c.platform, signKey: c.signKey, agreeKey: c.agreeKey }, seenForNextEntry(roster, o.me.deviceId), o.now));
  const legacy = [old.setId, ...legacySetIds(o.oldRoster, old).filter((s) => !s.equals(old.setId))].slice(0, MAX_LEGACY);
  roster.push(makeMergeEntry(o.me, legacy, seenForNextEntry(roster, o.me.deviceId), o.now));
  // the whole result must verify as one log (a refusal here means the plan itself is wrong, not that anything was written)
  const merged = verifyRosterLog(roster);
  for (const c of companions) if (merged.facts.get(toHex(roster.find((e) => e.kind === 'add' && e.device.equals(o.me.deviceId) && ctEqual((asMap(e.body, 'add').signKey as Buffer), c.signKey))!.id))?.void) throw new JoinRefused('too-many-devices', 'the roster would void an add');
  return { toSetId: x.setId, secrets: o.secrets, stmts: o.stmts, roster, companions, legacy };
}

// ---------------------------------------------------------------- the `moved` body
/** Body of a `moved` entry in the OLD set. The roster is public data; each companion's secrets are sealed to its own agreement key by the signer. */
export function movedBody(o: { me: DeviceIdentity; plan: JoinPlan; oldActive: RosterDevice[] }): CborValue {
  const offers: { [dev: string]: CborValue } = {};
  for (const d of o.oldActive) {
    if (d.deviceId.equals(o.me.deviceId)) continue;
    const per: { [gen: string]: CborValue } = {};
    for (const [g, S] of o.plan.secrets) per[String(g)] = sealSecretTo(d.agreeKey, o.plan.toSetId, g, S, o.me.deviceId, d.deviceId);
    offers[toHex(d.deviceId)] = per;
  }
  const body: CborValue = { to: o.plan.toSetId, roster: o.plan.roster.map(entryToValue), stmts: Object.fromEntries([...o.plan.stmts].map(([g, m]) => [String(g), Buffer.from(m)])), offers };
  if (encode(body).length > MAX_MOVED_BYTES) throw new JoinRefused('too-big', 'the merged device list is too large to hand over');
  return body;
}

export interface MoveOffer {
  /** The `moved` entry (id hex) this came from, and who signed it. */
  entry: string;
  from: Buffer;
  fromName: string;
  toSetId: Buffer;
  roster: SignedEntry[];
  secrets: Map<number, Buffer>;
  stmts: Map<number, Buffer>;
  /** Everyone who ends up together (names), for the optional "your devices joined another set" prompt. */
  devices: Array<{ id: string; name: string; platform: string }>;
}

/**
 * A companion reads a `moved` entry of its own set. Returns the offer, or null when it does not apply to this device or does not check out (never throws:
 * an entry that does not read is simply not an invitation).
 *  - the entry must have an effect in the roster (not void) and its signer must be a member of THIS set that has not been removed, so a removed device (or
 *    a replay of an old entry of one) cannot move anybody;
 *  - this device must itself still be a member;
 *  - X's roster must verify, hash to the set id the entry names, list this device (our keys) and list the signer as a member;
 *  - the secrets open with OUR key from the signer's id, and their statements verify and commit to them.
 */
export function readMoved(o: { entry: SignedEntry; me: DeviceIdentity; v: RosterVerifier }): MoveOffer | null {
  const { entry, me, v } = o;
  try {
    if (entry.kind !== 'moved') return null;
    const f = v.facts.get(toHex(entry.id));
    if (!f || f.void) return null;
    const signer = toHex(entry.device);
    if (entry.device.equals(me.deviceId) || v.removed.has(signer) || !v.devices.has(signer)) return null;
    const mine = toHex(me.deviceId);
    if (v.removed.has(mine) || !v.devices.has(mine)) return null;
    const b = asMap(entry.body, 'moved body');
    onlyKeys(b, ['to', 'roster', 'stmts', 'offers'], 'moved body');
    const to = asBytes(b.to, 'to', 32);
    const offers = asMap(b.offers, 'offers');
    const mineOffer = offers[mine];
    if (mineOffer === undefined) return null;
    const entries = asArray(b.roster, 'roster', MAX_ROSTER_ENTRIES).map((e) => parseEntryValue(e));
    const x = verifyRosterLog(entries);
    if (!ctEqual(x.setId, to) || ctEqual(to, v.setId)) return null;
    const meX = x.devices.get(mine);
    if (!meX || x.removed.has(mine) || !ctEqual(meX.signKey, me.signKey) || !ctEqual(meX.agreeKey, me.agreeKey)) return null;
    const signerX = x.devices.get(signer);
    if (!signerX || x.removed.has(signer)) return null;
    const stmtMap = asMap(b.stmts, 'stmts');
    const sealedMap = asMap(mineOffer, 'my offer');
    const secrets = new Map<number, Buffer>();
    const stmts = new Map<number, Buffer>();
    const creator = asMap(entries[0].body, 'add').signKey as Buffer;
    for (const g of Object.keys(sealedMap)) {
      const gen = asUint(Number(g), 'gen', 0xffffffff);
      if (String(gen) !== g) return null;
      const S = openSecret(me.agreeSecret, asBytes(sealedMap[g], 'sealed'), to, gen, entry.device, me.deviceId);
      const rawStmt = stmtMap[g];
      if (rawStmt !== undefined) {
        // a statement that does not verify against its secret is dropped (the secret is kept for reading), exactly as a welcome's are
        try {
          const s = parseStatement(asBytes(rawStmt, 'stmt'));
          const mk = x.devices.get(toHex(s.minter));
          if (mk && s.label === gen && verifyStatement(s, mk.signKey, to, creator) && secretMatches(s, S)) stmts.set(gen, asBytes(rawStmt, 'stmt'));
        } catch { /* benign: see above */ }
      }
      secrets.set(gen, S);
    }
    if (secrets.size === 0 || secrets.size > 256) return null;
    return { entry: toHex(entry.id), from: entry.device, fromName: v.devices.get(signer)?.name ?? '', toSetId: to, roster: entries, secrets, stmts, devices: x.active().map((d) => ({ id: toHex(d.deviceId), name: d.name, platform: d.platform })) };
  } catch (e) {
    if (e instanceof MeshCryptoError) return null;
    throw e;
  }
}

// ---------------------------------------------------------------- the durable switch
/** The steps of a switch in order, named so a test can stop the process between any two of them. */
export const SWITCH_STEPS = ['feed-base', 'next-roster-written', 'next-keys-written', 'keys-committed', 'link-state-removed', 'relay-queue-written', 'reissue-written', 'roster-archived', 'roster-in-place'] as const;
export type SwitchStep = (typeof SWITCH_STEPS)[number];

export interface SwitchMaterial {
  setId: Buffer;
  secrets: Map<number, Buffer>;
  stmts: Map<number, Buffer>;
  roster: SignedEntry[];
  /** Ids (hex) of entries this device signed that the surviving set's relay has to be told about (its adds for companions). */
  tellRelay: string[];
  /** Removals this device signed in the old set whose targets are members of the new one: signed again in the new set. */
  reissue: string[];
  /** 'joiner' paired with the other set and owes its companions the news; 'companion' only follows. */
  role: 'joiner' | 'companion';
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
  async state(liveSetId: Buffer | null): Promise<'none' | 'prepared' | 'partial' | 'committed'> {
    const hasKeys = !!(await readFileIfExists(path.join(this.next, 'keys.bin')));
    const hasRoster = !!(await readFileIfExists(path.join(this.next, 'roster.log')));
    if (hasKeys) return 'prepared';
    // a folder with nothing usable in it is what a kill during its first step leaves
    if (!hasRoster) return fs.existsSync(this.next) ? 'partial' : 'none';
    const r = new RosterStore(this.next, this.o.now);
    await r.load();
    if (r.size === 0) return 'partial';
    const nextSet = setIdFor(asMap(r.entries[0].body, 'add').signKey as Buffer);
    return liveSetId && nextSet.equals(liveSetId) ? 'committed' : 'partial';
  }
  /** Step 1: write everything for the new set beside the live files. The device is unchanged until commit(). */
  async prepare(cur: MeshKeys, m: SwitchMaterial, feedSetId: Buffer | null): Promise<void> {
    await ensureDir(this.next);
    await fs.promises.rm(path.join(this.next, 'building'), { recursive: true, force: true });
    if (feedSetId) { await writeFeedBase(this.o.dir, feedSetId); }
    this.step('feed-base');
    const r = new RosterStore(this.next, this.o.now);
    await r.load();
    for (const e of m.roster) await r.append(e); // each entry verified and fsynced
    this.step('next-roster-written');
    // WHY built in a side folder and moved in whole: a keys file with a generated identity and no secrets must never exist under the name that means "prepared"
    const side = path.join(this.next, 'building');
    const ks = new MeshKeyStore(side, this.o.sealer);
    await ks.update((k) => { k.identity = cur.identity; k.setId = m.setId; k.secrets = new Map(m.secrets); k.stmts = new Map(m.stmts); k.receiverSaves = cur.receiverSaves; });
    await fs.promises.rename(path.join(side, 'keys.bin'), path.join(this.next, 'keys.bin'));
    await syncDir(this.next);
    await fs.promises.rm(side, { recursive: true, force: true });
    await writeFileDurable(path.join(this.next, 'plan.json'), Buffer.from(JSON.stringify({ tellRelay: m.tellRelay, reissue: m.reissue, role: m.role })), 0o600);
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
    const plan = JSON.parse((await readFileIfExists(path.join(this.next, 'plan.json')))?.toString('utf8') ?? '{"tellRelay":[],"reissue":[]}') as { tellRelay: string[]; reissue: string[] };
    // the old set's read positions mean nothing in the new room
    await fs.promises.rm(path.join(dir, 'link-state.bin'), { force: true });
    this.step('link-state-removed');
    // the relay queue of the new set: the adds this device signed for its companions (the old queue belonged to the old room)
    await fs.promises.rm(path.join(dir, 'relay-sync.json'), { force: true });
    if (plan.tellRelay.length > 0) { const rs = new RelaySyncState(dir); for (const id of plan.tellRelay) await rs.enqueue(id); await rs.idle(); }
    this.step('relay-queue-written');
    if (plan.reissue.length > 0) await writeFileDurable(path.join(dir, 'reissue-removals.json'), Buffer.from(JSON.stringify(plan.reissue)), 0o600);
    this.step('reissue-written');
    const live = path.join(dir, 'roster.log');
    const nextRoster = path.join(this.next, 'roster.log');
    if (await readFileIfExists(nextRoster)) {
      // the old log goes to sets/<id>/ (only when it IS the old one: after the first rename a rerun finds none)
      const old = await readFileIfExists(live);
      if (old) {
        const r = new RosterStore(dir, this.o.now);
        await r.load();
        const oldSet = r.size > 0 ? toHex(setIdFor(asMap(r.entries[0].body, 'add').signKey as Buffer)) : 'unknown';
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
  /** Remove an unfinished preparation (the merge did not happen). */
  async discard(): Promise<void> { await fs.promises.rm(this.next, { recursive: true, force: true }); }
  /** Which part this device plays in the prepared switch. */
  async preparedRole(): Promise<'joiner' | 'companion'> {
    const raw = await readFileIfExists(path.join(this.next, 'plan.json'));
    try { return (JSON.parse(raw?.toString('utf8') ?? '{}') as { role?: string }).role === 'companion' ? 'companion' : 'joiner'; } catch { return 'joiner'; }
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
  return fs.existsSync(path.join(dir, 'store'));
}

// ---------------------------------------------------------------- removals that must not be lost by the move
/** Removals THIS device signed in the old set whose targets are members of the new set: the new set is told again, by this device, in the new set.
 *  WHY: the old set's removals do not travel with the merge (that log is abandoned). Without this a device removed in the old set at about the time of the
 *  merge could be brought into the new one by a companion that had not heard of the removal yet. */
export function removalsToReissue(o: { me: DeviceIdentity; oldRoster: readonly SignedEntry[]; newRoster: readonly SignedEntry[] }): string[] {
  const old = verifyRosterLog(o.oldRoster);
  const x = verifyRosterLog(o.newRoster);
  const inNew = new Set(x.active().map((d) => toHex(d.deviceId)));
  const byId = new Map(o.oldRoster.map((e) => [toHex(e.id), e]));
  const out: string[] = [];
  for (const target of old.devices.keys()) {
    if (!inNew.has(target)) continue;
    if (old.removalsOf(target).some((id) => byId.get(id)?.device.equals(o.me.deviceId))) out.push(target);
  }
  return out;
}
