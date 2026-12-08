// The service-side half of joining two device sets: what a joining device does when its welcome arrives, what a companion does when it finds a `moved`
// entry in its own roster, what the joining device's gateway does when a companion answers, and what a restart finishes. The rules, the roster entries and
// the durable switch are in join-sets.ts.
//
// THE CONVERSATION (security review of joining two sets; the owner's decisions):
//  1. J (the joining device) signs a `moved` entry in its OLD set and publishes it. It carries the host set's own evidence and the approved list; NO secret.
//  2. A companion C that finds it checks it (classifyMoved), shows its person who moved it and every device it has never seen, and on YES signs `moved-accept` in the old set.
//     On NO it signs `moved-decline` and stays where it is. Nothing is added or sealed before the yes.
//  3. J keeps a GATEWAY into the old set (a small second service on the old relay room, started from the old keys and roster) until every listed companion has answered. On a
//     `moved-accept` it checks C is still a member of the OLD set (so a removal in the old set is applied BEFORE anything is sealed), signs C's admission in the new set, and
//     answers with `moved-welcome`: the new set's roster and its secrets sealed to C's own key.
//  4. C reads the welcome (readWelcome) and switches (the same crash-safe switch as J's).
import { toHex } from './crypto/bytes';
import { asMap } from './crypto/cbor';
import type { CborValue } from './crypto/cbor';
import type { DeviceIdentity } from './crypto/identity';
import { parseEntry, seenForNextEntry, type RosterDevice, type RosterVerifier, type SignedEntry } from './crypto/roster';
import type { PairingSuccess } from './crypto/pairing';
import { GATEWAY_MS, chatsEverCopied, classifyMoved, incomingJoins, outgoingMoves, JoinRefused, makeAcceptEntry, makeDeclineEntry, makeMovedEntry, movedBody, planJoin, readFeedBase, readWelcome, removalsToReissue, SetSwitch, welcomeBody, type AcceptedMove, type ListedDevice, type MoveWelcome, type SwitchMaterial, type SwitchStep } from './join-sets';
import type { MeshKeyStore, SecretSealer } from './keystore';
import { RosterStore } from './roster-store';
import { readFileIfExists, writeFileDurable } from './fs-durable';
import { reportFailure } from '../report-failure';
import fs from 'fs';
import path from 'path';

/** A second, small device-layer service on the OLD set's relay room (the joining device's gateway). The service builds it from the old keys and roster. */
export interface Gateway {
  roster: RosterStore;
  /** Sign an entry of this kind in the old set and publish it to the old set's members; resolves once the relay holds it. */
  signAndPublish(kind: string, body: CborValue): Promise<SignedEntry>;
  /** True when the old set turned this device away (it was removed there). */
  refused(): boolean;
  stop(): Promise<void>;
}

/** What the flow needs from the service (kept narrow so the service file changes little). */
export interface JoinHost {
  dir: string;
  sealer: SecretSealer;
  keys: MeshKeyStore;
  roster: RosterStore;
  identity(): DeviceIdentity;
  /** The id of the set this device is in now (hex-able), or null. */
  setId(): Buffer | null;
  now(): number;
  log(event: string, fields?: Record<string, string | number | boolean>): void;
  /** Make sure keys.bin holds every secret this device has been handed. */
  persist(): Promise<void>;
  /** Send roster entries to the CURRENT set's members and resolve once the relay (or carrier) holds them. Rejects when there is no connection to send on. */
  publish(entries: SignedEntry[]): Promise<void>;
  /** Sign an entry of any kind in the CURRENT set and publish it (resolves once held). */
  signAndPublish(kind: string, body: CborValue): Promise<SignedEntry>;
  /** Admit a device to the CURRENT set (signs its `add`, tells the relay) and return what a welcome needs: the roster and every secret held. */
  admitCompanion(dev: RosterDevice): Promise<{ roster: SignedEntry[]; secrets: Map<number, Buffer>; stmts: Map<number, Buffer> }>;
  /** Start a gateway on an old set from the folder `userData` (null when there is no relay to reach it by). */
  startGateway(userData: string): Promise<Gateway | null>;
  /** Stop everything of the current set so nothing writes the old set's secrets while the key file is replaced. Called right before the commit. */
  quiesce(): Promise<void>;
  /** Stop everything that belongs to the current set and start again on the files now in place. */
  restartLive(): Promise<void>;
  /** Sign a removal in the CURRENT set (the ordinary operation). */
  removeDevice(hex: string): Promise<unknown>;
  /** A timer that does not keep the process alive. */
  later(fn: () => void, ms: number): void;
  crash?: (step: SwitchStep) => void;
}

