// When this device last heard each other device, when it FIRST saw each one listed, which 30-day offers it has already made, and when this
// device itself was last running (design 2.4 "Unseen for 30 days").
//
// WHY its own small file: the Devices screen shows "Last on 2 days ago" on a row, and the one-time "not seen for 30 days, remove it?"
// offer needs the same facts, so both read them from here. It lives in the mesh folder, which exists only when the Mesh is switched on,
// so a user with the switch off gets no file from this.
// WHY a map saved in one small file and not a log: it is a few dozen numbers at most (one per device); losing the last minute of
// updates on a kill is harmless (a device would look a minute less recent), so writes are grouped, not one per sighting.
// WHY every number is clamped to "now" (review F4): a clock that was too far ahead for one moment must not freeze a device's "last heard" in
// the future, and a damaged or hand-edited file must not either.
import path from 'path';
import { readFileIfExists, writeFileDurable } from './fs-durable';
import { reportFailure } from '../report-failure';

/** The most often the file is rewritten for sightings alone. */
const SAVE_EVERY_MS = 60_000;
const ID = /^[0-9a-f]{32}$/;

export class DeviceSeen {
  readonly #file: string;
  readonly #at = new Map<string, number>();
  readonly #first = new Map<string, number>();
  readonly #offered = new Set<string>();
  #ownUp: number | null = null;
  #longGap = false;
  #dirty = false;
  #lastSave = 0;
  #saving: Promise<void> = Promise.resolve();
  constructor(dir: string, private readonly now: () => number = Date.now) {
    this.#file = path.join(dir, 'devices-seen.json');
  }
  /** Read the file. A damaged one is reported and treated as empty (a device then looks "not heard yet", never wrongly stale: see devices-ui staleOffer). */
  async load(): Promise<void> {
    const raw = await readFileIfExists(this.#file);
    if (!raw) return;
    const now = this.now();
    try {
      const j = JSON.parse(raw.toString('utf8')) as { seen?: Record<string, unknown>; first?: Record<string, unknown>; offered?: unknown[]; ownUp?: unknown; longGap?: unknown };
      for (const [k, v] of Object.entries(j.seen ?? {})) if (ID.test(k) && typeof v === 'number' && Number.isFinite(v)) this.#at.set(k, Math.min(v, now));
      for (const [k, v] of Object.entries(j.first ?? {})) if (ID.test(k) && typeof v === 'number' && Number.isFinite(v)) this.#first.set(k, Math.min(v, now));
      for (const o of j.offered ?? []) if (typeof o === 'string' && ID.test(o)) this.#offered.add(o);
      if (typeof j.ownUp === 'number' && Number.isFinite(j.ownUp)) this.#ownUp = j.ownUp;
      this.#longGap = j.longGap === true;
    } catch (cause) { reportFailure({ what: 'read when each device was last seen (every device is treated as not seen yet)', cause, where: 'mesh.devices' }); }
  }
  /** Forget every device that is not a member now (a removed device, or an id nobody ever listed). Run after the roster is loaded. */
  prune(members: ReadonlySet<string>): void {
    for (const m of [this.#at, this.#first]) for (const k of [...m.keys()]) if (!members.has(k)) { m.delete(k); this.#dirty = true; }
    for (const k of [...this.#offered]) if (!members.has(k)) { this.#offered.delete(k); this.#dirty = true; }
  }
  /** This device just heard `dev` (it is, or was a moment ago, on). A sighting is never later than this device's own "now". */
  note(dev: string, at: number = this.now()): void {
    if (!ID.test(dev)) return;
    if (this.#longGap) { this.#longGap = false; this.#dirty = true; }
    const t = Math.min(at, this.now());
    if ((this.#at.get(dev) ?? 0) >= t) return;
    this.#at.set(dev, t);
    this.#dirty = true;
    if (t - this.#lastSave >= SAVE_EVERY_MS) void this.flush().catch((cause) => reportFailure({ what: 'save when each device was last seen (it is saved again at the next sighting)', cause, where: 'mesh.devices' }));
  }
  get(dev: string): number | null { return this.#at.get(dev) ?? null; }
  /** When THIS device first saw `dev` listed. WHY: another device writes the date of its own "add" entry, so staleness counts from the later of that date and this (review F6). */
  firstSeen(dev: string): number {
    const had = this.#first.get(dev);
    if (had !== undefined) return had;
    const t = this.now();
    if (ID.test(dev)) { this.#first.set(dev, t); this.#dirty = true; }
    return t;
  }
  /** When this device last ran (null = never recorded). */
  get ownUp(): number | null { return this.#ownUp; }
  /** THIS device was away from the relay for longer than `keepsMs`, and has heard no other device since. WHY remembered: hearing nobody for that long is also what a device sees that stayed on while every other one was off. */
  get longGap(): boolean { return this.#longGap; }
  /** This device just reached the relay. Call it BEFORE noting who else is on. */
  reachedRelay(keepsMs: number): void {
    const t = this.now();
    if (this.#ownUp !== null) {
      if (t - this.#ownUp > keepsMs) this.#longGap = true;
      else if (t < this.#ownUp - 3600_000) this.#longGap = false; // the clock went back: the gap was a wrong clock
    }
    this.#ownUp = t; this.#dirty = true;
  }
  /** The one-time offer for this device has been answered. */
  wasOffered(dev: string): boolean { return this.#offered.has(dev); }
  async markOffered(dev: string): Promise<void> { if (!ID.test(dev)) return; this.#offered.add(dev); this.#dirty = true; await this.flush(); }
  /** Write now (also at stop). Saves are queued so two never interleave. A failed save does not stop later ones: it puts the "unsaved" mark back and the next save tries again (review F7). */
  flush(): Promise<void> {
    const step = async (): Promise<void> => {
      if (!this.#dirty) return;
      this.#dirty = false;
      this.#lastSave = this.now();
      try {
        await writeFileDurable(this.#file, Buffer.from(JSON.stringify({ seen: Object.fromEntries(this.#at), first: Object.fromEntries(this.#first), offered: [...this.#offered], ownUp: this.#ownUp, longGap: this.#longGap })), 0o600);
      } catch (e) { this.#dirty = true; throw e; }
    };
    const run = this.#saving.then(step);
    this.#saving = run.catch(() => undefined /* benign: the caller below gets this failure; the chain only has to stay usable for the next save */);
    return run;
  }
}
