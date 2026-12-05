// The service-side half of joining two device sets: what a joining device does when its welcome arrives, what a companion does when it finds a
// `moved` entry in its own roster, and what a restart finishes. The rules, the roster entries and the durable switch are in join-sets.ts.
import { toHex } from './crypto/bytes';
import type { DeviceIdentity } from './crypto/identity';
import { seenForNextEntry, type SignedEntry } from './crypto/roster';
import { asMap } from './crypto/cbor';
import type { PairingSuccess } from './crypto/pairing';
import { chatsEverCopied, JoinRefused, makeMovedEntry, movedBody, planJoin, readFeedBase, readMoved, removalsToReissue, SetSwitch, type JoinPlan, type MoveOffer, type SwitchMaterial, type SwitchStep } from './join-sets';
import type { MeshKeyStore, SecretSealer } from './keystore';
import { RosterStore } from './roster-store';
import { readFileIfExists } from './fs-durable';
import { reportFailure } from '../report-failure';
import fs from 'fs';
import path from 'path';

/** What the flow needs from the service (kept narrow so the service file changes little). */
export interface JoinHost {
  dir: string;
  sealer: SecretSealer;
  keys: MeshKeyStore;
  roster: RosterStore;
  identity(): DeviceIdentity;
  /** Every secret generation this device holds, with its signed statement when it has one. */
  held(): Map<number, { secret: Buffer; stmt: Buffer | null }>;
  now(): number;
  log(event: string, fields?: Record<string, string | number | boolean>): void;
  /** Make sure keys.bin holds every secret this device has been handed. */
  persist(): Promise<void>;
  /** Send roster entries to the CURRENT set's members and resolve once the relay (or carrier) holds them. Rejects when there is no connection to send on. */
  publish(entries: SignedEntry[]): Promise<void>;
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

/** A move a companion was invited to and has not answered (consent 'ask'). */
export interface PendingMove { from: string; fromName: string; devices: Array<{ id: string; name: string; platform: string }>; entry: string }

export class JoinFlow {
  readonly #sw: SetSwitch;
  #busy: Promise<unknown> = Promise.resolve();
  #pending: MoveOffer | null = null;
  #declined = new Set<string>();
  /** Test visibility: how a switch ended last. */
  lastResult: 'none' | 'merged' | 'refused' = 'none';
  constructor(private readonly h: JoinHost, private readonly o: { consent: 'auto' | 'ask' } = { consent: 'auto' }) {
    this.#sw = new SetSwitch({ dir: h.dir, sealer: h.sealer, keys: h.keys, now: () => h.now(), crash: h.crash });
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.#busy.then(fn, fn);
    this.#busy = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed step from blocking the next */
    return p;
  }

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
      if ((await this.#sw.state(null)) !== 'prepared') return;
      await this.deliverAndCommit();
    });
  }
  /** The `moved` entry for the prepared switch: the one already in the old log, or a fresh one (a kill between "prepared" and "written"). */
  private async movedEntry(): Promise<{ entry: SignedEntry | null; fresh: boolean }> {
    const nk = await this.#sw.preparedKeys();
    if (!nk || !nk.setId) return { entry: null, fresh: false };
    const to = nk.setId;
    const me = this.h.identity();
    const have = this.h.roster.entries.find((e) => e.kind === 'moved' && e.device.equals(me.deviceId) && Buffer.from((asMap(e.body, 'moved').to as Uint8Array)).equals(to));
    if (have) return { entry: have, fresh: false };
    const oldActive = this.h.roster.activeDevices();
    if (oldActive.length <= 1) return { entry: null, fresh: false };
    const nr = new RosterStore(path.join(this.h.dir, 'next'), () => this.h.now());
    await nr.load();
    const plan: JoinPlan = { toSetId: to, secrets: nk.secrets, stmts: nk.stmts ?? new Map(), roster: [...nr.entries], companions: [], legacy: [] };
    const e = makeMovedEntry(me, movedBody({ me, plan, oldActive }), seenForNextEntry(this.h.roster.entries, me.deviceId), this.h.now());
    return { entry: e, fresh: true };
  }
  private async deliverAndCommit(): Promise<void> {
    // a companion that was stopped between preparing and committing only has to commit (the joiner owes the news, not it)
    const { entry, fresh } = (await this.#sw.preparedRole()) === 'companion' ? { entry: null, fresh: false } : await this.movedEntry();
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
   * The welcome of the surviving set arrived and both people agreed: decide the merge, make it durable, deliver it to the companions, commit.
   * Resolves once PREPARED (the merge is then decided on this device, whatever happens next); `done` resolves when committed (or rejects when delivery keeps failing is NOT
   * a rejection: it is retried). Throws JoinRefused before anything is written.
   */
  adoptWelcome(res: PairingSuccess): { prepared: Promise<void>; done: Promise<void> } {
    let doneResolve: () => void = () => undefined;
    let doneReject: (e: unknown) => void = () => undefined;
    const done = new Promise<void>((a, b) => { doneResolve = a; doneReject = b; });
    const prepared = this.serial(async () => {
      const me = this.h.identity();
      if ((await this.#sw.state(null)) === 'partial') await this.#sw.discard();
      if ((await this.#sw.state(null)) !== 'none') throw new JoinRefused('not-in-set', 'a join is already waiting to finish');
      await this.h.persist();
      const cur = (await this.h.keys.load()) as NonNullable<Awaited<ReturnType<MeshKeyStore['load']>>>;
      if (this.h.roster.isRemoved(me.deviceId)) throw new JoinRefused('removed-device');
      const plan = planJoin({ me, oldRoster: this.h.roster.entries, welcomeRoster: res.roster, secrets: res.secrets, stmts: res.stmts, now: this.h.now() });
      const mine = plan.roster.filter((e) => e.device.equals(me.deviceId) && e.kind === 'add').map((e) => toHex(e.id));
      const mat: SwitchMaterial = {
        setId: plan.toSetId, secrets: plan.secrets, stmts: plan.stmts, roster: plan.roster, tellRelay: mine, role: 'joiner',
        reissue: removalsToReissue({ me, oldRoster: this.h.roster.entries, newRoster: plan.roster }),
      };
      // WHY the version-id base is saved before anything else: once the set id changes, chats copied from now on must still get ids from the one they had
      const feed = (await chatsEverCopied(this.h.dir)) ? ((await readFeedBase(this.h.dir)) ?? (cur.setId as Buffer)) : null;
      await this.#sw.prepare(cur, mat, feed);
      this.h.log('join-prepared', { companions: plan.companions.length });
    });
    // a failure to PREPARE reaches the caller through `prepared`; `done` must not also surface it as an unhandled rejection
    done.catch(() => undefined); /* benign: the same failure is thrown to the caller by `prepared` */
    prepared.then(() => {
      // delivery and commit run in the background: they wait for the relay when it is not reachable and are finished by resumePrepared() after a restart
      const attempt = (): void => {
        this.serial(() => this.deliverAndCommit()).then(doneResolve, (cause) => {
          reportFailure({ what: 'finish joining two device sets (it is tried again in a few seconds and after a restart)', cause, where: 'mesh.join' });
          this.h.later(attempt, 3000);
        });
      };
      attempt();
    }, doneReject);
    return { prepared, done };
  }

  // ---------------------------------------------------------------- a companion that finds the news
  /** The offer waiting for a person's answer (consent 'ask'), or null. */
  pendingMove(): PendingMove | null {
    const p = this.#pending;
    return p ? { from: toHex(p.from), fromName: p.fromName, devices: p.devices, entry: p.entry } : null;
  }
  /** Look for a `moved` entry of this device's set that invites this device. Returns true when this device switched (the caller stops using the old state). */
  maybeMove(): Promise<boolean> {
    return this.serial(async () => {
      const v = this.h.roster.verified;
      if (!v || this.h.roster.size === 0) return false;
      // WHY: a preparation left unfinished by a failure in THIS run (nothing is mid-way: steps run one at a time) is cleared so the move can be tried again
      if ((await this.#sw.state(null)) === 'partial') await this.#sw.discard();
      if ((await this.#sw.state(null)) !== 'none') return false;
      const me = this.h.identity();
      for (const e of this.h.roster.entries) {
        if (e.kind !== 'moved' || this.#declined.has(toHex(e.id))) continue;
        const offer = readMoved({ entry: e, me, v: v as never });
        if (!offer) continue;
        if (this.o.consent === 'ask') { this.#pending = offer; this.h.log('move-offered'); return false; }
        return this.follow(offer);
      }
      return false;
    });
  }
  /** The person's answer to a pending move. true follows it; false stays in the old set and remembers the refusal. */
  decideMove(approve: boolean): Promise<boolean> {
    return this.serial(async () => {
      const offer = this.#pending;
      if (!offer) return false;
      this.#pending = null;
      if (!approve) { this.#declined.add(offer.entry); return false; }
      return this.follow(offer);
    });
  }
  private async follow(offer: MoveOffer): Promise<boolean> {
    const me = this.h.identity();
    await this.h.persist();
    const cur = (await this.h.keys.load()) as NonNullable<Awaited<ReturnType<MeshKeyStore['load']>>>;
    const mat: SwitchMaterial = {
      setId: offer.toSetId, secrets: offer.secrets, stmts: offer.stmts, roster: offer.roster, tellRelay: [], role: 'companion',
      reissue: removalsToReissue({ me, oldRoster: this.h.roster.entries, newRoster: offer.roster }),
    };
    const feed = (await chatsEverCopied(this.h.dir)) ? ((await readFeedBase(this.h.dir)) ?? (cur.setId as Buffer)) : null;
    await this.#sw.prepare(cur, mat, feed);
    await this.h.quiesce();
    await this.#sw.commit();
    await this.h.restartLive();
    this.lastResult = 'merged';
    this.h.log('moved-to-new-set');
    return true;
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

