// Large project files travel OUTSIDE history (plan 2026-12-22-mesh-nothing-stuck, "Large files"). History holds a short NOTE at the file's path: a fingerprint and a size. The file itself is only ever
// in the person's folder, one copy. This module is what a note is and how one is made and read; project.ts decides when.
//
// THE RULE every caller keeps: a note's bytes are never written into the person's folder, and a path whose file has not arrived is never read as deleted.
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { CANNOT_HERE, isUnreadable } from '../../sync-spaces/git-transport';
import type { CarrierGit } from './git-run';


// WHY it starts with a NUL byte: no text a person saves looks like this by accident, and git treats it as binary, so it never blends two of them line by line.
const HEAD = '\0youcoded-large-file 1\n';
const NOTE = /^\0youcoded-large-file 1\n([0-9a-f]{64})\n([1-9]\d{0,15})\n$/;
const MIN_NOTE = HEAD.length + 65 + 2;
const MAX_NOTE = HEAD.length + 65 + 17;

export interface Note { sha: string; size: number }
const noteText = (n: Note): string => `${HEAD}${n.sha}\n${n.size}\n`;
function parseNote(bytes: string): Note | null {
  const m = NOTE.exec(bytes);
  return m ? { sha: m[1], size: Number(m[2]) } : null;
}

/** What one path looked like when its file was last fingerprinted here: an unchanged size, times and inode mean the file is not read again.
 *  WHY the change time too: a program that rewrites a file and puts its old time back is otherwise never read again, and other devices are sent bytes that no longer match. */
export interface Seen { sha: string; size: number; mtimeMs: number; ctimeMs: number; ino: number }
const sameStat = (a: Seen, st: fs.Stats): boolean => a.size === st.size && a.mtimeMs === st.mtimeMs && a.ctimeMs === st.ctimeMs && a.ino === st.ino;

/** Fingerprint a file, reading it in pieces (never whole in memory). Null when it changed while being read: it is looked at again later. */
export async function fingerprint(file: string, signal?: AbortSignal): Promise<Seen | null> {
  const before = await fs.promises.lstat(file);
  if (!before.isFile()) return null;
  const h = createHash('sha256');
  await new Promise<void>((resolve, reject) => { fs.createReadStream(file, { highWaterMark: 1024 * 1024, signal }).on('data', (d) => h.update(d)).on('error', reject).on('end', resolve); });
  const seen = { sha: h.digest('hex'), size: before.size, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, ino: before.ino };
  return sameStat(seen, await fs.promises.lstat(file)) ? seen : null;
}

/** Files over this travel outside history, as notes. */
export const LARGE_FILE_BYTES = 10 * 1024 * 1024;
/** A large file being copied beside its name (another disk); never synced. One left by a stop is removed at the next look (clearTemps). */
export const LARGE_TEMP = '.yc-large-';
export async function clearTemps(full: string): Promise<void> {
  const dir = path.dirname(full); const start = `${path.basename(full)}${LARGE_TEMP}`;
  for (const n of await fs.promises.readdir(dir).catch(() => [] as string[] /* benign: no folder, so nothing left in it */)) if (n.startsWith(start)) await fs.promises.rm(path.join(dir, n), { force: true }).catch(() => undefined /* benign: a drive that refuses; tried again at the next look */);
}
export async function syncFile(file: string): Promise<void> {
  const fh = await fs.promises.open(file, 'r+');
  try { await fh.sync(); } finally { await fh.close(); }
}

/** Which blobs of a history are notes. Remembered by blob id (a blob never changes). */
export class Notes {
  private readonly known = new Map<string, Note | null>();
  constructor(private readonly git: CarrierGit) {}
  async of(oid: string): Promise<Note | null> {
    let n = this.known.get(oid);
    if (n === undefined) {
      const size = Number((await this.git.run(['cat-file', '-s', oid])).out);
      n = size >= MIN_NOTE && size <= MAX_NOTE ? parseNote((await this.git.bytes(['cat-file', 'blob', oid])).out.toString('latin1')) : null;
      this.known.set(oid, n);
    }
    return n;
  }
  /** Every note in a commit: path -> blob id and note. Only entries of a note's length are opened. */
  async in(commit: string): Promise<Map<string, { oid: string; mode: string; note: Note }>> {
    const out = new Map<string, { oid: string; mode: string; note: Note }>();
    for (const rec of (await this.git.run(['ls-tree', '-r', '-l', '-z', commit])).out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t'); const [mode, , oid, size] = rec.slice(0, tab).trim().split(/\s+/);
      if (Number(size) < MIN_NOTE || Number(size) > MAX_NOTE) continue;
      const note = await this.of(oid);
      if (note) out.set(rec.slice(tab + 1), { oid, mode, note });
    }
    return out;
  }
  /** Store a note's blob and say its id. */
  async write(n: Note): Promise<string> {
    const oid = (await this.git.run(['hash-object', '-w', '--stdin'], { input: noteText(n) })).out.trim();
    this.known.set(oid, n);
    return oid;
  }
}