/** What a companion's person is asked (and nothing else changes until they answer). */
export interface PendingMove {
  /** The device that moved it, and its name. */
  from: string;
  fromName: string;
  /** The set it would join (hex). */
  toSet: string;
  /** Every device that would end up together. */
  devices: ListedDevice[];
  /** The ones this device has never seen before (name and short fingerprint), the part to read carefully. */
  unseen: ListedDevice[];
  /** This device's own set's other devices that would stay behind. */
  stays: ListedDevice[];
  entry: string;
}
/** A genuine move that does not list this device (it was added to the old set after the two people looked at the lists). */
export interface LeftBehind { by: string; toSet: string }

interface MoveFile { declined: string[]; accepted: AcceptedMove[] }
interface GatewayState { listed: string[]; moved: string; welcomed: string[]; declined: string[]; at: number; done?: boolean; /** why it ended without every companion answering */ ended?: 'removed-from-old-set' | 'expired' }

/** How long a joining device waits before its last look at whether its own set is taking a join in. */
const SETTLE_MS = 1500;

export class JoinFlow {
  readonly #sw: SetSwitch;
  #busy: Promise<unknown> = Promise.resolve();
  #pending: { invite: PendingMove; roster: SignedEntry[] } | null = null;
  #left: LeftBehind | null = null;
  readonly #ignored = new Set<string>();
  readonly #gateways = new Map<string, Gateway>();
  readonly #ended = new Map<string, string>();
  #gwTimer = false;
  /** Test visibility: how a switch ended last. */
  lastResult: 'none' | 'merged' | 'refused' = 'none';
  constructor(private readonly h: JoinHost, private readonly o: { consent: 'auto' | 'ask' } = { consent: 'ask' }) {
    this.#sw = new SetSwitch({ dir: h.dir, sealer: h.sealer, keys: h.keys, now: () => h.now(), crash: h.crash });
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.#busy.then(fn, fn);
    this.#busy = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed step from blocking the next */
    return p;
  }

  // ---------------------------------------------------------------- what a device remembers about moves (durable)
  private get movesFile(): string { return path.join(this.h.dir, 'moves.json'); }
  private async loadMoves(): Promise<MoveFile> {
    const raw = await readFileIfExists(this.movesFile);
    if (!raw) return { declined: [], accepted: [] };
    try {
      const j = JSON.parse(raw.toString('utf8')) as Partial<MoveFile>;
      return { declined: Array.isArray(j.declined) ? j.declined.filter((x) => typeof x === 'string') : [], accepted: Array.isArray(j.accepted) ? j.accepted.filter((a) => !!a && typeof a.moved === 'string' && typeof a.from === 'string' && typeof a.to === 'string' && typeof a.accept === 'string') : [] };
    } catch (cause) { reportFailure({ what: 'read what this device answered to a device-set move (it is asked again)', cause, where: 'mesh.join' }); return { declined: [], accepted: [] }; }
  }
  private async saveMoves(m: MoveFile): Promise<void> { await writeFileDurable(this.movesFile, Buffer.from(JSON.stringify(m)), 0o600); }

