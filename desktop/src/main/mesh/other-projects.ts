// The projects the person's other devices keep in step that are not on this one (owner, q9 Q-2: a project is listed everywhere and downloads to a device only when sync is turned on there).
// Turning one on is the chat-copy job, asked by the project's own name (`project:<id>`) instead of a chat's.
import path from 'path';
import { reportFailure } from '../report-failure';
import { readFileIfExists, writeFileDurable } from './fs-durable';
import type { ListedProject } from './files/fetch-wire';
import type { MeshOtherProject } from '../../shared/mesh-devices-types';
import { PROJECT_REF } from './super-host-projects';

export interface OtherProjectsPort {
  /** Where the last answers are kept, so a project stays listed while its device is off. */
  file: string;
  /** The other devices of the set (hex id, name). */
  members(): Array<{ id: string; name: string }>;
  online(): Promise<string[]>;
  list(deviceHex: string): Promise<ListedProject[] | null>;
  /** Bytes a copy takes, or null when the device does not say. */
  size(deviceHex: string, ref: string): Promise<number | null>;
  /** Not to be listed: already on this device, stopped or removed. */
  hidden(p: ListedProject): Promise<boolean>;
  /** The folder on this device this project was synced at, when it is no longer there. */
  goneFrom?(id: string): Promise<string | null>;
}
type Kept = Record<string, Array<ListedProject & { bytes?: number }>>;
/** How long a listing waits for sizes; later ones are in the next listing. */
const SIZE_WAIT_MS = 3_000;
/** How old an answer may be before a device that is on is asked again which projects it has. */
const HELD_AGE_MS = 60_000;

export class OtherProjects {
  #kept: Promise<Kept> | null = null;
  #saving: Promise<unknown> = Promise.resolve();
  readonly #asking = new Set<string>();
  readonly #heard = new Map<string, number>();
  constructor(private readonly p: OtherProjectsPort, private readonly now: () => number = Date.now) {}

  #load(): Promise<Kept> {
    // WHY a damaged file is just empty: every device that is on fills it again at the next listing
    this.#kept ??= readFileIfExists(this.p.file).then((b) => (b ? (JSON.parse(b.toString('utf8')) as Kept) : {})).catch(() => ({}) /* benign: a damaged file is empty, see above */);
    return this.#kept;
  }
  #save(kept: Kept): Promise<unknown> {
    this.#saving = this.#saving.then(() => writeFileDurable(this.p.file, Buffer.from(JSON.stringify(kept)))).catch((cause) => reportFailure({ what: 'remember which projects the other devices have (asked again next time)', cause, where: 'mesh.other-projects' }));
    return this.#saving;
  }
  /** The folder a `project:<id>` stands for, as a device that has it names it (null: never listed). */
  async folderOf(ref: string): Promise<string | null> {
    const id = ref.slice(PROJECT_REF.length);
    for (const projects of Object.values(await this.#load())) { const hit = projects.find((x) => x.id === id); if (hit) return hit.folder; }
    return null;
  }
  /** Ask one device which projects it has sync on for. */
  async #hear(kept: Kept, hex: string): Promise<void> {
    const answer = await this.p.list(hex);
    // no answer (an older app, a link that dropped) keeps what was known
    // the numbers and size last heard stay while an answer has none yet
    if (!answer) return;
    this.#heard.set(hex, this.now());
    kept[hex] = answer.map((x) => { const was = kept[hex]?.find((k) => k.id === x.id); return { files: was?.files, more: was?.more, chats: was?.chats, ...x, bytes: was?.bytes }; });
  }
  /** Whether any of these devices has sync on for this project, by its last answer. One that has never answered counts as not: nothing is claimed about it. */
  async anyHas(projectId: string, hexes: string[]): Promise<boolean> {
    if (hexes.length === 0) return false;
    const kept = await this.#load();
    const online = new Set(await this.p.online());
    const stale = hexes.filter((h) => online.has(h) && this.now() - (this.#heard.get(h) ?? -Infinity) >= HELD_AGE_MS);
    if (stale.length) { await Promise.all(stale.map((h) => this.#hear(kept, h))); await this.#save(kept); }
    return hexes.some((h) => kept[h]?.some((x) => x.id === projectId));
  }
  async list(): Promise<MeshOtherProject[]> {
    const kept = await this.#load();
    const members = this.p.members(); const online = new Set(await this.p.online());
    for (const h of Object.keys(kept)) if (!members.some((m) => m.id === h)) delete kept[h];
    await Promise.all(members.filter((m) => online.has(m.id)).map(async (m) => {
      await this.#hear(kept, m.id);
    }));
    const sizes: Array<Promise<void>> = [];
    for (const m of members) if (online.has(m.id)) for (const x of kept[m.id] ?? []) {
      const key = `${m.id}:${x.id}`;
      if (x.bytes !== undefined || this.#asking.has(key) || (await this.p.hidden(x))) continue;
      this.#asking.add(key);
      sizes.push(this.p.size(m.id, `${PROJECT_REF}${x.id}`).then(async (n) => { if (n !== null) { x.bytes = n; await this.#save(kept); } }).catch(() => { /* benign: asked again next time */ }).finally(() => this.#asking.delete(key)));
    }
    let waited: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(sizes), new Promise<void>((done) => { waited = setTimeout(done, SIZE_WAIT_MS); })]);
    clearTimeout(waited);
    await this.#save(kept);
    const out = new Map<string, MeshOtherProject>();
    for (const m of members) for (const x of kept[m.id] ?? []) {
      if (await this.p.hidden(x)) continue;
      const row = out.get(x.id) ?? { chatId: `${PROJECT_REF}${x.id}`, name: x.name || path.basename(x.folder), devices: [], bytes: null, available: false, usedAt: null };
      row.devices.push({ name: m.name, online: online.has(m.id) });
      row.available ||= online.has(m.id);
      row.bytes ??= x.bytes ?? null;
      if (row.files === undefined && x.files !== undefined) Object.assign(row, { files: x.files, ...(x.more ? { more: true } : {}), ...(x.chats === undefined ? {} : { chats: x.chats }) });
      if (x.used) row.usedAt = Math.max(row.usedAt ?? 0, x.used);
      out.set(x.id, row);
    }
    for (const [id, row] of out) { const here = await this.p.goneFrom?.(id); if (here) row.here = here; }
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
}
