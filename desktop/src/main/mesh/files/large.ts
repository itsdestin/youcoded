// Large project files travel OUTSIDE history (plan 2026-12-22-mesh-nothing-stuck, "Large files"). History holds a short NOTE at the file's path: a fingerprint and a size. The file itself is only ever
// in the person's folder, one copy. This module is what a note is and how one is made and read; project.ts decides when.
//
// THE RULE every caller keeps: a note's bytes are never written into the person's folder, and a path whose file has not arrived is never read as deleted.
import fs from 'fs';
import { createHash } from 'crypto';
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

/** What one path looked like when its file was last fingerprinted here: an unchanged size, time and inode mean the file is not read again. */
export interface Seen { sha: string; size: number; mtimeMs: number; ino: number }
const sameStat = (a: Seen, st: fs.Stats): boolean => a.size === st.size && a.mtimeMs === st.mtimeMs && a.ino === st.ino;

/** Fingerprint a file, reading it in pieces (never whole in memory). Null when it changed while being read: it is looked at again later. */
export async function fingerprint(file: string): Promise<Seen | null> {
  const before = await fs.promises.lstat(file);
  if (!before.isFile()) return null;
  const h = createHash('sha256');
  await new Promise<void>((resolve, reject) => { fs.createReadStream(file, { highWaterMark: 1024 * 1024 }).on('data', (d) => h.update(d)).on('error', reject).on('end', resolve); });
  const seen = { sha: h.digest('hex'), size: before.size, mtimeMs: before.mtimeMs, ino: before.ino };
  return sameStat(seen, await fs.promises.lstat(file)) ? seen : null;
}

/** Files over this travel outside history, as notes. */
export const LARGE_FILE_BYTES = 10 * 1024 * 1024;
/** A large file being copied beside its name (another disk); never synced, so one left by a stop is harmless. */
export const LARGE_TEMP = '.yc-large-';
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
  /** The file's fingerprint, read again only when its size, time or inode changed. */
  async fingerprintOf(rel: string, st: fs.Stats): Promise<string | null> {
    const seen = await this.remembered();
    const had = seen.get(rel);
    if (had && sameStat(had, st)) return had.sha;
    const now = await fingerprint(`${this.h.root}/${rel}`);
    if (now) seen.set(rel, now); else seen.delete(rel);
    this.seenChanged = true;
    return now?.sha ?? null;
  }
  /** A file this app has just written and checked: its fingerprint need not be read back. */
  async know(rel: string, sha: string): Promise<void> {
    const st = await this.lstat(rel);
    if (st) { (await this.remembered()).set(rel, { sha, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino }); this.seenChanged = true; }
  }
  private async index(args: string[], paths: string[]): Promise<void> {
    if (paths.length) await this.h.git.run(['update-index', ...args, '-z', '--stdin'], { input: paths.join('\0') + '\0' });
  }
  private async record(rel: string, mode: string, size: number, st: fs.Stats): Promise<void> {
    const sha = await this.fingerprintOf(rel, st);
    if (!sha) { this.notYet.add(rel); return; }
    const oid = await this.h.notes.write({ sha, size });
    await this.h.git.run(['update-index', '--add', '--cacheinfo', `${mode},${oid},${rel}`]);
    this.h.crash?.('large:after-cacheinfo');
    await this.index(['--skip-worktree'], [rel]);
    this.noted.add(rel);
    this.h.crash?.('large:after-note');
  }

  async prepare(head: string | null, waiting: ReadonlySet<string>, unsettled: ReadonlySet<string>): Promise<void> {
    this.notYet = new Set(); this.noted = new Set();
    const notes = head ? await this.notesOf(head) : new Map<string, { oid: string; mode: string; note: Note }>();
    const tracked = new Set((await this.h.git.run(['ls-files', '-z'])).out.split('\0').filter(Boolean));
    // WHY marked again every time: anything that rewrites the index forgets the mark, and an unmarked note's file would be added whole
    await this.index(['--skip-worktree'], [...notes.keys()].filter((p) => tracked.has(p)));
    for (const [rel, n] of notes) {
      if (waiting.has(rel) || unsettled.has(rel) || await this.h.keptOut(rel)) continue;
      const st = await this.lstat(rel);
      if (!st?.isFile()) await this.index(['--force-remove'], [rel]);                 // really deleted (or no longer a file): the save records it
      else if (st.size <= this.h.limit) await this.index(['--no-skip-worktree'], [rel]);   // small now: an ordinary file again
      else if (await this.fingerprintOf(rel, st) !== n.note.sha) await this.record(rel, n.mode, st.size, st);
    }
    const changed = (await this.h.git.run(['ls-files', '--others', '--modified', '--exclude-standard', '-z'], { workTree: this.h.root })).out.split('\0');
    const made = await this.h.madeByProgram(changed.filter(Boolean));
    for (const rel of new Set(changed)) {
      if (!rel || rel.endsWith('/') || waiting.has(rel) || notes.has(rel) || made.some((d) => rel.startsWith(`${d}/`))) continue;
      const st = await this.lstat(rel);
      if (!st?.isFile() || st.size <= this.h.limit || await this.h.keptOut(rel)) continue;
      if (unsettled.has(rel)) this.notYet.add(rel); else await this.record(rel, (st.mode & 0o111) ? '100755' : '100644', st.size, st);
    }
    await this.saveSeen();
  }
}
