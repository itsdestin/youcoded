// The set's signed device list (design 5.1 "Roster", S2 "fsynced before any acknowledgement"). It is kept inside the one group file
// (keystore.ts), so it can never belong to another set than the secrets beside it.
//
// GUARANTEES
//  * append() resolves only after the entry is on disk. An acknowledged entry survives a kill.
//  * Every entry is verified (crypto RosterVerifier.prepare) BEFORE it is written, and the whole list again on load.
//  * Single writer: changes are queued, so two callers cannot interleave.
import { toHex, type Bytes } from './crypto/bytes';
import { MeshCryptoError } from './crypto/errors';
import { deviceIdFor } from './crypto/identity';
import { rosterView } from './control/roster-view';
import type { DecideRoster } from './control/decide';
import { RosterVerifier, verifyRosterLog, encodeEntry, parseEntry, rosterHeads, MAX_ROSTER_ENTRIES, type SignedEntry, type VerifiedRoster, type RosterDevice } from './crypto/roster';
import type { MeshKeys, MeshKeyStore } from './keystore';

class MeshRosterCorrupt extends Error {
  constructor(readonly why: 'log-invalid') {
    super(`mesh roster log: ${why}`);
    this.name = 'MeshRosterCorrupt';
  }
}
export type AppendResult = 'appended' | 'duplicate';

/** An entry refused because of HOW FAST one DELIVERING member is handing them over (never because of whose name is on the entry:
 *  review N2). Only entries whose signature has already verified are counted, so unsigned junk can never use up anyone's allowance. */
export class MeshRosterRejected extends Error {
  constructor(readonly why: 'rate' | 'flagged', readonly signer: string) {
    super(`mesh roster entry rejected: ${why}`);
    this.name = 'MeshRosterRejected';
  }
}
/** New, signature-checked entries one delivering member may hand over per rolling hour. An honest catch-up is far below this (a device
 *  writes a handful of entries a year); a hostile member is bounded by its own per-device quota of 512 anyway. */
export const REMOTE_OWN_ENTRIES_PER_HOUR = 120;
const HOUR_MS = 3_600_000;
// WHY there is no time window: whether a removal counts is decided by the verifier alone (crypto/roster.ts, removals only add up), a pure function of the
// entries, so every device ends with the same answer whatever the delivery order.

export class RosterStore {
  #entries: SignedEntry[] = [];
  #v: RosterVerifier | null = null;
  readonly #arrivals = new Map<string, number[]>();
  /** Delivering members judged to be flooding: what THEY hand over is not examined any more (entries come from others as before). In memory on purpose. */
  readonly flagged = new Set<string>();
  #ids = new Set<string>();
  readonly #byId = new Map<string, SignedEntry>();
  #queue: Promise<unknown> = Promise.resolve();
  #opened = false;
  /** `keys` null: keep everything in memory, touch no file (the convergence fuzz: it runs thousands of schedules). */
  constructor(private readonly keys: MeshKeyStore | null, private readonly now: () => number = Date.now) {
    this.#opened = keys === null;
  }

