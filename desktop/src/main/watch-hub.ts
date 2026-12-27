// Tells a caller when one file or one folder really changed. An operating-system event is only a hint to look: a change
// is reported when what is on disk differs from the last look, so a flood of events costs one look.
import fs from 'fs';
import path from 'path';
import { log } from './logger';
import { mapLimit } from './map-limit';

/**
 * file: this file's content was replaced or edited.
 * folder: the names in it, and the names inside each folder in it (not edits to the files).
 * contents: the names in it and every edit to a file directly in it.
 */
export type WatchKind = 'file' | 'folder' | 'contents';
type OnChange = (change: { gone: boolean }) => void;

const QUIET_MS = 200;
const MAX_WAIT_MS = 2_000;
const RETRY_MS = 2_000;
// A file's news must hold this long: many programs save by deleting first, and a download or export is written in pieces.
const STEADY_MS = 500;
// Nothing announces a new file inside a folder's own folders.
const SUBFOLDERS_MS = 5_000;
// A timed look may use at most this share of the time, however big the folder or slow the drive.
const LOOK_SHARE = 0.01;
// ... but never waits longer than this, or one slow answer would leave a screen stale for minutes.
const LONGEST_WAIT_MS = 60_000;
const STATS_AT_ONCE = 32;
// macOS and Windows return from fs.watch() a moment before events start.
const ARMING_MS = 500;
// A file written this recently may have been read half-written by the screen that is now asking.
const FRESH_MS = 3_000;

// Windows refuses to rename any folder above a watched one, so there it looks every RETRY_MS and holds nothing open.
let holdsFolders = process.platform !== 'win32';

interface Target {
  path: string;
  kind: WatchKind;
  listeners: Set<{ onChange: OnChange }>;
  /** null: not there. undefined: never looked. */
  seen: string | null | undefined;
  /** Different from `seen`, but not yet for long enough. */
  pending: { now: string | null; since: number } | null;
  steadyTimer: ReturnType<typeof setTimeout> | null;
  /** The app is writing it now. */
  holds: number;
  /** Moves on after each own write, so a look that began before one is thrown away. */
  writes: number;
}
interface Folder {
  dir: string;
  targets: Map<string, Target>;
  watcher: fs.FSWatcher | null;
  inode: bigint | null;
  timer: ReturnType<typeof setTimeout> | null;
  hintedAt: number | null;
  looking: boolean;
  lookAgain: boolean;
  /** The folder itself was moved or deleted, so its watch is dead even if a new one has the same inode. */
  replaced: boolean;
  closed: boolean;
}
const folders = new Map<string, Folder>();

// Half-written files, which no list shows. Git's own .lock files are scratch too, but a project's yarn.lock is not.
const isScratchName = (name: string, kind: WatchKind) => /\.tmp$|^\.youcoded-import-.*\.part$|\.office-save-[^.]*$/.test(name)
  || (kind === 'contents' && name.endsWith('.lock'));
const isMissing = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException)?.code ?? '');
const stamp = (s: fs.BigIntStats) => `${s.mtimeNs}:${s.size}:${s.ino}`;

/** What is there now; null when nothing is, undefined when the system would not say. */
async function signature(t: Target): Promise<string | null | undefined> {
  try {
    if (t.kind === 'file') return stamp(await fs.promises.stat(t.path, { bigint: true }));
    const entries = await fs.promises.readdir(t.path, { withFileTypes: true });
    const parts = await mapLimit(entries.filter((e) => !isScratchName(e.name, t.kind) && !e.isSymbolicLink()), STATS_AT_ONCE, async (e) => {
      const isDir = e.isDirectory();
      const label = `${isDir ? 'd' : 'f'}:${e.name}`;
      // The app and git write in dot folders all the time; no list counts what is in one until it is opened.
      if (isDir !== (t.kind === 'folder') || (isDir && e.name.startsWith('.'))) return label;
      // benign: it went away between the two calls, and that raises its own event
      const s = await fs.promises.stat(path.join(t.path, e.name), { bigint: true }).catch(() => null);
      return s ? `${label}:${stamp(s)}` : label;
    });
    return parts.sort().join('\n');
  } catch (e) {
    return isMissing(e) ? null : undefined;
  }
}

