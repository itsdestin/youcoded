// What this device really has on disk, and THE rule for deletions in a save: a file is recorded as deleted only if it was seen here as a file and is now found gone. Everything else that is
// "not here" (waiting, blocked, unreadable, never written, a lost record, a disk not mounted, a stop half way) keeps its place in the history. The record is evidence, never a list of excuses:
// a path that is not in it cannot be deleted.
import fs from 'fs';
import path from 'path';
import { writeFileDurable } from '../fs-durable';

// WHY only a Mac: its disks hand a name back re-spelled. Elsewhere two spellings of one accented name are two files, and deleting one must not be taken for the other being there
const spelled = (s: string): string => (process.platform === 'darwin' ? s.normalize('NFC') : s);

type DevOf = (folder: string) => Promise<number>;
const diskOf: DevOf = async (folder) => (await fs.promises.stat(folder)).dev;

/** A file on the project's own disk. One on a mounted disk is recorded with its size instead, to know the folder again if it is moved onto this disk. */
const OWN = -1;

export class HereRecord {
  private paths = new Map<string, number>();
  /** Folders seen to be another disk mounted inside the project. Never forgotten: what is written into one while its disk is out would be hidden when it returns. */
  private mounts = new Set<string>();
  private loaded = false;
  private dirty = false;
  /** How many times the record has been written. The same number is kept outside the project (`counter`): a record behind it was put back by a backup. */
  private count = 0;
  constructor(private readonly root: string, private readonly file: string, private readonly device = '', private readonly devOf: DevOf = diskOf, private readonly counter?: string) {}

