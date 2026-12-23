// The service-side half of joining two device sets: what the joining device does when its welcome arrives, what a device of its old set does when it finds the `moved` note, and what a restart finishes.
// The rules, the roster entries and the durable switch are in join-sets.ts.
//
// WHY nothing is asked on the other devices (owner's decision 2026-12-22: "pairing two sets of devices should pair all devices in both sets. it shouldn't lose devices randomly"): the person compared
// the number on the two devices in their hands, every paired device is fully trusted, and a device that is off finds the note waiting when it is back.
import { toHex } from './crypto/bytes';
import type { CborValue } from './crypto/cbor';
import { asMap } from './crypto/cbor';
import type { DeviceIdentity } from './crypto/identity';
import { parseEntry, seenForNextEntry, type RosterVerifier, type SignedEntry } from './crypto/roster';
import type { PairingSuccess } from './crypto/pairing';
import { carryOver, chatsEverCopied, JoinRefused, makeMovedEntry, movedBody, readFeedBase, readNote, SetSwitch, type Carried, type MoveNote, type SwitchStep } from './join-sets';
import type { MeshKeyStore, SecretSealer } from './keystore';
import type { RosterStore } from './roster-store';
import { readFileIfExists, writeFileDurable } from './fs-durable';
import { reportFailure } from '../report-failure';
import path from 'path';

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
  /** True when everything the CURRENT set's members have written to the device list has just been read. */
  caughtUp(): Promise<boolean>;
  /** Stop everything of the current set so nothing writes the old set's secrets while the key file is replaced. Called right before the commit. */
  quiesce(): Promise<void>;
  /** Stop everything that belongs to the current set and start again on the files now in place. */
  restartLive(): Promise<void>;
  /** A timer that does not keep the process alive. */
  later(fn: () => void, ms: number): void;
  crash?: (step: SwitchStep) => void;
}

/** This device followed a note (or a genuine note did not reach it): who wrote it and which set it points at. Data only. */
export interface MoveFact { by: string; toSet: string }

/** How many list entries go in one frame when the old set is handed the whole list ahead of the note. */
const PUBLISH_CHUNK = 20;

