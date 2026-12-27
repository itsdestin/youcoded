// A stable id for each project folder this device shares (design 5.7 "Project id": minted once, stored in the registry record, the same on every device).
//
// WHY a file of its own and not the project's name or path: two devices keep the same project in different places, a folder can be renamed or moved, and the name is the person's.
// The id is what the devices call the project when they talk (the link group `project:<id>`), so it must never change for a folder and must be the SAME id on the device that copies the
// project later (that device `adopt`s the sender's id).
// One small file in the mesh's own state folder: { version, projects: { "<id>": "<absolute folder>" } }. Written durably (fsync + rename), one write at a time.
import { randomBytes } from 'crypto';
import path from 'path';
import { placeInside, type ProjectRefs } from './project-refs';
import { readFileIfExists, writeFileDurable } from '../fs-durable';

const VERSION = 1;
const ID = /^[A-Za-z0-9_.:-]{1,64}$/;

export class ProjectIds {
  private map: Map<string, string> | null = null;
  /** The folder a chat recorded (it names the folder as it is on the device the chat was made on) -> the folder this device keeps the same project in. */
  private aliases: Map<string, string> = new Map();
  /** Ids made up for a folder that is only being LOOKED at (the confirmation of a copy): kept in memory, never written, so a look changes nothing on disk and registers nothing at the next start. */
  private pending = new Map<string, string>();
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private readonly file: string, private readonly mint: () => string = () => randomBytes(16).toString('hex'), private readonly refs?: ProjectRefs) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    // benign: the failure reaches the caller through `run`; this copy only keeps the queue moving
    this.chain = run.catch(() => {});
    return run;
  }
  private async load(): Promise<Map<string, string>> {
    if (this.map) return this.map;
    const b = await readFileIfExists(this.file);
    const m = new Map<string, string>();
    if (b) {
      // WHY loud: a file this app cannot read must not be replaced by a fresh one (every folder would get a NEW id and stop matching the other devices)
      const j = JSON.parse(b.toString('utf8')) as { version?: number; projects?: Record<string, string>; aliases?: Record<string, string> };
      if (j.version !== VERSION || typeof j.projects !== 'object' || j.projects === null) throw new Error('the project list of this device is not in a form this version understands');
      for (const [id, folder] of Object.entries(j.projects)) if (ID.test(id) && typeof folder === 'string') m.set(id, folder);
      this.aliases = new Map(Object.entries(j.aliases ?? {}).filter(([k, v]) => typeof k === 'string' && typeof v === 'string'));
    }
    return (this.map = m);
  }
  private async save(m: Map<string, string>, aliases: Map<string, string> = this.aliases): Promise<void> {
    await writeFileDurable(this.file, Buffer.from(JSON.stringify({ version: VERSION, projects: Object.fromEntries(m), aliases: Object.fromEntries(aliases) })));
  }

  /** The id of `folder`: the one it has, or a new one that is remembered before it is returned. */
  idFor(folder: string): Promise<string> {
    const f = path.resolve(folder);
    return this.serial(async () => {
      const m = await this.load();
      for (const [id, p] of m) if (p === f) return id;
      const id = this.pending.get(f) ?? this.mint(); this.pending.delete(f);
      if (!ID.test(id) || m.has(id)) throw new Error('a new project id could not be made');
      const next = new Map(m); next.set(id, f);
      await this.save(next); this.map = next;   // memory follows the disk only after the disk has it
      return id;
    });
  }
  /** The id `folder` has, or the one it WOULD get (the same one `idFor` then keeps while the app runs). Writes nothing. */
  previewFor(folder: string): Promise<string> {
    const f = path.resolve(folder);
    return this.serial(async () => {
      for (const [id, p] of await this.load()) if (p === f) return id;
      let id = this.pending.get(f); if (!id) { id = this.mint(); this.pending.set(f, id); }
      return id;
    });
  }
  /** This device keeps `id` at `folder` (a project copied here from another device keeps that device's id). Refuses an id that already lives at a different folder. */
  adopt(id: string, folder: string): Promise<void> {
    const f = path.resolve(folder);
    return this.serial(async () => {
      if (!ID.test(id)) throw new Error('not a project id');
      const m = await this.load();
      const have = m.get(id);
      if (have === f) return;
      if (have) throw new Error('this device already keeps that project somewhere else');
      const next = new Map(m); next.set(id, f);
      await this.save(next); this.map = next;
    });
  }
  /** This device keeps `id` at `folder` NOW although it was kept at another place (the person moved or renamed the project folder). Only the list changes. */
  move(id: string, folder: string): Promise<void> {
    const f = path.resolve(folder);
    return this.serial(async () => {
      if (!ID.test(id)) throw new Error('not a project id');
      const m = await this.load(); if (m.get(id) === f) return;
      const next = new Map(m); for (const [i, p] of m) if (p === f) next.delete(i);   // a stale id minted for this very folder goes
      next.set(id, f);
      // WHY the old place is remembered too: chats name it, or (copied from another device) reach it through an alias
      const old = m.get(id); const aliases = new Map(this.aliases);
      if (old) { for (const [k, v] of aliases) if (v === old) aliases.set(k, f); aliases.set(old, f); aliases.delete(f); }
      await this.save(next, aliases); this.map = next; this.aliases = aliases;
    });
  }
  /** Remember that a chat which names `recorded` (a folder as it is on another device) means `local` on this device. WHY: the chat's own record cannot change (it is the same chat everywhere), and the copy
   *  goes to the same place relative to THIS device's home, which is another path when the user name or the system differs. */
  alias(recorded: string, local: string): Promise<void> {
    return this.serial(async () => {
      const m = await this.load(); const next = new Map(this.aliases);
      if (path.resolve(recorded) === path.resolve(local)) return;
      next.set(recorded, path.resolve(local));
      await this.save(m, next); this.aliases = next;
    });
  }
  /** The folder a chat's recorded folder means on THIS device: itself when it is in a project here; else the same place in this device's folder for the project the chat names (project-refs.ts);
   *  else, for a chat recorded before chats named one, the place a copy was made (the alias); else itself. */
  resolve(recorded: string): Promise<string> {
    return this.serial(async () => this.meaning(await this.load(), recorded));
  }
  private meaning(m: Map<string, string>, recorded: string): string {
    for (const folder of m.values()) if (placeInside(folder, recorded) !== null) return recorded;
    const named = new Set<string>();
    for (const ref of this.refs?.of(recorded) ?? []) { const here = m.get(ref.id); if (here) named.add(ref.rel ? path.join(here, ...ref.rel.split('/')) : here); }
    if (named.size === 1) return [...named][0];   // two projects recorded at one path on two computers: not decided here
    const exact = this.aliases.get(recorded); if (exact) return exact;
    // a folder inside one that was copied
    for (const [theirs, mine] of this.aliases) {
      if (recorded.startsWith(theirs) && /^[\\/]/.test(recorded.slice(theirs.length))) return path.join(mine, ...recorded.slice(theirs.length).split(/[\\/]/).filter(Boolean));
    }
    return recorded;
  }
  /** Does `recorded`, under this or another computer's path, lead to a project kept here? Answered from what is already read (false before that). */
  linked(recorded: string): boolean {
    const m = this.map; if (!m) return false;
    return (this.refs?.of(recorded) ?? []).some((r) => m.has(r.id)) || this.meaning(m, recorded) !== recorded || [...m.values()].some((f) => placeInside(f, recorded) !== null);
  }
  /** The folder this device keeps `id` in, or null. */
  async folderOf(id: string): Promise<string | null> { return this.serial(async () => (await this.load()).get(id) ?? null); }
  /** Every id and its folder. */
  all(): Promise<Array<[string, string]>> { return this.serial(async () => [...(await this.load())]); }
  /** Take a folder out of the list again (a sharing that was started for one request and undone before anything was sent). Also forgets an id that was only looked at. */
  forget(folder: string): Promise<void> {
    const f = path.resolve(folder);
    return this.serial(async () => {
      this.pending.delete(f);
      const m = await this.load(); const next = new Map(m);
      for (const [id, p] of m) if (p === f) next.delete(id);
      if (next.size === m.size) return;
      await this.save(next); this.map = next;
    });
  }
  /** The id a folder has, or null (never mints). */
  async lookup(folder: string): Promise<string | null> {
    const f = path.resolve(folder);
    return this.serial(async () => { for (const [id, p] of await this.load()) if (p === f) return id; return null; });
  }
}
