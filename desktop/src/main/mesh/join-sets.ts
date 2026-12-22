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
import { fingerprintFor, setIdFor, type DeviceIdentity } from './crypto/identity';
import { openSecret, sealSecretTo } from './crypto/keygen';
import { parseStatement, secretMatches, verifyStatement } from './crypto/generation';
import { parseApproval, verifyApproval } from './crypto/join-approval';
import { encodeEntry, entryToValue, parseEntry, parseEntryValue, seenForNextEntry, signEntry, verifyRosterLog, MAX_ROSTER_ENTRIES, type RosterDevice, type RosterVerifier, type SignedEntry } from './crypto/roster';
import { MAX_SET_DEVICES } from './crypto/limits';
import { ensureDir, readFileIfExists, syncDir, writeFileDurable } from './fs-durable';
import { MeshKeyStore, type MeshKeys, type SecretSealer } from './keystore';
import { RelaySyncState } from './relay-sync';
import { RosterStore } from './roster-store';
import { reportFailure } from '../report-failure';

/** A join refused BEFORE anything changed: a named reason, never silence. */
export class JoinRefused extends Error {
  constructor(readonly why: 'too-many-devices' | 'device-known' | 'same-set' | 'removed-device' | 'too-big' | 'offer-mismatch' | 'not-in-set' | 'bad-offer' | 'joining-another' | 'hosting-invite' | 'set-receiving' | 'set-leaving', readonly detail?: string) {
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
  /** The merged roster at the moment of the switch: the welcome's entries, then this device's `merge` entry. Companions are added later, one by one, after each says yes. */
  roster: SignedEntry[];
  /** The companions: exactly the devices of the roster this device DECLARED in its hello and the host's person approved (the same list as the approval names). */
  companions: RosterDevice[];
  /** The set ids recorded as merged. */
  legacy: Buffer[];
  /** The host's signed approval of this join. */
  approval: Buffer;
}

/**
 * Build the merged roster. `declared` is the joining set's roster EXACTLY as this device sent it in its hello (what the host's person approved);
 * `welcomeRoster` is the surviving set's log as the host sent it (it already contains this device's own add).
 * Refuses by name, before anything is written: a device the surviving set already knows (removed or not),
 * a merged set over MAX_SET_DEVICES.
 * WHY from `declared` and not from the roster this device holds now (late companion, review finding 2): a device admitted to the old set after the two people looked at the lists is
 * not on what they approved, so it is never brought; it is told so by name (classifyMoved 'left-behind').
 */
export function planJoin(o: { me: DeviceIdentity; declared: readonly SignedEntry[]; welcomeRoster: readonly SignedEntry[]; approval: Buffer | undefined; secrets: Map<number, Buffer>; stmts: Map<number, Buffer>; now: number }): JoinPlan {
  if (!o.approval) throw new JoinRefused('bad-offer', 'no approval');
  const old = verifyRosterLog(o.declared);
  const x = verifyRosterLog(o.welcomeRoster);
  if (ctEqual(old.setId, x.setId)) throw new JoinRefused('same-set');
  const companions = old.active().filter((d) => !d.deviceId.equals(o.me.deviceId)).sort((a, b) => Buffer.compare(a.deviceId, b.deviceId));
  const known = new Set(x.knownDeviceIds());
  for (const c of companions) if (known.has(toHex(c.deviceId))) throw new JoinRefused('device-known', c.name);
  if (x.active().length + companions.length > MAX_SET_DEVICES) throw new JoinRefused('too-many-devices', `${x.active().length + companions.length} of ${MAX_SET_DEVICES}`);
  const roster = [...o.welcomeRoster];
  const legacy = [old.setId, ...legacySetIds(o.declared, old).filter((s) => !s.equals(old.setId))].slice(0, MAX_LEGACY);
  roster.push(makeMergeEntry(o.me, legacy, seenForNextEntry(roster, o.me.deviceId), o.now));
  // the whole result must verify as one log (a refusal here means the plan itself is wrong, not that anything was written)
  verifyRosterLog(roster);
  return { toSetId: x.setId, secrets: o.secrets, stmts: o.stmts, roster, companions, legacy, approval: o.approval };
}

// ---------------------------------------------------------------- the `moved` entry and the three that answer it
/** How long a join counts as "in progress" for the crossing-join rule, and how long an old set's gateway keeps waiting: the design's 400 days ("the old set's mailbox keeps the joining message at least 400 days"). */
const IN_PROGRESS_MS = 3_600_000;
export const GATEWAY_MS = 400 * 24 * 3_600_000;
/**
 * CROSSING JOINS (re-review finding 3). One rule, read from ONE roster so every device of a set reads the same thing: a set that is taking a join in does not send its devices out, and a set that is
 * sending devices out does not take a join in. "Taking in" = an effective `join-in` entry younger than an hour whose joiner has not yet written its `merge` entry (the join is finished once it has);
 * "sending out" = an effective `moved` entry younger than an hour.
 */
export function incomingJoins(entries: readonly SignedEntry[], v: RosterVerifier, now: number): string[] {
  const out: string[] = [];
  for (const e of entries) {
    // WHY a removed device's flag is dropped even when the removal had seen it: its time is its own to choose, and a far-future one would hold up every later join
    if (e.kind !== 'join-in' || v.facts.get(toHex(e.id))?.void || v.removed.has(toHex(e.device)) || now - e.at > IN_PROGRESS_MS) continue;
    try {
      const joiner = Buffer.from(asBytes((asMap(e.body, 'join-in body') as { joiner: unknown }).joiner, 'joiner', 16));
      const done = entries.some((m) => m.kind === 'merge' && m.device.equals(joiner) && !v.facts.get(toHex(m.id))?.void);
      if (!done) out.push(toHex(joiner));
    } catch { /* benign: a join-in entry whose body does not read is not a flag */ }
  }
  return out;
}
export function outgoingMoves(entries: readonly SignedEntry[], v: RosterVerifier, now: number): string[] {
  return entries.filter((e) => e.kind === 'moved' && !v.facts.get(toHex(e.id))?.void && !v.removed.has(toHex(e.device)) && now - e.at <= IN_PROGRESS_MS).map((e) => toHex(e.id));
}
/** In the abandoned set, signed by the joining device: "this set is moving to `to`". It carries the HOST SET'S OWN EVIDENCE (the host's signed approval, the carried roster with this
 *  device's admission and `merge` entry) and the list of devices that may come along. It carries NO secret: a companion gets the surviving set's secrets only after it says yes. */
export function movedBody(o: { plan: JoinPlan }): CborValue {
  const body: CborValue = { to: o.plan.toSetId, roster: o.plan.roster.map(entryToValue), approval: o.plan.approval, list: o.plan.companions.map((d) => d.deviceId) };
  if (encode(body).length > MAX_MOVED_BYTES) throw new JoinRefused('too-big', 'the merged device list is too large to hand over');
  return body;
}
/** A companion's signed yes (in the old set). */
export const makeAcceptEntry = (signer: DeviceIdentity, moved: Buffer, to: Buffer, seen: Buffer[], at: number): SignedEntry => signEntry(signer, { kind: 'moved-accept', body: { moved, to }, seen, at });
/** A companion's signed no. */
export const makeDeclineEntry = (signer: DeviceIdentity, moved: Buffer, to: Buffer, seen: Buffer[], at: number): SignedEntry => signEntry(signer, { kind: 'moved-decline', body: { moved, to }, seen, at });
/** The joining device's answer to a yes: the surviving set's roster (with this companion's admission in it) and its secrets sealed to the companion's own key. Sent only after the yes. */
export function welcomeBody(o: { me: DeviceIdentity; to: Buffer; accept: Buffer; roster: readonly SignedEntry[]; companion: RosterDevice; secrets: Map<number, Buffer>; stmts: Map<number, Buffer> }): CborValue {
  const per: { [gen: string]: CborValue } = {};
  for (const [g, S] of o.secrets) per[String(g)] = sealSecretTo(o.companion.agreeKey, o.to, g, S, o.me.deviceId, o.companion.deviceId);
  const body: CborValue = { to: o.to, accept: o.accept, roster: o.roster.map(entryToValue), secrets: per, stmts: Object.fromEntries([...o.stmts].map(([g, m]) => [String(g), Buffer.from(m)])) };
  if (encode(body).length > MAX_MOVED_BYTES) throw new JoinRefused('too-big', 'the merged device list is too large to hand over');
  return body;
}
export const makeWelcomeEntry = (signer: DeviceIdentity, body: CborValue, seen: Buffer[], at: number): SignedEntry => signEntry(signer, { kind: 'moved-welcome', body, seen, at });

export interface ListedDevice { id: string; name: string; platform: string; fingerprint: string; /** this device's own set already knows it */ known: boolean }
/** An invitation that checks out. Nothing in it is secret. */
interface MoveInvite {
  /** The `moved` entry (id hex), who signed it (id and name), and the set it points at. */
  entry: string;
  from: Buffer;
  fromName: string;
  toSetId: Buffer;
  roster: SignedEntry[];
  approval: Buffer;
  /** Every device that will end up together, host set and joining set, with whether THIS device has seen it before. Names and the seen-before flag come from THIS device's own roster; only a device it does not know shows the name the sender carried. */
  devices: ListedDevice[];
  /** This device's own set's other devices that would NOT come along (the mover itself does come). Data only: a screen can say "these stay behind". */
  stays: ListedDevice[];
}
export type MovedVerdict = { kind: 'invite'; invite: MoveInvite } | { kind: 'left-behind'; fromName: string; toSetId: Buffer; entry: string };

const shortFp = (d: RosterDevice): string => Buffer.from(fingerprintFor(d.signKey, d.agreeKey)).toString('hex').slice(0, 8);

/**
 * A device of the old set reads a `moved` entry. Returns the invitation, `left-behind` (a genuine move that does not list this device), or null (not for it, or it does not check out; never throws).
 * A device acts on it only if ALL hold (security review finding 1, the owner's decision):
 *  (a) it is signed by a current, non-removed member of THIS device's own set (and this device is itself still a member);
 *  (b) it carries the host set's own evidence of a real join: the host's signed approval (signed by a device that is a member of the carried roster), J's admission in that roster signed by the same
 *      host device, and the approval names this device among the companions, the signer as the joiner, this device's set as the joinerSet;
 *  (c) the carried roster verifies, names the set the entry says, and holds J's `merge` entry naming this device's set id.
 * A compromised member can still build all of that around a set of its own; that is why the answer is a person's yes with every unseen device named, never an automatic follow.
 */
export function classifyMoved(o: { entry: SignedEntry; me: DeviceIdentity; v: RosterVerifier }): MovedVerdict | null {
  const { entry, me, v } = o;
  try {
    if (entry.kind !== 'moved') return null;
    const f = v.facts.get(toHex(entry.id));
    if (!f || f.void) return null;
    const signer = toHex(entry.device);
    if (entry.device.equals(me.deviceId) || v.removed.has(signer) || !v.devices.has(signer)) return null; // (a)
    const mine = toHex(me.deviceId);
    if (v.removed.has(mine) || !v.devices.has(mine)) return null;
    const b = asMap(entry.body, 'moved body');
    onlyKeys(b, ['to', 'roster', 'approval', 'list'], 'moved body');
    const to = asBytes(b.to, 'to', 32);
    const entries = asArray(b.roster, 'roster', MAX_ROSTER_ENTRIES).map((e) => parseEntryValue(e));
    const x = verifyRosterLog(entries);
    if (!ctEqual(x.setId, to) || ctEqual(to, v.setId)) return null; // (c)
    const approvalBytes = asBytes(b.approval, 'approval');
    const parsed = parseApproval(approvalBytes);
    const host = x.devices.get(toHex(parsed.approval.signer));
    if (!host || x.removed.has(toHex(parsed.approval.signer))) return null; // (b)
    const ap = verifyApproval(approvalBytes, host.signKey);
    if (!ap || !ctEqual(ap.hostSet, to) || !ctEqual(ap.joinerSet, v.setId) || !ap.joiner.equals(entry.device)) return null;
    // the admission of the joiner in the carried roster, signed by the approving host device, and the joiner's merge entry naming this set
    const jDev = x.devices.get(signer);
    if (!jDev || x.removed.has(signer) || !jDev.signKey.equals(v.devices.get(signer)?.signKey ?? Buffer.alloc(0))) return null;
    const admission = entries.find((e) => e.kind === 'add' && e.device.equals(ap.signer) && Buffer.from((asMap(e.body, 'add').signKey as Uint8Array)).equals(jDev.signKey));
    if (!admission || x.facts.get(toHex(admission.id))?.void) return null;
    const merge = entries.find((e) => e.kind === 'merge' && e.device.equals(entry.device) && !x.facts.get(toHex(e.id))?.void);
    if (!merge || !legacySetIds(entries, x).some((s) => s.equals(v.setId))) return null;
    const list = asArray(b.list, 'list', 16).map((i) => asBytes(i, 'device id', 16));
    if (list.length !== ap.companions.length || list.some((i) => !ap.companions.some((c) => c.equals(i)))) return null; // the list is the approved one, byte for byte
    const fromName = v.devices.get(signer)?.name ?? '';
    // WHY names come from THIS device's own roster (security re-review F3): a device it already knows keeps the name it gave it, whatever the sender carried; only a device it has never seen shows the carried name
    const listed = (d: RosterDevice): ListedDevice => {
      const own = v.devices.get(toHex(d.deviceId));
      return own ? { id: toHex(own.deviceId), name: own.name, platform: own.platform, fingerprint: shortFp(own), known: true } : { id: toHex(d.deviceId), name: d.name, platform: d.platform, fingerprint: shortFp(d), known: false };
    };
    const devices: ListedDevice[] = x.active().map(listed);
    // the joining set's own companions are not in the carried roster yet (they are added one by one after each says yes): list them from the roster this device holds, since they are its own set
    for (const i of list) { const d = v.devices.get(toHex(i)); if (d && !devices.some((q) => q.id === toHex(i))) devices.push(listed(d)); }
    // WHY (re-review F2): a real host set always holds a device this one has never seen (a join that only brings familiar devices is refused earlier as device-known), so a destination made only
    // of familiar devices can only be a made-up set that would show "all known": it is refused, counted and logged like any entry that does not check out
    if (!devices.some((d) => !d.known)) return null;
    if (!list.some((i) => i.equals(me.deviceId))) return { kind: 'left-behind', fromName, toSetId: to, entry: toHex(entry.id) };
    const stays = v.active().filter((d) => !d.deviceId.equals(me.deviceId) && !d.deviceId.equals(entry.device) && !list.some((i) => i.equals(d.deviceId))).map(listed);
    return { kind: 'invite', invite: { entry: toHex(entry.id), from: entry.device, fromName, toSetId: to, roster: entries, approval: approvalBytes, devices, stays } };
  } catch (e) {
    if (e instanceof MeshCryptoError) return null;
    throw e;
  }
}

/** What a companion that said yes holds while it waits for the welcome. */
export interface AcceptedMove { moved: string; from: string; to: string; accept: string }

export interface MoveWelcome {
  toSetId: Buffer;
  roster: SignedEntry[];
  secrets: Map<number, Buffer>;
  stmts: Map<number, Buffer>;
  from: Buffer;
}
/**
 * The joining device's answer to this device's yes. Returns the roster and secrets, or null. It must be signed by the SAME device that sent the invitation this device accepted, answer THIS device's
 * accept entry, name the set that was accepted, carry a roster that verifies and lists this device (admitted by that device) with its keys, and its secrets must open with this device's own key and
 * check against their signed statements.
 */
export function readWelcome(o: { entry: SignedEntry; me: DeviceIdentity; accepted: AcceptedMove }): MoveWelcome | null {
  const { entry, me, accepted } = o;
  try {
    if (entry.kind !== 'moved-welcome' || toHex(entry.device) !== accepted.from) return null;
    const b = asMap(entry.body, 'welcome body');
    onlyKeys(b, ['to', 'accept', 'roster', 'secrets', 'stmts'], 'welcome body');
    const to = asBytes(b.to, 'to', 32);
    if (toHex(to) !== accepted.to || toHex(asBytes(b.accept, 'accept', 32)) !== accepted.accept) return null;
    const entries = asArray(b.roster, 'roster', MAX_ROSTER_ENTRIES).map((e) => parseEntryValue(e));
    const x = verifyRosterLog(entries);
    const mine = toHex(me.deviceId);
    const meX = x.devices.get(mine);
    if (!ctEqual(x.setId, to) || !meX || x.removed.has(mine) || !ctEqual(meX.signKey, me.signKey) || !ctEqual(meX.agreeKey, me.agreeKey)) return null;
    const from = x.devices.get(accepted.from);
    if (!from || x.removed.has(accepted.from)) return null;
    const sealedMap = asMap(b.secrets, 'secrets');
    const stmtMap = asMap(b.stmts, 'stmts');
    const secrets = new Map<number, Buffer>();
    const stmts = new Map<number, Buffer>();
    const creator = asMap(entries[0].body, 'add').signKey as Buffer;
    for (const g of Object.keys(sealedMap)) {
      const gen = asUint(Number(g), 'gen', 0xffffffff);
      if (String(gen) !== g) return null;
      const S = openSecret(me.agreeSecret, asBytes(sealedMap[g], 'sealed'), to, gen, entry.device, me.deviceId);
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
    return { toSetId: to, roster: entries, secrets, stmts, from: entry.device };
  } catch (e) {
    if (e instanceof MeshCryptoError) return null;
    throw e;
  }
}

// ---------------------------------------------------------------- the durable switch
/** The steps of a switch in order, named so a test can stop the process between any two of them. */
export const SWITCH_STEPS = ['feed-base', 'next-roster-written', 'plan-written', 'next-keys-written', 'keys-committed', 'link-state-removed', 'relay-queue-written', 'reissue-written', 'gateway-written', 'roster-archived', 'roster-in-place'] as const;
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
  /** The joining device keeps a small gateway into its OLD set until every listed companion has answered (see service.ts): the `moved` entry's id and the listed devices. */
  gateway?: { listed: string[]; moved: string };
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
  async prepare(cur: MeshKeys, m: SwitchMaterial, feedSetId: Buffer | null, moved: SignedEntry | null = null): Promise<void> {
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
    await writeFileDurable(path.join(this.next, 'plan.json'), Buffer.from(JSON.stringify({ tellRelay: m.tellRelay, reissue: m.reissue, role: m.role, gateway: m.gateway ?? null })), 0o600);
    // the `moved` entry, signed now and kept: a restart after a kill delivers exactly this entry (no second one with another id)
    if (moved) await writeFileDurable(path.join(this.next, 'moved.bin'), encodeEntry(moved), 0o600);
    // the old set's keys, kept for the gateway (only a joining device with companions keeps one)
    if (m.gateway) { const old = await readFileIfExists(path.join(this.o.dir, 'keys.bin')); if (old) await writeFileDurable(path.join(this.next, 'old-keys.bin'), old, 0o600); }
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
    // WHY the gateway's copy of the old keys is renewed HERE (a live-run-10 follow-up; tests/mesh/join-sets.test.ts "removals around the merge"): the copy made at prepare time is as old as the preparation, and
    // between preparing and committing the old set can change its secret (a removal made while this device was away makes a new one, and this device may make one itself). The gateway then
    // could not read a single answer of its companions (every frame "auth-failed") and the join waited for ever. At this moment the old set's key file is complete: the old Link is stopped and its book is saved.
    // Only while the folder is still prepared (the next key file exists): after the rename below the live key file is the NEW set's.
    const refresh = !!(await readFileIfExists(path.join(this.next, 'keys.bin'))) && !!(await this.loadPlan()).gateway;
    // (S6) the copy is taken inside the key store's own queue, just before the swap, so no queued key update can fall between the read and the rename
    await this.o.keys.adoptFile(path.join(this.next, 'keys.bin'), refresh ? async (liveFile) => {
      const live = await readFileIfExists(liveFile);
      if (live) await writeFileDurable(path.join(this.next, 'old-keys.bin'), live, 0o600);
    } : undefined);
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
    if (plan.reissue.length > 0) await writeFileDurable(path.join(dir, 'reissue-removals.json'), Buffer.from(JSON.stringify(plan.reissue)), 0o600);
    this.step('reissue-written');
    // the joining device's gateway into its old set: the old keys and (below) the old roster become a small folder of their own, started by the service
    let gwDir: string | null = null;
    if (plan.gateway) {
      const oldRosterFile = path.join(dir, 'roster.log');
      const oldSet = await this.oldSetHex(oldRosterFile);
      if (oldSet) {
        gwDir = path.join(dir, 'sets', oldSet, 'ud', 'mesh');
        await ensureDir(gwDir);
        if (await readFileIfExists(path.join(this.next, 'old-keys.bin'))) { await fs.promises.rename(path.join(this.next, 'old-keys.bin'), path.join(gwDir, 'keys.bin')); await syncDir(gwDir); }
        const gj = path.join(dir, 'sets', oldSet, 'gateway.json');
        if (!(await readFileIfExists(gj))) await writeFileDurable(gj, Buffer.from(JSON.stringify({ listed: plan.gateway.listed, moved: plan.gateway.moved, welcomed: [], declined: [], at: this.o.now() })), 0o600);
      }
    }
    this.step('gateway-written');
    const live = path.join(dir, 'roster.log');
    const nextRoster = path.join(this.next, 'roster.log');
    if (await readFileIfExists(nextRoster)) {
      // the old log goes to sets/<id>/ (only when it IS the old one: after the first rename a rerun finds none)
      const old = await readFileIfExists(live);
      if (old) {
        const oldSet = (await this.oldSetHex(live)) ?? 'unknown';
        const arch = gwDir ?? path.join(dir, 'sets', oldSet);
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
  /** The plan of the prepared switch. WHY the fallback: the plan is written BEFORE the keys move now, so a prepared folder always has one; but if it is ever missing or unreadable, the part this device plays and the
   *  devices it owes an answer to are worked out again from what the folder does hold (the `moved` entry kept beside the keys), never guessed as "nothing to do". */
  private async loadPlan(): Promise<{ tellRelay: string[]; reissue: string[]; role: 'joiner' | 'companion'; gateway?: { listed: string[]; moved: string } | null }> {
    const raw = await readFileIfExists(path.join(this.next, 'plan.json'));
    if (raw) {
      try {
        const j = JSON.parse(raw.toString('utf8')) as { tellRelay?: string[]; reissue?: string[]; role?: string; gateway?: { listed: string[]; moved: string } | null };
        return { tellRelay: j.tellRelay ?? [], reissue: j.reissue ?? [], role: j.role === 'companion' ? 'companion' : 'joiner', gateway: j.gateway ?? null };
      } catch (cause) { reportFailure({ what: 'read the plan of a device-set switch (it is worked out again from the prepared folder)', cause, where: 'mesh.join' }); }
    }
    const moved = await readFileIfExists(path.join(this.next, 'moved.bin'));
    if (!moved) return { tellRelay: [], reissue: [], role: 'companion', gateway: null };
    const e = parseEntry(moved);
    const list = asArray((asMap(e.body, 'moved body') as { list: CborValue }).list, 'list', 16).map((i) => toHex(asBytes(i, 'id', 16)));
    return { tellRelay: [], reissue: [], role: 'joiner', gateway: list.length > 0 ? { listed: list, moved: toHex(e.id) } : null };
  }
  /** Which part this device plays in the prepared switch. */
  async preparedRole(): Promise<'joiner' | 'companion'> { return (await this.loadPlan()).role; }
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