  // ---------------------------------------------------------------- start-up: finish what a kill left
  /** BEFORE the roster is loaded: a committed switch gets its files moved into place, an unfinished preparation is removed. Returns what it found. */
  async recoverFiles(liveSetId: Buffer | null): Promise<'none' | 'prepared' | 'finished' | 'discarded'> {
    const st = await this.#sw.state(liveSetId);
    if (st === 'committed') { await this.#sw.finish(); return 'finished'; }
    if (st === 'partial') { await this.#sw.discard(); return 'discarded'; }
    return st === 'prepared' ? 'prepared' : 'none';
  }
  /** AFTER the service is live: a prepared switch (merge decided, news not yet delivered to the companions) is finished. */
  resumePrepared(): Promise<void> {
    return this.serial(async () => {
      if ((await this.#sw.state()) !== 'prepared') return;
      try { await this.deliverAndCommit(); }
      catch (e) { if (e instanceof JoinRefused) throw e; this.armFollowRetry(e); throw e; }
    });
  }
  // WHY a companion retries by itself (a kill is finished by the restart, a FAILURE has no restart): a follow that fails after the merge was prepared leaves a "prepared" folder that maybeMove skips and a
  // service that is already stopped, so nothing would ever run again (the joiner has its own 3-second retry; this is the companion's). Each try first does what a restart does: finish a committed switch,
  // remove an unfinished preparation, resume a prepared one, go live on new keys the service has not yet picked up, and otherwise look at the move again.
  #followRetry = false;
  private armFollowRetry(cause: unknown): void {
    reportFailure({ what: 'follow a device set that was joined to another (it is tried again in a few seconds)', cause, where: 'mesh.join' });
    if (this.#followRetry) return;
    this.#followRetry = true;
    this.h.later(() => {
      this.#followRetry = false;
      void this.serial(() => this.recoverFollow()).then((merged) => (merged ? undefined : this.maybeMove().then(() => undefined))).catch((e) => this.armFollowRetry(e));
    }, 3000);
  }
  private async recoverFollow(): Promise<boolean> {
    const st = await this.#sw.state();
    if (st === 'prepared') { await this.deliverAndCommit(); return true; }
    if (st === 'committed') await this.#sw.finish();
    else if (st === 'partial') await this.#sw.discard();
    // the keys on disk are the new set's but the running service still holds the old: only the going live is left
    const onDisk = (await this.h.keys.load())?.setId ?? null;
    const live = this.h.setId();
    if (onDisk && live && !onDisk.equals(live)) { await this.h.restartLive(); this.lastResult = 'merged'; return true; }
    return false;
  }
  private async followOrRetry(w: MoveWelcome): Promise<boolean> {
    try { return await this.follow(w); }
    catch (e) { if (e instanceof JoinRefused) throw e; this.armFollowRetry(e); throw e; }
  }
  /** The `moved` entry signed at preparation (kept in the prepared folder), and whether the old log already holds it. */
  private async movedEntry(): Promise<{ entry: SignedEntry | null; fresh: boolean }> {
    const raw = await readFileIfExists(path.join(this.h.dir, 'next', 'moved.bin'));
    if (!raw) return { entry: null, fresh: false };
    const entry = parseEntry(raw);
    return { entry, fresh: !this.h.roster.has(entry.id) };
  }
  private async deliverAndCommit(): Promise<void> {
    // a companion that was stopped between preparing and committing only has to commit (the joiner owes the news, not it)
    const role = await this.#sw.preparedRole();
    if (role === 'joiner') {
      // WHY the last look (crossing joins, re-review finding 3): the moment before this device tells anyone it is leaving is the last at which it can still stay. A short wait lets a flag written by a
      // host of its own set at the same moment arrive; if this set is taking a join in, the prepared switch is dropped (the host's list shows this device as "has not joined yet", the join can be retried).
      await new Promise<void>((r) => this.h.later(r, SETTLE_MS));
      if (this.receiving()) { await this.#sw.discard(); throw new JoinRefused('set-receiving'); }
    }
    const { entry, fresh } = role === 'companion' ? { entry: null, fresh: false } : await this.movedEntry();
    if (entry) {
      if (fresh) await this.h.roster.append(entry); // durable in the old log first
      // WHY waits for the relay to HOLD it: this device leaves the old set next, and a companion that is off must find the news waiting
      await this.h.publish([entry]);
    }
    await this.h.quiesce();
    await this.#sw.commit();
    await this.h.restartLive();
    this.lastResult = 'merged';
  }

  // ---------------------------------------------------------------- the joining device
  /**
   * The welcome of the surviving set arrived and both people agreed: decide the merge, make it durable, deliver the news to the companions, commit.
   * `declared` is the roster this device sent in its hello (what the host's person approved): the companions are exactly its devices, never the old set as it is now.
   * Resolves once PREPARED (the merge is then decided on this device, whatever happens next); `done` resolves when committed. Throws JoinRefused before anything is written.
   */
  adoptWelcome(res: PairingSuccess, declared: readonly SignedEntry[]): { prepared: Promise<void>; done: Promise<void> } {
    let doneResolve: () => void = () => undefined;
    let doneReject: (e: unknown) => void = () => undefined;
    const done = new Promise<void>((a, b) => { doneResolve = a; doneReject = b; });
    const prepared = this.serial(async () => {
      const me = this.h.identity();
      if ((await this.#sw.state()) === 'partial') await this.#sw.discard();
      if ((await this.#sw.state()) !== 'none') throw new JoinRefused('not-in-set', 'a join is already waiting to finish');
      await this.h.persist();
      const cur = (await this.h.keys.load()) as NonNullable<Awaited<ReturnType<MeshKeyStore['load']>>>;
      if (this.h.roster.isRemoved(me.deviceId)) throw new JoinRefused('removed-device');
      // WHY (crossing joins, re-review finding 3): a device whose set is taking a join in does not leave that set
      const rv0 = this.h.roster.verified as RosterVerifier | null;
      if (rv0 && incomingJoins(this.h.roster.entries, rv0, this.h.now()).length > 0) throw new JoinRefused('set-receiving');
      const plan = planJoin({ me, declared, welcomeRoster: res.roster, approval: res.approval, secrets: res.secrets, stmts: res.stmts, now: this.h.now() });
      // the `moved` entry's id is only known once it is signed; it is signed now so the gateway can recognise answers to exactly it
      const moved = plan.companions.length > 0 ? makeMovedEntry(me, movedBody({ plan }), seenForNextEntry(this.h.roster.entries, me.deviceId), this.h.now()) : null;
      const mat: SwitchMaterial = {
        setId: plan.toSetId, secrets: plan.secrets, stmts: plan.stmts, roster: plan.roster, tellRelay: [], role: 'joiner',
        reissue: removalsToReissue({ me, oldRoster: this.h.roster.entries, newRoster: plan.roster }),
        ...(moved ? { gateway: { listed: plan.companions.map((d) => toHex(d.deviceId)), moved: toHex(moved.id) } } : {}),
      };
      // WHY the version-id base is saved before anything else: once the set id changes, chats copied from now on must still get ids from the one they had
      const feed = (await chatsEverCopied(this.h.dir)) ? ((await readFeedBase(this.h.dir)) ?? (cur.setId as Buffer)) : null;
      await this.#sw.prepare(cur, mat, feed, moved);
      this.h.log('join-prepared', { companions: plan.companions.length });
    });
    // a failure to PREPARE reaches the caller through `prepared`; `done` must not also surface it as an unhandled rejection
    done.catch(() => undefined); /* benign: the same failure is thrown to the caller by `prepared` */
    prepared.then(() => {
      // delivery and commit run in the background: they wait for the relay when it is not reachable and are finished by resumePrepared() after a restart
      const attempt = (): void => {
        this.serial(() => this.deliverAndCommit()).then(doneResolve, (cause) => {
          if (cause instanceof JoinRefused) { doneReject(cause); return; } // a refusal is final (loud), not retried
          reportFailure({ what: 'finish joining two device sets (it is tried again in a few seconds and after a restart)', cause, where: 'mesh.join' });
          this.h.later(attempt, 3000);
        });
      };
      attempt();
    }, doneReject);
    return { prepared, done };
  }

  // ---------------------------------------------------------------- a companion that finds the news
  /** The question waiting for a companion's person, or null. */
  pendingMove(): PendingMove | null { return this.#pending?.invite ?? null; }
  /** How many `moved` entries this device read and refused (they did not check out). */
  ignoredMoves(): number { return this.#ignored.size; }
  /** Set when a genuine move does not list this device: "left in the old set; pair this device to join". */
  leftBehind(): LeftBehind | null { return this.#left; }
  /** Joiner side of crossing joins: true when this device's own set is taking a join in right now (so this device must not leave it). Asked BEFORE the yes goes out, so the host has added nothing yet. */
  receiving(): boolean {
    const v = this.h.roster.verified as RosterVerifier | null;
    return !!v && incomingJoins(this.h.roster.entries, v, this.h.now()).length > 0;
  }
  /** Host side of crossing joins: this device's person approved an incoming join. Refuses when this set is sending devices out; otherwise records "this set is taking a join in" in the roster before the offer goes out. */
  async announceIncoming(joiner: Buffer, joinerSet: Buffer): Promise<void> {
    const v = this.h.roster.verified as RosterVerifier | null;
    if (v && outgoingMoves(this.h.roster.entries, v, this.h.now()).length > 0) throw new JoinRefused('set-leaving');
    try { await this.h.signAndPublish('join-in', { joiner, joinerSet }); }
    catch (e) { if (!(e instanceof Error && e.message === 'not connected')) throw e; /* benign: with no connection no other device of this set can be told, and none can be sending devices out */ }
  }
  /** Look at the entries of this device's set for a move that invites it (a `moved` entry) or answers its yes (a `moved-welcome` entry). Returns true when this device switched. */
  maybeMove(): Promise<boolean> {
    return this.serial(async () => {
      const v = this.h.roster.verified as RosterVerifier | null;
      if (!v || this.h.roster.size === 0) return false;
      // WHY: a preparation left unfinished by a failure in THIS run (nothing is mid-way: steps run one at a time) is cleared so the move can be tried again
      if ((await this.#sw.state()) === 'partial') await this.#sw.discard();
      if ((await this.#sw.state()) !== 'none') return false;
      const me = this.h.identity();
      const moves = await this.loadMoves();
      // WHY (re-review finding 2): a yes that was saved but whose entry never reached the log (a kill between the two) is forgotten, so the invitation is asked again; otherwise it was skipped as answered and nobody ever welcomed this device
      const lost = moves.accepted.filter((a) => !this.h.roster.has(Buffer.from(a.accept, 'hex')));
      if (lost.length > 0) { moves.accepted = moves.accepted.filter((a) => !lost.includes(a)); await this.saveMoves(moves); this.h.log('answer-not-written-asked-again'); }
      // 1. an answer to a yes this device gave
      for (const e of this.h.roster.entries) {
        if (e.kind !== 'moved-welcome') continue;
        const acc = moves.accepted.find((a) => a.from === toHex(e.device));
        if (!acc) continue;
        const w = readWelcome({ entry: e, me, accepted: acc });
        if (w) return this.followOrRetry(w);
      }
      // 2. an invitation
      const now = this.h.now();
      const receiving = incomingJoins(this.h.roster.entries, v, now).length > 0;
      const stale = (e: SignedEntry): boolean => now - e.at > GATEWAY_MS;
      let left: LeftBehind | null = null;
      let pendingStill = false;
      for (const e of this.h.roster.entries) {
        if (e.kind !== 'moved' || moves.declined.includes(toHex(e.id)) || moves.accepted.some((a) => a.moved === toHex(e.id))) continue;
        const verdict = classifyMoved({ entry: e, me, v: v as never });
        if (verdict && receiving && !e.device.equals(me.deviceId)) {
          // a genuine move that this set must not follow while it takes a join in: said by the existing notice (this device is left in the set the mover left), and counted
          if (!this.#ignored.has(toHex(e.id))) { this.#ignored.add(toHex(e.id)); this.h.log('move-ignored', { entry: toHex(e.id).slice(0, 8), receiving: true }); }
          const inv0 = verdict.kind === 'invite' ? verdict.invite : null;
          left = { by: inv0 ? inv0.fromName : (verdict as { fromName: string }).fromName, toSet: toHex(inv0 ? inv0.toSetId : (verdict as { toSetId: Buffer }).toSetId) };
          continue;
        }
        if (!verdict) {
          // WHY said, not silent: a `moved` entry that does not check out (no host evidence, a removed signer, a list that is not the approved one, a destination of only familiar devices) or
          // that a set taking a join in must not follow is counted and logged by id prefix
          if (!this.#ignored.has(toHex(e.id)) && !e.device.equals(me.deviceId)) { this.#ignored.add(toHex(e.id)); this.h.log('move-ignored', { entry: toHex(e.id).slice(0, 8) }); }
          continue;
        }
        // the joining device's mailbox is kept 400 days: a move older than that is no longer waiting for anyone
        if (verdict.kind === 'left-behind' || stale(e)) { left = { by: verdict.kind === 'left-behind' ? verdict.fromName : verdict.invite.fromName, toSet: toHex(verdict.kind === 'left-behind' ? verdict.toSetId : verdict.invite.toSetId) }; continue; }
        const inv = verdict.invite;
        if (this.o.consent === 'auto') { await this.accept(inv.entry, inv.toSetId, inv.from); return false; }
        pendingStill = pendingStill || this.#pending?.invite.entry === inv.entry;
        if (!this.#pending || this.#pending.invite.entry !== inv.entry) this.#pending = { invite: { from: toHex(inv.from), fromName: inv.fromName, toSet: toHex(inv.toSetId), devices: inv.devices, unseen: inv.devices.filter((d) => !d.known), stays: inv.stays, entry: inv.entry }, roster: inv.roster };
        this.h.log('move-offered');
        return false;
      }
      // WHY (re-review finding 4): a question that no longer checks out (the device that moved it was removed from this set meanwhile) is withdrawn, and the existing left-in-old-set notice is raised
      if (this.#pending && !pendingStill) { left = { by: this.#pending.invite.fromName, toSet: this.#pending.invite.toSet }; this.#pending = null; this.h.log('move-withdrawn'); }
      // the same for a yes that is waiting for a welcome the mover can no longer send
      for (const a of moves.accepted) {
        const mv = this.h.roster.entries.find((e) => toHex(e.id) === a.moved);
        if (!mv || v.removed.has(toHex(mv.device)) || stale(mv)) { left = { by: v.devices.get(a.from)?.name ?? a.from.slice(0, 8), toSet: a.to }; }
      }
      if (left && !this.#pending) { if (!this.#left || this.#left.toSet !== left.toSet) this.h.log('left-in-old-set'); this.#left = left; }
      return false;
    });
  }
  private async accept(movedId: string, to: Buffer, from: Buffer): Promise<void> {
    const moves = await this.loadMoves();
    const moved = Buffer.from(movedId, 'hex');
    // the yes is signed in the old set (the joining device's gateway reads it there); remembered BEFORE it is sent so a kill never loses track of it
    const entry = makeAcceptEntry(this.h.identity(), moved, to, seenForNextEntry(this.h.roster.entries, this.h.identity().deviceId), this.h.now());
    moves.accepted.push({ moved: movedId, from: toHex(from), to: toHex(to), accept: toHex(entry.id) });
    await this.saveMoves(moves);
    await this.h.roster.append(entry);
    await this.h.publish([entry]);
    this.h.log('move-accepted');
  }
  /** The companion's person's answer. true: this device says yes (it then waits for the welcome and switches by itself); false: it stays in its old set. Returns true only when it switched here. */
  decideMove(approve: boolean): Promise<boolean> {
    return this.serial(async () => {
      const p = this.#pending;
      if (!p) return false;
      this.#pending = null;
      const moves = await this.loadMoves();
      const movedEntry = this.h.roster.entries.find((e) => toHex(e.id) === p.invite.entry);
      if (!movedEntry) return false;
      const to = Buffer.from(p.invite.toSet, 'hex');
      if (approve) { await this.accept(p.invite.entry, to, movedEntry.device); return false; }
      moves.declined.push(p.invite.entry);
      await this.saveMoves(moves);
      const e = makeDeclineEntry(this.h.identity(), Buffer.from(p.invite.entry, 'hex'), to, seenForNextEntry(this.h.roster.entries, this.h.identity().deviceId), this.h.now());
      await this.h.roster.append(e);
      await this.h.publish([e]).catch((cause) => reportFailure({ what: 'tell the joining device that this device stays (it is asked no more; the answer is not needed for anything else)', cause, where: 'mesh.join' }));
      return false;
    });
  }
  private async follow(w: MoveWelcome): Promise<boolean> {
    const me = this.h.identity();
    await this.h.persist();
    const cur = (await this.h.keys.load()) as NonNullable<Awaited<ReturnType<MeshKeyStore['load']>>>;
    const mat: SwitchMaterial = {
      setId: w.toSetId, secrets: w.secrets, stmts: w.stmts, roster: w.roster, tellRelay: [], role: 'companion',
      reissue: removalsToReissue({ me, oldRoster: this.h.roster.entries, newRoster: w.roster }),
    };
    const feed = (await chatsEverCopied(this.h.dir)) ? ((await readFeedBase(this.h.dir)) ?? (cur.setId as Buffer)) : null;
    await this.#sw.prepare(cur, mat, feed, null);
    await this.h.quiesce();
    await this.#sw.commit();
    await this.h.restartLive();
    this.lastResult = 'merged';
    this.h.log('moved-to-new-set');
    return true;
  }

  // ---------------------------------------------------------------- the joining device's gateway into the old set
  private gwDirOf(setHex: string): string { return path.join(this.h.dir, 'sets', setHex); }
  private async loadGw(setHex: string): Promise<GatewayState | null> {
    const raw = await readFileIfExists(path.join(this.gwDirOf(setHex), 'gateway.json'));
    if (!raw) return null;
    try { return JSON.parse(raw.toString('utf8')) as GatewayState; } catch (cause) { reportFailure({ what: 'read the state of a gateway into an old device set (it is not started)', cause, where: 'mesh.join' }); return null; }
  }
  /** Start the gateway of every old set this device still owes an answer to (at every start and after a switch). */
  async startGateways(): Promise<void> {
    const root = path.join(this.h.dir, 'sets');
    let names: string[] = [];
    try { names = await fs.promises.readdir(root); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    for (const setHex of names) {
      if (this.#gateways.has(setHex)) continue;
      const st = await this.loadGw(setHex);
      if (st?.ended) this.#ended.set(setHex, st.ended);
      if (!st || st.done) continue;
      const ud = path.join(this.gwDirOf(setHex), 'ud');
      if (!(await readFileIfExists(path.join(ud, 'mesh', 'keys.bin'))) || !(await readFileIfExists(path.join(ud, 'mesh', 'roster.log')))) continue;
      const gw = await this.h.startGateway(ud);
      if (!gw) continue;
      this.#gateways.set(setHex, gw);
      this.h.log('gateway-started');
      this.bgTick(setHex);
    }
    this.armGatewayCheck();
  }
  /** A gateway that is refused by the relay never sees a roster change, so every gateway is looked at now and then (also what notices the 400 days). */
  private armGatewayCheck(): void {
    if (this.#gwTimer || this.#gateways.size === 0) return;
    this.#gwTimer = true;
    this.h.later(() => { this.#gwTimer = false; for (const k of this.#gateways.keys()) this.bgTick(k); this.armGatewayCheck(); }, 15_000);
  }
  /** The gateway's roster changed (or it just started): look at the answers. */
  bgTick(setHex: string): void {
    void this.serial(() => this.gatewayTick(setHex)).catch((cause) => reportFailure({ what: 'answer a device of the old set that said yes (it is looked at again at the next change)', cause, where: 'mesh.join' }));
  }
  /** Called by the service when a gateway's roster changed. */
  gatewayChanged(setHex: string): void { this.bgTick(setHex); }
  gatewayHexes(): string[] { return [...this.#gateways.keys()]; }
  private async gatewayTick(setHex: string): Promise<void> {
    const gw = this.#gateways.get(setHex);
    const st = await this.loadGw(setHex);
    const to = this.h.setId();
    if (!gw || !st || st.done || !to) return;
    const v = gw.roster.verified as RosterVerifier | null;
    if (!v) return;
    // WHY it ends (re-review findings 4 and 5): the old set turned this device away (it was removed there: nothing it signs there counts and the relay refuses it for good), or the design's 400 days passed.
    // Either way the companions that never got a welcome are told by the existing left-in-old-set notice (they notice the removal, or the age of the entry, themselves).
    const end = (why: 'removed-from-old-set' | 'expired'): Promise<void> => this.endGateway(setHex, gw, st, why);
    if (gw.refused() || gw.roster.isRemoved(this.h.identity().deviceId)) return end('removed-from-old-set');
    if (this.h.now() - st.at > GATEWAY_MS) return end('expired');
    
    const me = this.h.identity();
    let changed = false;
    for (const e of gw.roster.entries) {
      if (e.kind !== 'moved-accept' && e.kind !== 'moved-decline') continue;
      const dev = toHex(e.device);
      if (!st.listed.includes(dev) || st.welcomed.includes(dev) || st.declined.includes(dev)) continue;
      const f = v.facts.get(toHex(e.id));
      let body: { moved?: Uint8Array; to?: Uint8Array };
      try { body = asMap(e.body, 'answer') as never; } catch { continue; }
      if (!f || f.void || !body.moved || toHex(Buffer.from(body.moved)) !== st.moved || !body.to || toHex(Buffer.from(body.to)) !== toHex(to)) continue;
      if (e.kind === 'moved-decline') { st.declined.push(dev); changed = true; continue; }
      // WHY checked in the OLD set's roster as it is NOW (security review finding 4/7): a device removed there is not brought; the removal is applied before anything is sealed
      const rd = v.devices.get(dev);
      if (!rd || v.removed.has(dev)) { st.declined.push(dev); changed = true; continue; }
      const admitted = await this.h.admitCompanion(rd);
      const body2 = welcomeBody({ me, to, accept: e.id, roster: admitted.roster, companion: rd, secrets: admitted.secrets, stmts: admitted.stmts });
      await gw.signAndPublish('moved-welcome', body2);
      st.welcomed.push(dev); changed = true;
    }
    if (st.listed.every((i) => st.welcomed.includes(i) || st.declined.includes(i) || v.removed.has(i))) st.done = true;
    if (changed || st.done) await writeFileDurable(path.join(this.gwDirOf(setHex), 'gateway.json'), Buffer.from(JSON.stringify(st)), 0o600);
    if (st.done) { this.#gateways.delete(setHex); await gw.stop(); this.h.log('gateway-done'); }
  }
  private async endGateway(setHex: string, gw: Gateway, st: GatewayState, why: 'removed-from-old-set' | 'expired'): Promise<void> {
    st.done = true; st.ended = why;
    await writeFileDurable(path.join(this.gwDirOf(setHex), 'gateway.json'), Buffer.from(JSON.stringify(st)), 0o600);
    this.#gateways.delete(setHex);
    this.#ended.set(setHex, why);
    await gw.stop();
    this.h.log('gateway-ended', { why });
  }
  /** Old sets whose gateway ended before every companion answered, with why (status data). */
  gatewayEnded(): string[] { return [...this.#ended.values()]; }
  async stopGateways(): Promise<void> {
    const all = [...this.#gateways.values()];
    this.#gateways.clear();
    for (const g of all) await g.stop().catch((cause) => reportFailure({ what: 'stop a gateway into an old device set', cause, where: 'mesh.join' }));
  }

  // ---------------------------------------------------------------- after the switch
  /** Removals this device signed in its old set are signed again in the new one (see removalsToReissue). Safe to call at every start. */
  async reissueRemovals(): Promise<void> {
    const file = path.join(this.h.dir, 'reissue-removals.json');
    const raw = await readFileIfExists(file);
    if (!raw) return;
    let list: string[] = [];
    try { list = (JSON.parse(raw.toString('utf8')) as unknown[]).filter((x): x is string => typeof x === 'string' && /^[0-9a-f]{32}$/.test(x)); }
    catch (cause) { reportFailure({ what: 'read the list of removals to repeat in the new device set (they are dropped; remove those devices again by hand if needed)', cause, where: 'mesh.join' }); }
    for (const t of list) {
      try { if (this.h.roster.activeDevices().some((d) => toHex(d.deviceId) === t)) await this.h.removeDevice(t); }
      catch (cause) { reportFailure({ what: 'repeat a device removal in the new device set', cause, where: 'mesh.join' }); }
    }
    await fs.promises.rm(file, { force: true });
  }
}