  /** This very folder on this very device: the record travels with a copied or moved folder, and says nothing about the files the copy missed. */
  private async identity(): Promise<string> {
    const st = await fs.promises.stat(this.root);
    return `${st.ino}:${Math.round(st.birthtimeMs)}:${this.device}`;
  }
  private async load(): Promise<Map<string, number>> {
    if (this.loaded) return this.paths;
    let text: string | null = null;
    // WHY only "not there" reads as empty: any other failure (a disk fault, no permission) would otherwise drop the evidence for good at the next write; the round stops and is tried again
    try { text = await fs.promises.readFile(this.file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    let read: { id?: unknown; n?: unknown; mounts?: unknown; paths?: Record<string, unknown> } | null = null;
    try { read = text === null ? null : JSON.parse(text); } catch { /* benign: a damaged record. Empty is the safe side: nothing can be deleted until it is seen again */ }
    const last = await this.lastCount();
    const ours = !!read && read.id === await this.identity();
    // WHY a restored folder forgets: the files the backup did not have were never deleted by a person. No counter at all (a new computer, cleared app data) counts the same
    const behind = !!this.counter && (last === null || Number(read?.n ?? 0) < last);
    this.paths = new Map(ours && !behind ? Object.entries(read?.paths ?? {}).map(([p, v]) => [p, typeof v === 'number' && v >= 0 ? v : OWN]) : []);
    this.mounts = new Set(ours && Array.isArray(read?.mounts) ? read.mounts.filter((m): m is string => typeof m === 'string') : []);
    this.count = Math.max(Number(read?.n ?? 0) || 0, last ?? 0);
    if (behind) this.dirty = true;
    this.loaded = true;
    return this.paths;
  }
  private async lastCount(): Promise<number | null> {
    if (!this.counter) return null;
    try { const n = Number(await fs.promises.readFile(this.counter, 'utf8')); return Number.isSafeInteger(n) ? n : null; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return null; }
  }
  /** At the start of a round: read the record again (the folder may have been put back while the app runs), and take back a mounted folder that now lives on this disk. */
  async reload(): Promise<void> {
    if (!this.dirty) this.loaded = false;
    for (const m of await this.awayFolders()) await this.takeBack(m);
    await this.save();
  }
  /** WHY by what is in it: a drive taken out leaves its folder empty or gone; a folder moved for good from that drive holds the files, and would otherwise stop syncing without a word. */
  private async takeBack(mount: string): Promise<void> {
    const there = [...this.paths].filter(([p, size]) => size !== OWN && p.startsWith(`${mount}/`));
    const present = new Set<string>(); let same = 0;
    for (const [p, size] of there) {
      const st = await fs.promises.lstat(path.join(this.root, p)).catch(() => null /* benign: not there */);
      if (st?.isFile()) { present.add(p); if (st.size === size) same++; }
    }
    if (same * 2 <= there.length) return;   // most of them, by name and size
    // what is not there is forgotten, not deleted: it is written back from the history
    for (const [p] of there) if (present.has(p)) this.paths.set(p, OWN); else this.paths.delete(p);
    this.mounts.delete(mount); this.dirty = true;
  }
  async save(): Promise<void> {
    if (!this.dirty) return;
    const paths = Object.fromEntries(this.paths);
    await writeFileDurable(this.file, Buffer.from(JSON.stringify({ id: await this.identity(), n: ++this.count, mounts: [...this.mounts], paths })), 0o600, true);
    // (the record first: stopped in between, it is ahead of the counter, which is believed)
    if (this.counter) { await fs.promises.mkdir(path.dirname(this.counter), { recursive: true }); await writeFileDurable(this.counter, Buffer.from(String(this.count)), 0o600, true); }
    this.dirty = false;
  }

  /** The mounted folders whose disk is not there just now (the folder is gone, or is a plain one on the project's own disk). */
  async awayFolders(): Promise<string[]> {
    await this.load();
    if (!this.mounts.size) return [];
    const own = await this.devOf(this.root);
    const out: string[] = [];
    // (a folder that cannot be looked at counts as away: nothing is known about it)
    for (const m of this.mounts) if ((await this.devOf(path.join(this.root, m)).catch(() => own /* benign: see above */)) === own) out.push(m);
    return out;
  }
  /** Is this path on a mounted disk that is not there? Then nothing is written, recorded or deleted there until it is back. */
  async away(rel: string): Promise<boolean> {
    return (await this.awayFolders()).some((m) => rel === m || rel.startsWith(`${m}/`));
  }
  /** Remember which folder the other disk is mounted on: the highest one of `rel`'s that is not on the project's disk. */
  private async noteMount(rel: string, own: number): Promise<void> {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      const at = parts.slice(0, i).join('/');
      if ((await this.devOf(path.join(this.root, at))) !== own) { if (!this.mounts.has(at)) { this.mounts.add(at); this.dirty = true; } return; }
    }
  }
  private put(rel: string, value: number): void { if (this.paths.get(rel) !== value) { this.paths.set(rel, value); this.dirty = true; } }
  /** What to record for a file that is there. */
  private async valueOf(rel: string, other: boolean): Promise<number> {
    return other ? (await fs.promises.lstat(path.join(this.root, rel)).catch(() => null /* benign: gone this instant */))?.size ?? 0 : OWN;
  }

  /** Every name in a folder that is not itself a folder; null when the folder cannot be read. Exact names, so a rename of capitals only counts as one. */
  private async names(dir: string): Promise<Set<string> | null> {
    try { return new Set((await fs.promises.readdir(dir, { withFileTypes: true })).filter((d) => !d.isDirectory()).map((d) => spelled(d.name))); }
    catch (e) { const c = (e as NodeJS.ErrnoException).code; return c === 'ENOENT' || c === 'ENOTDIR' ? new Set() : null; }
  }

  /** Note which of `tracked` are on disk as files now; forget paths the history no longer has. */
  async observe(tracked: Iterable<string>): Promise<void> {
    const have = await this.load();
    const all = new Set(tracked);
    for (const p of have.keys()) if (!all.has(p)) { have.delete(p); this.dirty = true; }
    await this.see(all);
  }
  /** Note which of `paths` are on disk as files now, forgetting nothing. */
  async see(paths: Iterable<string>): Promise<void> {
    await this.load();
    const own = await this.devOf(this.root);
    const away = await this.awayFolders();
    const folders = new Map<string, { names: Set<string> | null; other: boolean }>();
    for (const rel of new Set(paths)) {
      if (away.some((m) => rel.startsWith(`${m}/`))) continue;
      const dir = path.posix.dirname(rel);
      let f = folders.get(dir);
      if (!f) {
        const full = path.join(this.root, dir);
        const names = await this.names(full);
        const dev = await this.devOf(full).catch(() => own /* benign: no folder, so no names either */);
        folders.set(dir, f = { names, other: dev !== own });
      }
      if (!f.names?.has(spelled(path.posix.basename(rel)))) continue;
      this.put(rel, await this.valueOf(rel, f.other));
      if (f.other) await this.noteMount(rel, own);
    }
    await this.save();
  }
  /** The app just wrote this file (call save() after): a person may delete it before the next save looks at the folder. */
  async wrote(rel: string): Promise<void> {
    await this.load();
    const own = await this.devOf(this.root);
    const other = (await this.devOf(path.dirname(path.join(this.root, rel)))) !== own;
    this.put(rel, await this.valueOf(rel, other));
    if (other) await this.noteMount(rel, own);
  }

  /** Before the app itself moves or removes a file: from then on its absence says nothing. Durable before the file is touched. */
  async forget(rel: string): Promise<void> {
    if ((await this.load()).delete(rel)) { this.dirty = true; await this.save(); }
  }
  /** Evidence from elsewhere that `rel` was here: the older sync's last state, or an incoming file kept under another name because a folder has this one. Call save() after. */
  async add(rel: string): Promise<void> {
    await this.load(); this.put(rel, OWN);
  }

  /** Was `rel` here as a file, and is it gone now? Any doubt is "no". */
  async deleted(rel: string): Promise<boolean> {
    const value = (await this.load()).get(rel);
    if (value === undefined || await this.away(rel)) return false;
    const other = value !== OWN;
    const parts = rel.split('/');
    let dir = this.root;
    for (let i = 0; i < parts.length - 1; i++) {
      const next = path.join(dir, parts[i]);
      let st: fs.Stats;
      try { st = await fs.promises.lstat(next); }
      catch (e) { const c = (e as NodeJS.ErrnoException).code; if (c !== 'ENOENT' && c !== 'ENOTDIR') return false; return this.sameDisk(dir, other); }
      if (st.isSymbolicLink()) return false;              // behind a shortcut now: nothing is known about what is there
      if (!st.isDirectory()) return this.sameDisk(dir, other);
      dir = next;
    }
    const names = await this.names(dir);
    return !!names && !names.has(spelled(parts[parts.length - 1])) && this.sameDisk(dir, other);
  }
  /** WHY both ways: a file from a mounted disk looked for on the project's own says the disk is out; one from the project's disk looked for on another says a disk was mounted over it. Neither is a deletion. */
  private async sameDisk(dir: string, other: boolean): Promise<boolean> {
    try { return ((await this.devOf(dir)) !== (await this.devOf(this.root))) === other; } catch { return false; /* benign: cannot tell */ }
  }
}