export class JoinFlow {
  readonly #sw: SetSwitch;
  #busy: Promise<unknown> = Promise.resolve();
  #left: MoveFact | null = null;
  /** Test visibility: how a switch ended last. */
  lastResult: 'none' | 'merged' = 'none';
  constructor(private readonly h: JoinHost) {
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
  /** AFTER the service is live: a prepared switch (the move is decided, the note not yet delivered) is finished. */
  resumePrepared(): Promise<void> {
    return this.serial(async () => {
      if ((await this.#sw.state()) !== 'prepared') return;
      try { await this.deliverAndCommit(); }
      catch (e) { this.armRetry(e); throw e; }
    });
  }
  // WHY it retries by itself (a kill is finished by the restart, a FAILURE has no restart): a move that fails after it was prepared leaves a "prepared" folder that maybeMove skips and perhaps a
  // service that is already stopped, so nothing would ever run again. Each try first does what a restart does: finish a committed switch, remove an unfinished preparation, deliver and commit a
  // prepared one, go live on new keys the service has not yet picked up, and otherwise look at the note again.
  #retrying = false;
  private armRetry(cause: unknown): void {
    reportFailure({ what: 'finish joining two device sets (it is tried again in a few seconds and after a restart)', cause, where: 'mesh.join' });
    if (this.#retrying) return;
    this.#retrying = true;
    this.h.later(() => {
      this.#retrying = false;
      void this.serial(() => this.recover()).then((merged) => (merged ? undefined : this.maybeMove().then(() => undefined))).catch((e) => this.armRetry(e));
    }, 3000);
  }
  private async recover(): Promise<boolean> {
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

  // ---------------------------------------------------------------- the move, for the joining device and for a follower
  /** Make the move durable: what this device writes into the new set, the note for the devices still in the old one (`to`), and the new set's files. The device is unchanged until the commit. */
  private async prepare(carried: Carried, set: { toSetId: Buffer; secrets: Map<number, Buffer>; stmts: Map<number, Buffer> }, to: ReturnType<typeof carryOver>['added']): Promise<void> {
    const me = this.h.identity();
    await this.h.persist();
    const cur = (await this.h.keys.load()) as NonNullable<Awaited<ReturnType<MeshKeyStore['load']>>>;
    const note = to.length > 0 ? makeMovedEntry(me, movedBody({ me, to: set.toSetId, roster: carried.roster, devices: to, secrets: set.secrets, stmts: set.stmts }), seenForNextEntry(this.h.roster.entries, me.deviceId), this.h.now()) : null;
    // WHY the version-id base is saved before anything else: once the set id changes, chats copied from now on must still get ids from the one they had
    const feed = (await chatsEverCopied(this.h.dir)) ? ((await readFeedBase(this.h.dir)) ?? (cur.setId as Buffer)) : null;
    await this.#sw.prepare(cur, { setId: set.toSetId, secrets: set.secrets, stmts: set.stmts, roster: carried.roster, tellRelay: carried.tellRelay }, feed, note);
  }
  private async deliverAndCommit(): Promise<void> {
    const raw = await readFileIfExists(path.join(this.h.dir, 'next', 'moved.bin'));
    if (raw) {
      const note = parseEntry(raw);
      if (!this.h.roster.has(note.id)) await this.h.roster.append(note); // durable in the old log first
      // WHY the whole old list goes ahead of the note, and why this waits for the relay to HOLD it: this device leaves the old set next, and a device that is off must find everything it needs waiting
      const all = [...this.h.roster.entries];
      for (let i = 0; i < all.length; i += PUBLISH_CHUNK) await this.h.publish(all.slice(i, i + PUBLISH_CHUNK));
    }
    await this.h.quiesce();
    await this.#sw.commit();
    await this.h.restartLive();
    this.lastResult = 'merged';
  }

  /**
   * The welcome of the surviving set arrived and both people agreed: decide the move, make it durable, deliver the note, commit.
   * Resolves `prepared` once the move is decided on this device (whatever happens next); `done` when committed. Throws JoinRefused before anything is written.
   */
  adoptWelcome(res: PairingSuccess): { prepared: Promise<void>; done: Promise<void> } {
    let doneResolve: () => void = () => undefined;
    let doneReject: (e: unknown) => void = () => undefined;
    const done = new Promise<void>((a, b) => { doneResolve = a; doneReject = b; });
    const prepared = this.serial(async () => {
      const me = this.h.identity();
      if ((await this.#sw.state()) === 'partial') await this.#sw.discard();
      if ((await this.#sw.state()) !== 'none') throw new JoinRefused('not-in-set', 'a join is already waiting to finish');
      if (this.h.roster.isRemoved(me.deviceId)) throw new JoinRefused('removed-device');
      const carried = carryOver({ me, old: this.h.roster.entries, into: res.roster, now: this.h.now() });
      const old = (this.h.roster.verified as RosterVerifier).active().filter((d) => !d.deviceId.equals(me.deviceId));
      await this.prepare(carried, { toSetId: res.setId, secrets: res.secrets, stmts: res.stmts }, old);
      this.h.log('join-prepared', { others: old.length });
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

  /** Set when a genuine note did not reach this device (nobody who followed it knew of this one): pair it again. */
  leftBehind(): MoveFact | null { return this.#left; }
  /** Notes in this set's list whose writer has since been removed: the devices named in one may have followed it before they heard. Data only. */
  removedInviters(): Array<{ by: string; listed: string[] }> {
    const v = this.h.roster.verified as RosterVerifier | null;
    if (!v) return [];
    return this.h.roster.entries.filter((e) => e.kind === 'moved' && v.removed.has(toHex(e.device))).map((e) => {
      let listed: string[] = [];
      try { listed = Object.keys(asMap((asMap(e.body, 'moved body') as { secrets: CborValue }).secrets, 'secrets')); } catch { /* benign: a note whose body does not read names nobody */ }
      return { by: toHex(e.device), listed: listed.filter((d) => v.devices.has(d) && !v.removed.has(d)) };
    }).filter((x) => x.listed.length > 0);
  }
  /** Look at this set's list for a note that moves this device. Returns true when it switched. */
  maybeMove(): Promise<boolean> {
    return this.serial(async () => {
      if (!this.h.roster.entries.some((e) => e.kind === 'moved')) { this.#left = null; return false; }
      // WHY: a preparation left unfinished by a failure in THIS run (nothing is mid-way: steps run one at a time) is cleared so the note can be tried again
      if ((await this.#sw.state()) === 'partial') await this.#sw.discard();
      if ((await this.#sw.state()) !== 'none') return false;
      // WHY everything is read first: a removal of the note's writer that is already waiting must be seen before this device goes anywhere on its word
      if (!(await this.h.caughtUp())) return false;
      const v = this.h.roster.verified as RosterVerifier | null;
      if (!v) return false;
      const me = this.h.identity();
      let go: { note: MoveNote; id: string; by: string } | null = null;
      let missed: MoveFact | null = null;
      for (const e of this.h.roster.entries) {
        const note = e.kind === 'moved' ? readNote({ entry: e, me, v }) : null;
        if (!note) continue;
        if (note === 'missed') { missed = { by: toHex(e.device), toSet: toHex(asMap(e.body, 'moved body').to as Buffer) }; continue; }
        // WHY never back into a set this device has been in (its old list is kept under sets/): two notes could otherwise send devices to and fro for ever
        if (await readFileIfExists(path.join(this.h.dir, 'sets', toHex(note.toSetId), 'roster.log'))) continue;
        // two notes at once: every device picks the same one
        if (!go || toHex(e.id) < go.id) go = { note, id: toHex(e.id), by: toHex(e.device) };
      }
      this.#left = go ? null : missed;
      if (!go) return false;
      try {
        const carried = carryOver({ me, old: this.h.roster.entries, into: go.note.roster, now: this.h.now() });
        // PASS IT ON: a device of this set that the note's writer never knew of is added by this one, which then posts its own note for it
        await this.prepare(carried, go.note, carried.added);
        await writeFileDurable(path.join(this.h.dir, 'joined.json'), Buffer.from(JSON.stringify({ by: go.by, toSet: toHex(go.note.toSetId) })), 0o600);
        await this.deliverAndCommit();
      } catch (e) {
        // (too many devices once both sets are counted: said as "left behind", so it is not silent)
        if (e instanceof JoinRefused) { this.h.log('move-refused', { why: e.why }); this.#left = { by: go.by, toSet: toHex(go.note.toSetId) }; return false; }
        this.armRetry(e); throw e;
      }
      this.h.log('moved-to-new-set');
      return true;
    });
  }
  /** Who moved this device into the set it is in now, or null (data only; the notice is the screen's). */
  async joined(): Promise<MoveFact | null> {
    const raw = await readFileIfExists(path.join(this.h.dir, 'joined.json'));
    if (!raw) return null;
    try { const j = JSON.parse(raw.toString('utf8')) as MoveFact; return typeof j.by === 'string' && j.toSet === toHex(this.h.setId() ?? Buffer.alloc(0)) ? j : null; }
    catch (cause) { reportFailure({ what: 'read who joined this device to its current set (it is not said)', cause, where: 'mesh.join' }); return null; }
  }
}