function report(t: Target, gone: boolean): void {
  for (const l of [...t.listeners]) {
    try { l.onChange({ gone }); } catch (e) { log('ERROR', 'WatchHub', 'a listener failed', { error: String(e) }); }
  }
}

async function check(t: Target): Promise<void> {
  if (t.holds > 0 || t.listeners.size === 0) return;
  const writes = t.writes;
  const now = await signature(t);
  if (now === undefined || t.holds > 0 || t.writes !== writes) return;
  if (t.seen === undefined) {
    const fresh = t.kind === 'file' && now !== null && Date.now() - Number(now.split(':')[0]) / 1e6 < FRESH_MS;
    t.seen = fresh ? 'half-written, perhaps' : now;
  }
  if (now === t.seen) { t.pending = null; return; }
  if (t.kind === 'file' || now === null) {
    if (t.pending?.now !== now) {
      t.pending = { now, since: Date.now() };
      if (t.steadyTimer) clearTimeout(t.steadyTimer);
      t.steadyTimer = setTimeout(() => { t.steadyTimer = null; void check(t); }, STEADY_MS);
      t.steadyTimer.unref?.();
      return;
    }
    // Timers may fire a little early.
    if (Date.now() - t.pending.since < STEADY_MS - 5) return;
  }
  t.pending = null;
  t.seen = now;
  report(t, now === null);
}

const inodeOf = (dir: string) => fs.promises.stat(dir, { bigint: true }).then((s) => s.ino, () => null);

function release(f: Folder): void {
  f.watcher?.close();
  f.watcher = null;
}

/** True when a watch was started just now. */
async function open(f: Folder): Promise<boolean> {
  const inode = holdsFolders ? await inodeOf(f.dir) : null;
  if (inode === null || f.closed) return false;
  try {
    const watcher = fs.watch(f.dir, { persistent: false }, (event, name) => {
      if (event === 'rename' && name !== null && plainName(name) === plainName(f.dir)) f.replaced = true;
      if (concerns(f, name)) hint(f);
    });
    watcher.on('error', () => { if (f.watcher === watcher) { release(f); plan(f, RETRY_MS, true); } });
    f.watcher = watcher;
    f.inode = inode;
    return true;
  } catch {
    return false; // benign: refused (too many watches, a network drive), so it is looked at every RETRY_MS instead
  }
}

async function look(f: Folder): Promise<void> {
  if (f.looking) { f.lookAgain = true; return; }
  f.looking = true;
  let began: number;
  let started = false;
  do {
    began = Date.now();
    f.lookAgain = false;
    // A watch stays on the folder it was opened on, silently, when that is moved away or replaced.
    if (f.watcher && (f.replaced || await inodeOf(f.dir) !== f.inode)) release(f);
    f.replaced = false;
    if (!f.watcher) started = await open(f);
    await Promise.all([...f.targets.values()].map((t) => check(t)));
  } while (f.lookAgain && !f.closed);
  f.looking = false;
  const atLeast = Math.min(LONGEST_WAIT_MS, (Date.now() - began) / LOOK_SHARE);
  if (!f.watcher) plan(f, Math.max(RETRY_MS, atLeast), true);
  else if (started) plan(f, ARMING_MS, true);
  else if ([...f.targets.values()].some((t) => t.kind === 'folder')) plan(f, Math.max(SUBFOLDERS_MS, atLeast), true);
}

/** `routine`: not because of an event, so it never puts off a look an event asked for. */
function plan(f: Folder, ms: number, routine = false): void {
  if (f.closed || (routine && f.hintedAt !== null)) return;
  if (f.timer) clearTimeout(f.timer);
  f.timer = setTimeout(() => { f.timer = null; f.hintedAt = null; void look(f); }, ms);
  f.timer.unref?.();
}

function hint(f: Folder): void {
  f.hintedAt ??= Date.now();
  plan(f, Math.max(0, Math.min(QUIET_MS, f.hintedAt + MAX_WAIT_MS - Date.now())));
}

// macOS may spell an accented name differently from the path the caller gave.
const plainName = (p: string) => path.basename(p).normalize().toLowerCase();

