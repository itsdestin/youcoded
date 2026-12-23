// What this device really has on disk, and THE rule for deletions in a save: a file is recorded as deleted only if it was seen here as a file and is now found gone. Everything else that is
// "not here" (waiting, blocked, unreadable, never written, a lost record, a disk not mounted, a stop half way) keeps its place in the history. The record is evidence, never a list of excuses:
// a path that is not in it cannot be deleted.
import fs from 'fs';
import path from 'path';
import { writeFileDurable } from '../fs-durable';

const nfc = (s: string): string => s.normalize('NFC');

export class HereRecord {
  /** path -> true when its folder is on another disk than the project's own (a mounted one). */
  private paths: Map<string, boolean> | null = null;
  private dirty = false;
  constructor(private readonly root: string, private readonly file: string) {}

  private async load(): Promise<Map<string, boolean>> {
    if (this.paths) return this.paths;
    let read: unknown = null;
    try { read = JSON.parse(await fs.promises.readFile(this.file, 'utf8')); } catch { /* benign: no record, or a damaged one. Empty is the safe side: nothing can be deleted until it is seen again */ }
    this.paths = new Map(read && typeof read === 'object' ? Object.entries(read as Record<string, unknown>).map(([p, other]) => [p, other === 1]) : []);
    return this.paths;
  }
  async save(): Promise<void> {
    if (!this.dirty || !this.paths) return;
    await writeFileDurable(this.file, Buffer.from(JSON.stringify(Object.fromEntries([...this.paths].map(([p, o]) => [p, o ? 1 : 0])))), 0o600, true);
    this.dirty = false;
  }

  /** Every name in a folder that is not itself a folder; null when the folder cannot be read. Exact names, so a rename of capitals only counts as one. */
  private async names(dir: string): Promise<Set<string> | null> {
    try { return new Set((await fs.promises.readdir(dir, { withFileTypes: true })).filter((d) => !d.isDirectory()).map((d) => nfc(d.name))); }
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
    const have = await this.load();
    const all = new Set(paths);
    const rootDev = (await fs.promises.stat(this.root)).dev;
    const folders = new Map<string, { names: Set<string> | null; other: boolean }>();
    for (const rel of all) {
      const dir = path.posix.dirname(rel);
      let f = folders.get(dir);
      if (!f) {
        const full = path.join(this.root, dir);
        const names = await this.names(full);
        const dev = await fs.promises.stat(full).then((s) => s.dev, () => rootDev /* benign: no folder, so no names either */);
        folders.set(dir, f = { names, other: dev !== rootDev });
      }
      if (f.names?.has(nfc(path.posix.basename(rel))) && have.get(rel) !== f.other) { have.set(rel, f.other); this.dirty = true; }
    }
    await this.save();
  }

  /** Before the app itself moves or removes a file: from then on its absence says nothing. Durable before the file is touched. */
  async forget(rel: string): Promise<void> {
    if ((await this.load()).delete(rel)) { this.dirty = true; await this.save(); }
  }
  /** Evidence from elsewhere that `rel` was here: the older sync's last state, or an incoming file kept under another name because a folder has this one. Call save() after. */
  async add(rel: string, other = false): Promise<void> {
    (await this.load()).set(rel, other); this.dirty = true;
  }

  /** Was `rel` here as a file, and is it gone now? Any doubt is "no". */
  async deleted(rel: string): Promise<boolean> {
    const other = (await this.load()).get(rel);
    if (other === undefined) return false;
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
    return !!names && !names.has(nfc(parts[parts.length - 1])) && this.sameDisk(dir, other);
  }
  /** A file that lived on a mounted disk, looked for on the project's own disk: the disk is not there, the file is not deleted. */
  private async sameDisk(dir: string, other: boolean): Promise<boolean> {
    if (!other) return true;
    try { return (await fs.promises.stat(dir)).dev !== (await fs.promises.stat(this.root)).dev; } catch { return false; /* benign: cannot tell */ }
  }
}
