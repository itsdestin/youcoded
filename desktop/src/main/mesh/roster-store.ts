// Durable, append-only roster log (design 5.1 "Roster", S2 "fsynced before any acknowledgement").
//
// FILE: `<userData>/mesh/roster.log`, never inside a synced folder. A flat run of records:
//     u32 length | encoded signed entry | u32 check          (check = first 4 bytes of SHA-256(length || entry))
// WHY a check on each record: a power cut can leave the last record half written, or written with garbage
// bytes after the file grew. The check lets load tell "torn last record" (dropped and trimmed, the append was
// never acknowledged) from "damaged record in the middle" (history is gone: refuse, never silently shorten).
//
// GUARANTEES
//  * append() resolves only after the record is on disk (write + fdatasync). An acknowledged entry survives a kill.
//  * Every entry is verified incrementally (crypto RosterVerifier.prepare) BEFORE it is written, and the whole log is
//    verified again on load. A bad entry is never persisted.
//  * A kill at ANY byte of the last record leaves a log that loads clean (test: truncate at every offset).
//  * Single writer: appends are queued, so two callers cannot interleave records.
import fs from 'fs';
import path from 'path';
import { toHex, sha256, ctEqual, type Bytes } from './crypto/bytes';
import { MeshCryptoError } from './crypto/errors';
import { deviceIdFor } from './crypto/identity';
import { DEFAULT_ADOPTED_RULE, DEFAULT_MUTUAL_RULE, RosterVerifier, type AdoptedRule, type MutualRule, verifyRosterLog, encodeEntry, parseEntry, rosterHeads, type SignedEntry, type VerifiedRoster, type RosterDevice } from './crypto/roster';
import { ensureDir, readFileIfExists, syncDir } from './fs-durable';

