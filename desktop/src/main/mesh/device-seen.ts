// When this device last heard each other device, and which 30-day offers it has already made (design 2.4 "Unseen for 30 days").
//
// WHY its own small file: the Devices screen shows "Last on 2 days ago" on a row, and the one-time "not seen for 30 days, remove it?"
// offer needs the same fact, so both read it from here. It lives in the mesh folder, which exists only when the Mesh is switched on,
// so a user with the switch off gets no file from this.
// WHY a map saved in one small file and not a log: it is a few dozen numbers at most (one per device); losing the last minute of
// updates on a kill is harmless (a device would look a minute less recent), so writes are grouped, not one per sighting.
import path from 'path';
import { readFileIfExists, writeFileDurable } from './fs-durable';
import { reportFailure } from '../report-failure';

/** The most often the file is rewritten for sightings alone. */
const SAVE_EVERY_MS = 60_000;

export class DeviceSeen {
  readonly #file: string;
  readonly #at = new Map<string, number>();
  readonly #offered = new Set<string>();
  #dirty = false;
  #lastSave = 0;
  #saving: Promise<void> = Promise.resolve();
  constructor(dir: string, private readonly now: () => number = Date.now) {
    this.#file = path.join(dir, 'devices-seen.json');
  }
  /** Read the file. A damaged one is reported and treated as empty (a device then looks "not heard yet", never wrongly stale: see staleSince). */
  async load(): Promise<void> {
    const raw = await readFileIfExists(this.#file);
    if (!raw) return;
    try {
      const j = JSON.parse(raw.toString('utf8')) as { seen?: Record<string, unknown>; offered?: unknown[] };
      for (const [k, v] of Object.entries(j.seen ?? {})) if (/^[0-9a-f]{32}$/.test(k) && typeof v === 'number' && Number.isFinite(v)) this.#at.set(k, v);
      for (const o of j.offered ?? []) if (typeof o === 'string' && /^[0-9a-f]{32}$/.test(o)) this.#offered.add(o);
    } catch (cause) { reportFailure({ what: 'read when each device was last seen (every device is treated as not seen yet)', cause, where: 'mesh.devices' }); }
  }
  /** This device just heard `dev` (it is, or was a moment ago, on). */
  note(dev: string, at: number = this.now()): void {
    if (!/^[0-9a-f]{32}$/.test(dev)) return;
    if ((this.#at.get(dev) ?? 0) >= at) return;
    this.#at.set(dev, at);
    this.#dirty = true;
    if (at - this.#lastSave >= SAVE_EVERY_MS) void this.flush().catch((cause) => reportFailure({ what: 'save when each device was last seen (it is saved again at the next sighting)', cause, where: 'mesh.devices' }));
  }
  get(dev: string): number | null { return this.#at.get(dev) ?? null; }
  /** The one-time offer for this device has been answered. */
  wasOffered(dev: string): boolean { return this.#offered.has(dev); }
  async markOffered(dev: string): Promise<void> { this.#offered.add(dev); this.#dirty = true; await this.flush(); }
  /** Write now (also at stop). Saves are queued so two never interleave. */
  flush(): Promise<void> {
    this.#saving = this.#saving.then(async () => {
      if (!this.#dirty) return;
      this.#dirty = false;
      this.#lastSave = this.now();
      await writeFileDurable(this.#file, Buffer.from(JSON.stringify({ seen: Object.fromEntries(this.#at), offered: [...this.#offered] })), 0o600);
    });
    return this.#saving;
  }
}