export interface LargeHost {
  root: string; git: CarrierGit; notes: Notes; limit: number;
  /** A path this device may not put into history at all (a secret, behind a shortcut, an odd name). */
  keptOut(rel: string): Promise<boolean>;
  /** Where fingerprints are kept between starts, so a video is not read again at every start. */
  seenFile: string;
  /** Fired by a Stop: the reading of a big file is cut. */
  stopSignal?(): AbortSignal | undefined;
  /** Folders a program made, among these new files: what is in them is not recorded at all. */
  madeByProgram(rels: string[]): Promise<string[]>;
  save(file: string, bytes: Buffer): Promise<void>;
  /** Test hook, as everywhere in the carrier. */
  crash?: (point: string) => void;
}

/**
 * Before a save: every large file is recorded as its note, so the `git add` that follows never takes its bytes. `waiting` = paths whose file has not arrived (never read as deleted);
 * `unsettled` = still being written. Everything is judged against the LAST COMMIT, not the index, so a stop half way is simply done again.
 */
export class LargeStage {
  private seen: Map<string, Seen> | null = null;
  private seenChanged = false;
  private async remembered(): Promise<Map<string, Seen>> {
    if (this.seen) return this.seen;
    let read: unknown = {};
    try { read = JSON.parse(await fs.promises.readFile(this.h.seenFile, 'utf8')); } catch { /* benign: none saved, or damaged: files are read again */ }
    this.seen = new Map(Object.entries(read as Record<string, Seen>));
    return this.seen;
  }
  async saveSeen(): Promise<void> {
    if (!this.seen || !this.seenChanged) return;
    this.seenChanged = false;
    await this.h.save(this.h.seenFile, Buffer.from(JSON.stringify(Object.fromEntries(this.seen))));
  }
  private inHead: { commit: string; notes: Awaited<ReturnType<Notes['in']>> } | null = null;
  /** Large files left out of this save altogether (still being written). */
  notYet = new Set<string>();
  /** Those that cannot be read just now (held by another program). */
  unread = new Set<string>();
  /** When a file that could not be read is tried again, the pause doubling: reading it up to the locked part costs as much as the file is long. */
  private readonly shut = new Map<string, { until: number; wait: number }>();
  paused(rel: string): boolean { return (this.shut.get(rel)?.until ?? 0) > Date.now(); }
  /** The fingerprint; null = changed while read; undefined = cannot be read just now (listed, never a failed save). */
  private async readNow(rel: string, st: fs.Stats): Promise<string | null | undefined> {
    const had = this.shut.get(rel);
    if (!this.paused(rel)) {
      try { const sha = await this.fingerprintOf(rel, st); this.shut.delete(rel); return sha; } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? '';
        if (!CANNOT_HERE.has(code) && code !== 'EIO') throw e;
        const wait = Math.min(had ? had.wait * 2 : 60_000, 600_000);
        this.shut.set(rel, { wait, until: Date.now() + wait });
      }
    }
    this.unread.add(rel);
    return undefined;
  }
  /** Paths whose note was recorded by this save (the size limit of the save does not apply to them). */
  noted = new Set<string>();
  constructor(private readonly h: LargeHost) {}

  async notesOf(commit: string): Promise<Awaited<ReturnType<Notes['in']>>> {
    if (this.inHead?.commit !== commit) this.inHead = { commit, notes: await this.h.notes.in(commit) };
    return this.inHead.notes;
  }

  private lstat(rel: string): Promise<fs.Stats | null> {
    return fs.promises.lstat(`${this.h.root}/${rel}`).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; });
  }
  private readonly changing = new Map<string, number>();
  /** Is the file at `rel` still `sha`, for sending it? WHY remembered: one that keeps changing would be read whole again for every piece asked for. */
  async holds(rel: string, st: fs.Stats, sha: string): Promise<boolean> {
    if ((this.changing.get(rel) ?? 0) > Date.now()) return false;
    const got = await this.fingerprintOf(rel, st).catch((e: NodeJS.ErrnoException) => { if (CANNOT_HERE.has(e.code ?? '') || e.code === 'EIO') return null; throw e; });
    if (got === null) this.changing.set(rel, Date.now() + 30_000); else this.changing.delete(rel);
    return got === sha;
  }
  /** The file's fingerprint, read again only when its size, times or inode changed. */
  async fingerprintOf(rel: string, st: fs.Stats): Promise<string | null> {
    const seen = await this.remembered();
    const had = seen.get(rel);
    if (had && sameStat(had, st)) return had.sha;
    const now = await fingerprint(`${this.h.root}/${rel}`, this.h.stopSignal?.());
    if (now) seen.set(rel, now); else seen.delete(rel);
    this.seenChanged = true;
    return now?.sha ?? null;
  }
  /** A file this app has just written and checked: its fingerprint need not be read back. */
  async know(rel: string, sha: string): Promise<void> {
    const st = await this.lstat(rel);
    if (st) { (await this.remembered()).set(rel, { sha, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino }); this.seenChanged = true; }
  }
  private async index(args: string[], paths: string[]): Promise<void> {
    if (paths.length) await this.h.git.run(['update-index', ...args, '-z', '--stdin'], { input: paths.join('\0') + '\0' });
  }
  private async record(rel: string, mode: string, st: fs.Stats): Promise<void> {
    const sha = await this.readNow(rel, st);
    // WHY the size from the same reading as the fingerprint: the file may have changed since `st`, and a note that pairs one with the other names a file nobody has
    const size = (await this.remembered()).get(rel)?.size ?? 0;
    if (!sha || size <= this.h.limit) { this.notYet.add(rel); return; }
    const oid = await this.h.notes.write({ sha, size });
    await this.h.git.run(['update-index', '--add', '--cacheinfo', `${mode},${oid},${rel}`]);
    this.h.crash?.('large:after-cacheinfo');
    await this.index(['--skip-worktree'], [rel]);
    this.noted.add(rel);
    this.h.crash?.('large:after-note');
  }

  async prepare(head: string | null, waiting: ReadonlySet<string>, unsettled: ReadonlySet<string>): Promise<void> {
    this.notYet = new Set(); this.unread = new Set(); this.noted = new Set();
    const notes = head ? await this.notesOf(head) : new Map<string, { oid: string; mode: string; note: Note }>();
    const tracked = new Set((await this.h.git.run(['ls-files', '-z'])).out.split('\0').filter(Boolean));
    // WHY marked again every time: anything that rewrites the index forgets the mark, and an unmarked note's file would be added whole
    await this.index(['--skip-worktree'], [...notes.keys()].filter((p) => tracked.has(p)));
    for (const [rel, n] of notes) {
      if (waiting.has(rel) || unsettled.has(rel)) continue;
      const st = await this.lstat(rel);
      // (git never looks at a noted file, so one held by another program and changed is listed from here)
      if (st?.isFile() && await isUnreadable(`${this.h.root}/${rel}`)) { const had = (await this.remembered()).get(rel); if (!had || !sameStat(had, st)) this.unread.add(rel); }
      if (await this.h.keptOut(rel)) continue;
      if (!st?.isFile()) await this.index(['--force-remove'], [rel]);                 // really deleted (or no longer a file): the save records it
      else if (st.size <= this.h.limit) await this.index(['--no-skip-worktree'], [rel]);   // small now: an ordinary file again
      else { const sha = await this.readNow(rel, st); if (sha !== undefined && sha !== n.note.sha) await this.record(rel, n.mode, st); }
    }
    const changed = (await this.h.git.run(['ls-files', '--others', '--modified', '--exclude-standard', '-z'], { workTree: this.h.root })).out.split('\0');
    const made = await this.h.madeByProgram(changed.filter(Boolean));
    for (const rel of new Set(changed)) {
      if (!rel || rel.endsWith('/') || waiting.has(rel) || notes.has(rel) || made.some((d) => rel.startsWith(`${d}/`))) continue;
      const st = await this.lstat(rel);
      if (!st?.isFile() || st.size <= this.h.limit || await this.h.keptOut(rel)) continue;
      if (unsettled.has(rel)) this.notYet.add(rel); else await this.record(rel, (st.mode & 0o111) ? '100755' : '100644', st);
    }
    await this.saveSeen();
  }
}