  /** Read and verify the list. Creates nothing when there is none. */
  async load(): Promise<void> {
    if (!this.keys) return;
    const stored = (await this.keys.load())?.roster ?? [];
    let entries: SignedEntry[];
    let v: RosterVerifier | null;
    try {
      entries = stored.map((b) => parseEntry(b));
      v = entries.length ? verifyRosterLog(entries) : null;
    } catch (e) {
      if (e instanceof MeshCryptoError) throw new MeshRosterCorrupt('log-invalid');
      throw e;
    }
    this.#hold(entries, v);
    this.#opened = true;
  }
  #hold(entries: SignedEntry[], v: RosterVerifier | null): void {
    this.#v = v;
    this.#entries = entries;
    this.#ids = new Set(entries.map((e) => toHex(e.id)));
    this.#byId.clear();
    for (const e of entries) this.#byId.set(toHex(e.id), e);
  }
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed write from blocking the queue */
    return p;
  }

  get entries(): readonly SignedEntry[] {
    return this.#entries;
  }
  get size(): number {
    return this.#entries.length;
  }
  get verified(): VerifiedRoster | null {
    return this.#v;
  }
  /** Entries that may still be added before the log is full (the screen can warn when this gets small). */
  get headroom(): number {
    return this.#v ? this.#v.headroom : MAX_ROSTER_ENTRIES;
  }
  countOf(deviceHex: string): number {
    return this.#v?.countOf(deviceHex) ?? 0;
  }
  has(id: Bytes): boolean {
    return this.#ids.has(toHex(id));
  }
  entryById(id: Bytes): SignedEntry | undefined {
    return this.#byId.get(toHex(id));
  }
  /** The `add` entry that introduced a device (the genesis entry for the creator), or undefined. */
  introductionOf(deviceId: Buffer): SignedEntry | undefined {
    const want = toHex(deviceId);
    for (const e of this.#entries) {
      if (e.kind !== 'add') continue;
      const k = (e.body as { signKey?: Uint8Array } | null)?.signKey;
      if (k && toHex(deviceIdFor(k)) === want) return e;
    }
    return undefined;
  }
  /** Devices (hex) that have signed an entry of their own: pairing completed. Active devices not in this set are "pending". */
  confirmedIds(): Set<string> {
    return new Set(this.#v?.confirmed ?? []);
  }
  /** Effective removal entries (hex ids) of a device. */
  removalIdsOf(deviceHex: string): string[] {
    return this.#v?.removalsOf(deviceHex) ?? [];
  }
  /** When a removed device was removed (the earliest removal in force, by the remover's clock); undefined otherwise. */
  removedAt(deviceId: Buffer): number | undefined {
    const ids = this.removalIdsOf(toHex(deviceId));
    if (!ids.length) return undefined;
    const want = new Set(ids);
    return this.#entries.reduce<number | undefined>((m, e) => (want.has(toHex(e.id)) && (m === undefined || e.at < m) ? e.at : m), undefined);
  }
  /** Devices named by some held `add` that are NOT members now: removed, or admitted by an entry that turned out void. WHY (review N3/N7): the
   *  shared secret is made for exactly this set, so a device whose admission is voided is shut out of the next secret just like a removed one. */
  excludedIds(): Set<string> {
    const out = new Set<string>();
    if (!this.#v) return out;
    const act = new Set(this.#v.active().map((d) => toHex(d.deviceId)));
    for (const id of this.#v.knownDeviceIds()) if (!act.has(id)) out.add(id);
    return out;
  }
  voidedIds(): Set<string> {
    return new Set(this.#v?.voided ?? []);
  }
  heads(): Buffer[] {
    return rosterHeads(this.#entries);
  }
  /** Super-host phase 2: the newest effective `super-host` statement ({ to: holder's hex id | null }), or undefined when nobody ever wrote one. */
  superHostEntry(): { to: string | null } | undefined { return this.#v?.superHostEntry(); }
  /** Largest believable signed time among held `super-host` statements (0 when none): a new statement is written above it so it wins by time. */
  latestRoleAt(nowMs: number): number { return this.#v?.latestRoleAt(nowMs) ?? 0; }
  /** Devices that were ever added and have not been removed by an entry in this log. */
  activeDevices(): RosterDevice[] {
    if (!this.#v) return [];
    return this.#v.active();
  }
  /** The roster as the host-change rules (control/decide.ts) read it: who was introduced, who was removed, and what each removal's cut-off said. Built from the verifier on every call, so it is always the current answer. */
  decideView(): DecideRoster {
    if (!this.#v) return { devices: () => [], isKnown: () => false, isRemoved: () => false };
    return rosterView(this.#v);
  }
  /** The name of any device an `add` we hold names, a REMOVED one included: history still says where a chat was. */
  nameOf(deviceHex: string): string | null { return this.#v?.devices.get(deviceHex)?.name ?? null; }
  removedIds(): Set<string> {
    return new Set(this.#v?.removed ?? []);
  }
  /**
   * The signing key frames from `deviceId` are checked against, or undefined when the device is unknown OR removed.
   * WHY removed counts as unknown (conservative): the cut-off rule (what a removed device signed before it knew) is
   * the decide layer's and does not exist yet; refusing everything from a removed device is the safe reading.
   * (Constant time: the verifier keeps the removed set, it is no longer rebuilt from the whole log per frame.)
   */
  signKeyFor(deviceId: Buffer): Buffer | undefined {
    const id = toHex(deviceId);
    if (!this.#v || this.#v.removed.has(id)) return undefined;
    return this.#v.devices.get(id)?.signKey;
  }
  /** The signing key of any device an `add` we hold names: a member, a REMOVED one, or one whose admission is void. WHY (convergence, mutual removal): a roster entry is signed on its own,
   *  so a frame from a removed device may still carry entries other members need (the other half of a mutual removal); what it must not
   *  carry is anything else, which DeviceCore.onMessage and the service enforce. */
  knownSignKeyFor(deviceId: Buffer): Buffer | undefined {
    // ANY held `add` gives a key, even one whose admission turned out void: the entries such a device signs are verifiable, and refusing to
    // hear them would leave two devices holding different sets for good (one holds entries the other will never be told).
    return this.#v?.keyFor(toHex(deviceId));
  }
  /** True when this device is on the roster but has been removed. */
  isRemoved(deviceId: Buffer): boolean {
    return this.#v?.removed.has(toHex(deviceId)) ?? false;
  }

  /**
   * Verify then durably append. Throws MeshCryptoError (bad-roster / bad-entry) for an entry that does not fit
   * the list; nothing is written in that case. Resolves 'duplicate' for an entry already held (idempotent).
   * `tellRelay`: the same save records that the relay is owed this entry, so one is never on disk without the other.
   */
  append(entry: SignedEntry, opts: { remote?: boolean; from?: string; tellRelay?: boolean } = {}): Promise<AppendResult> {
    return this.serial(async () => {
      if (!this.#opened) throw new Error('RosterStore.load() must run first');
      if (this.#ids.has(toHex(entry.id))) return 'duplicate';
      // prepare() checks one entry (its signature against the key of an `add` we hold, its place in the log); commit() adds it to the set
      // after it is on disk, so memory never gets ahead of the file. A throw leaves both untouched.
      const v = this.#v ?? new RosterVerifier();
      const commit = v.prepare(entry);
      // WHY here, after the signature checked (review N2): the allowance belongs to the member that DELIVERED the entry and is spent only by
      // entries that are really signed by a member, so junk naming someone else's id costs that someone nothing.
      if (opts.remote && opts.from) this.chargeDeliverer(opts.from, entry);
      const bytes = encodeEntry(entry);
      const take = (): void => {
        commit();
        this.#v = v;
        this.#entries = [...this.#entries, entry];
        this.#ids.add(toHex(entry.id));
        this.#byId.set(toHex(entry.id), entry);
      };
      // WHY taken inside the save: the relay queue must never show an id whose entry this list does not yet answer for
      if (!this.keys) take();
      else await this.keys.update((k) => {
        k.roster.push(bytes);
        if (opts.tellRelay) k.relay.pending.push(toHex(entry.id));
      }, take);
      return 'appended';
    });
  }

  /** Replace the whole list (joining or leaving a set) and, in the SAME save, whatever else of the group state changes with it. */
  switchTo(entries: SignedEntry[], alongside: (k: MeshKeys) => void): Promise<void> {
    return this.serial(async () => {
      const v = entries.length ? verifyRosterLog(entries) : null;
      const bytes = entries.map((e) => encodeEntry(e));
      await this.keys?.update((k) => { k.roster = bytes; alongside(k); });
      this.#hold([...entries], v);
      this.#opened = true;
    });
  }

  /** WHY (third review, finding 5): the allowance used to be spent by every entry a member handed over, relayed ones included, and the flag it set
   *  was never cleared, so one honest catch-up of 600 entries made a device permanently deaf to the member that helped (until restart).
   *  Now: (1) only entries the deliverer SIGNED ITSELF are counted (an entry relayed from someone else is bounded by its own signer's quota, charged to
   *  that signer); (2) a removal is never refused for rate; (3) the allowance is a rolling hour: a refused entry is not counted, so once the hour
   *  passes the member is heard again and nothing needs a restart. */
  private chargeDeliverer(from: string, entry: SignedEntry): void {
    if (entry.kind === 'remove' || toHex(entry.device) !== from) return;
    const t = this.now();
    const list = (this.#arrivals.get(from) ?? []).filter((x) => t - x < HOUR_MS);
    this.#arrivals.set(from, list);
    if (list.length >= REMOTE_OWN_ENTRIES_PER_HOUR) {
      this.flagged.add(from);
      throw new MeshRosterRejected('rate', from);
    }
    this.flagged.delete(from);
    list.push(t);
  }
}