function concerns(f: Folder, raw: string | null): boolean {
  if (raw === null) return true;
  const name = plainName(raw);
  if (name === plainName(f.dir)) return true; // the folder itself was moved or deleted
  return [...f.targets.values()].some((t) => (t.kind === 'file' ? plainName(t.path) === name : !isScratchName(name, t.kind)));
}

const folderOf = (absPath: string, kind: WatchKind) => (kind === 'file' ? path.dirname(absPath) : absPath);

/** Works for a path that is not there yet. Returns the way to stop. */
export function watchPath(absPath: string, kind: WatchKind, onChange: OnChange): () => void {
  const dir = folderOf(absPath, kind);
  let f = folders.get(dir);
  if (!f) {
    f = { dir, targets: new Map(), watcher: null, inode: null, timer: null, hintedAt: null, looking: false, lookAgain: false, replaced: false, closed: false };
    folders.set(dir, f);
  }
  const folder = f;
  const key = `${kind}:${absPath}`;
  let t = folder.targets.get(key);
  if (!t) {
    t = { path: absPath, kind, listeners: new Set(), seen: undefined, pending: null, steadyTimer: null, holds: 0, writes: 0 };
    folder.targets.set(key, t);
  }
  const target = t;
  const listener = { onChange };
  target.listeners.add(listener);
  void look(folder);
  return () => {
    if (!target.listeners.delete(listener) || target.listeners.size > 0) return;
    if (target.steadyTimer) clearTimeout(target.steadyTimer);
    folder.targets.delete(key);
    if (folder.targets.size === 0) close(folder);
  };
}

function close(f: Folder): void {
  f.closed = true;
  if (f.timer) clearTimeout(f.timer);
  for (const t of f.targets.values()) { t.listeners.clear(); if (t.steadyTimer) clearTimeout(t.steadyTimer); }
  release(f);
  if (folders.get(f.dir) === f) folders.delete(f.dir);
}

/** Runs the app's own write of a file without reporting it as a change. `absPath` is the file's real path. */
export async function ownWrite<T>(absPath: string, work: () => Promise<T>): Promise<T> {
  const folder = folders.get(path.dirname(absPath));
  const t = folder?.targets.get(`file:${absPath}`);
  if (!folder || !t) return work();
  t.holds++;
  try {
    const result = await work();
    const written = await signature(t);
    if (written !== undefined) { t.seen = written; t.pending = null; }
    return result;
  } finally {
    t.writes++;
    t.holds--;
    hint(folder);
  }
}

/** Looks at everything on screen, for changes no event announced (a network drive, a computer that slept). */
export function recheckAll(): void {
  for (const f of folders.values()) void look(f);
}

export function stopAll(): void {
  for (const f of [...folders.values()]) close(f);
}

/** Test only: Windows' way of looking, on any machine. */
export function __holdFoldersForTest(yes: boolean): void { holdsFolders = yes; }

/** One watch per key however many screens ask for it, stopped when the last one leaves. A screen is a window or phone id. */
export class WatchCounts {
  private readonly entries = new Map<string, { screens: Map<number, number>; stop: () => void }>();

  add(key: string, screen: number, start: (screens: () => number[]) => () => void): void {
    let entry = this.entries.get(key);
    if (!entry) {
      const screens = new Map<number, number>();
      entry = { screens, stop: start(() => [...screens.keys()]) };
      this.entries.set(key, entry);
    }
    entry.screens.set(screen, (entry.screens.get(screen) ?? 0) + 1);
  }

  remove(key: string, screen: number, all = false): void {
    const entry = this.entries.get(key);
    if (!entry?.screens.has(screen)) return;
    const left = all ? 0 : entry.screens.get(screen)! - 1;
    if (left > 0) { entry.screens.set(screen, left); return; }
    entry.screens.delete(screen);
    if (entry.screens.size > 0) return;
    this.entries.delete(key);
    entry.stop();
  }

  /** The window or phone went away without saying so. */
  drop(screen: number): void { for (const key of [...this.entries.keys()]) this.remove(key, screen, true); }

  keysOf(screen: number): string[] { return [...this.entries].filter(([, e]) => e.screens.has(screen)).map(([k]) => k); }

  clear(): void { for (const e of this.entries.values()) e.stop(); this.entries.clear(); }
}