export class MeshRosterCorrupt extends Error {
  constructor(readonly why: 'record-damaged' | 'log-invalid') {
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
/** How long after this device first learned of a removal it will still take the "other half" of a MUTUAL removal (white-hat review S1).
 *  WHY: A removes B and B removes A at the same moment, neither seeing the other. B's entry is then genuine, and it reaches us within moments of A's.
 *  But an entry a removed device signed with its OLD ancestry looks exactly the same however late it is handed over (nothing in it says when it was
 *  signed), so a stolen device could remove the device that removed it at any time. A genuine one arrives together with the removal; a late one is refused. */
export const MUTUAL_REMOVAL_WINDOW_MS = 10 * 60_000;

const MAX_RECORD = 1 << 20; // far above any entry; stops a damaged length field from allocating gigabytes
const checkOf = (len: Buffer, body: Buffer): Buffer => sha256(len, body).subarray(0, 4);
function frame(entry: SignedEntry): Buffer {
  const body = encodeEntry(entry);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  return Buffer.concat([len, body, checkOf(len, body)]);
}

export class RosterStore {
  readonly file: string;
  #entries: SignedEntry[] = [];
  #v: RosterVerifier | null = null;
  readonly #arrivals = new Map<string, number[]>();
  /** Delivering members judged to be flooding: what THEY hand over is not examined any more (entries come from others as before). In memory on purpose. */
  readonly flagged = new Set<string>();
  #ids = new Set<string>();
  readonly #byId = new Map<string, SignedEntry>();
  /** When THIS run first held each removal entry (hex id -> ms). Memory only: after a restart a removal's arrival time is unknown, which counts as long ago (strict). */
  readonly #removalHeldAt = new Map<string, number>();
  #queue: Promise<unknown> = Promise.resolve();
  #opened = false;
  /** Bytes of a torn last record trimmed at load (0 on a clean file). Diagnostic and test evidence only. */
  repairedTailBytes = 0;
  readonly #memory: boolean;
  /** `opts.memory`: keep everything in memory, touch no file (the convergence fuzz and nothing else: it runs thousands of schedules). */
  constructor(meshDir: string, private readonly now: () => number = Date.now, opts: { memory?: boolean; mutual?: MutualRule; adopted?: AdoptedRule } = {}) {
    this.file = path.join(meshDir, 'roster.log');
    this.#memory = opts.memory === true;
    this.#mutual = opts.mutual ?? DEFAULT_MUTUAL_RULE;
    this.#adopted = opts.adopted ?? DEFAULT_ADOPTED_RULE;
    if (this.#memory) this.#opened = true;
  }
  readonly #mutual: MutualRule;
  readonly #adopted: AdoptedRule;

  /** Read and verify the log. Creates nothing when the file is absent. Trims a torn last record. */
  async load(): Promise<void> {
    if (this.#memory) return;
    const raw = await readFileIfExists(this.file);
    const entries: SignedEntry[] = [];
    let good = 0;
    if (raw) {
      let pos = 0;
      while (pos < raw.length) {
        const rest = raw.length - pos;
        if (rest < 4) break; // torn inside the length
        const len = raw.subarray(pos, pos + 4);
        const n = len.readUInt32BE(0);
        const end = pos + 4 + n + 4;
        if (n === 0 || n > MAX_RECORD || end > raw.length) {
          // A length that runs past the end of the file is a torn tail ONLY if nothing valid follows it.
          // WHY (review finding 14): one flipped byte in the length of a MIDDLE record used to look like a torn tail and the rest of the
          // log, removals included, was silently truncated away. Now: if any intact record can be found after this point, the length is
          // damaged, history is at stake, and we refuse and leave the file exactly as it is.
          if (validRecordFollows(raw, pos + 1)) throw new MeshRosterCorrupt('record-damaged');
          break;
        }
        const body = raw.subarray(pos + 4, pos + 4 + n);
        const check = raw.subarray(pos + 4 + n, end);
        if (!ctEqual(check, checkOf(len, body))) {
          if (end === raw.length) break; // the final record, written with garbage: torn tail
          throw new MeshRosterCorrupt('record-damaged');
        }
        let e: SignedEntry;
        try {
          e = parseEntry(body);
        } catch {
          throw new MeshRosterCorrupt('record-damaged'); // passes its check yet is not an entry: not a torn write
        }
        entries.push(e);
        pos = end;
        good = pos;
      }
      this.repairedTailBytes = raw.length - good;
    }
    if (entries.length > 0) {
      try {
        this.#v = verifyRosterLog(entries, this.#mutual, this.#adopted);
      } catch (e) {
        if (e instanceof MeshCryptoError) throw new MeshRosterCorrupt('log-invalid');
        throw e;
      }
    }
    this.#entries = entries;
    this.#ids = new Set(entries.map((e) => toHex(e.id)));
    this.#byId.clear();
    for (const e of entries) this.#byId.set(toHex(e.id), e);
    if (raw && this.repairedTailBytes > 0) {
      // Trim the torn record so the next append does not land after garbage. Durable before we carry on.
      const h = await fs.promises.open(this.file, 'r+');
      try {
        await h.truncate(good);
        await h.sync();
      } finally {
        await h.close();
      }
    }
    this.#opened = true;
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
    return this.#v ? this.#v.headroom : 8192;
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
  /** Devices that were ever added and have not been removed by an entry in this log. */
  activeDevices(): RosterDevice[] {
    if (!this.#v) return [];
    return this.#v.active();
  }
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
   * the log; nothing is written in that case. Resolves 'duplicate' for an entry already held (idempotent).
   */
  append(entry: SignedEntry, opts: { remote?: boolean; from?: string } = {}): Promise<AppendResult> {
    const run = async (): Promise<AppendResult> => {
      if (!this.#opened) throw new Error('RosterStore.load() must run first');
      if (this.#ids.has(toHex(entry.id))) return 'duplicate';
      // prepare() checks one entry (its signature against the key of an `add` we hold, its place in the log); commit() adds it to the set
      // after the record is on disk, so memory never gets ahead of the file. A throw leaves both untouched.
      this.refuseLateMutualRemoval(entry);
      const v = this.#v ?? new RosterVerifier(this.#mutual, this.#adopted);
      const commit = v.prepare(entry);
      // WHY here, after the signature checked (review N2): the allowance belongs to the member that DELIVERED the entry and is spent only by
      // entries that are really signed by a member, so junk naming someone else's id costs that someone nothing.
      if (opts.remote && opts.from) this.chargeDeliverer(opts.from, entry);
      if (!this.#memory) {
        const bytes = frame(entry);
        await ensureDir(path.dirname(this.file));
        const fresh = this.#entries.length === 0 && !(await fs.promises.stat(this.file).then(() => true, () => false));
        // WHY O_NOFOLLOW (review 15): the log is opened for append and would otherwise follow a symlink planted in the profile.
        const h = await fs.promises.open(this.file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
        try {
          await h.write(bytes);
          await h.datasync(); // the acknowledgement below means "on disk"
        } finally {
          await h.close();
        }
        if (fresh) await syncDir(path.dirname(this.file)); // a brand-new file's directory entry must survive too
      }
      commit();
      if (entry.kind === 'remove') this.#removalHeldAt.set(toHex(entry.id), this.now());
      this.#v = v;
      this.#entries = [...this.#entries, entry];
      this.#ids.add(toHex(entry.id));
      this.#byId.set(toHex(entry.id), entry);
      return 'appended';
    };
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed write from blocking the queue */
    return p;
  }

  /** White-hat review S1. A `remove` signed by a device we already show as removed, aimed at the very device that removed it, is the one shape that can still
   *  count (the other half of a mutual removal). It is taken only when it arrives within MUTUAL_REMOVAL_WINDOW_MS of our learning that removal; later it is a
   *  removed device reaching back to throw out its remover, and it is refused loudly (counted by device-core as invalid-bad-entry). Anything else a removed
   *  signer writes is already void in the verifier and is not touched here. */
  private refuseLateMutualRemoval(entry: SignedEntry): void {
    if (entry.kind !== 'remove' || !this.#v) return;
    const signer = toHex(entry.device);
    if (!this.#v.removed.has(signer)) return;
    const target = toHex((entry.body as { target?: Uint8Array } | null)?.target ?? new Uint8Array());
    for (const rid of this.#v.removalsOf(signer)) {
      const rem = this.#byId.get(rid);
      if (!rem || toHex(rem.device) !== target) continue; // not the mutual shape: the verifier voids it anyway
      const heldAt = this.#removalHeldAt.get(rid);
      if (heldAt === undefined || this.now() - heldAt > MUTUAL_REMOVAL_WINDOW_MS) throw new MeshCryptoError('bad-entry', 'late-mutual-removal');
    }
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

/** Is there an intact record (length, a body that parses as an entry, matching check) anywhere in `raw` from `from` on? */
function validRecordFollows(raw: Buffer, from: number): boolean {
  for (let p = from; p + 8 < raw.length; p++) {
    const n = raw.readUInt32BE(p);
    if (n === 0 || n > MAX_RECORD || p + 8 + n > raw.length) continue;
    const len = raw.subarray(p, p + 4);
    const body = raw.subarray(p + 4, p + 4 + n);
    if (!ctEqual(raw.subarray(p + 4 + n, p + 8 + n), checkOf(len, body))) continue;
    try {
      parseEntry(body);
      return true;
    } catch { /* benign: bytes that do not parse as a record are a coincidence, not a record (the scan goes on) */ }
  }
  return false;
}
