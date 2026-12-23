// Watchers behind docComments:watch/:unwatch, one per comments folder, loose sidecar or native file,
// refcounted and closed as soon as the last subscriber leaves. The push goes to every client
// unfiltered; this module only decides when to fire.
import chokidar, { FSWatcher } from 'chokidar';
import { promises as fs } from 'fs';
import path from 'path';
import type { CommentsWatchTarget } from './doc-comments-store';

// Coalesces several file events (a burst of replies) into one push.
const DEBOUNCE_MS = 300;

interface Entry {
  watcher: FSWatcher | null;
  refs: Map<number, number>; // subscriberId -> refcount
  // The realpathed project root, sent on every push; undefined for a loose sidecar.
  projectRoot: string | undefined;
  // Per source path, so one file's change never swallows another's.
  timers: Map<string, ReturnType<typeof setTimeout>>;
  // Set when torn down while still starting; a replacement entry under the same key is not this one.
  stopped: boolean;
  /** A 'document' entry's source path as its subscribers named it (nudgeDocumentComments). */
  documentSourcePath?: string;
  // macOS start-gap reconcile: pending timers, and each sidecar's mtime when it was last pushed by it.
  reconcileTimers: ReturnType<typeof setTimeout>[];
  reconciledMtimes: Map<string, number>;
  // Source paths chokidar itself has reported — never re-pushed by reconcile.
  delivered: Set<string>;
}

// `projectRoot` distinguishes two watched projects that share a relative path.
let emit: ((sourcePath: string, projectRoot: string | undefined) => void) | null = null;
const entries = new Map<string, Entry>(); // canonical watch key -> entry

// A 'document' watch can name any tracked file, so their count is capped (inotify handles are limited
// per user). Past the cap a new one gets `{ok:false}`: list and add still work, only the push is lost.
const MAX_DOCUMENT_WATCHERS = 32;

function documentWatcherCount(): number {
  let n = 0;
  for (const k of entries.keys()) if (k.startsWith('document:')) n++;
  return n;
}

/** Set once at startup; ipc-handlers owns who hears it. */
export function initDocCommentsWatcher(onChange: (sourcePath: string, projectRoot: string | undefined) => void): void {
  emit = onChange;
}

function keyFor(target: CommentsWatchTarget): string {
  if (target.kind === 'project') return `project:${target.commentsDir}`;
  // Keyed apart from a sidecar watch so the two can never collide.
  if (target.kind === 'document') return `document:${target.absolutePath}`;
  return `fallback:${target.sidecarPath}`;
}

/** `<commentsDir>/<rel>.json` back to the source's project-relative path; null if it is not one. */
function sourcePathFor(commentsDir: string, absPath: string): string | null {
  const rel = path.relative(commentsDir, absPath);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !rel.endsWith('.json')) return null;
  // Forward slashes: every subscriber names `docs/live.md`, and Windows would give `docs\live.md`.
  return rel.slice(0, -'.json'.length).split(path.sep).join('/');
}

function scheduleChange(entry: Entry, sourcePath: string): void {
  const existing = entry.timers.get(sourcePath);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    entry.timers.delete(sourcePath);
    emit?.(sourcePath, entry.projectRoot);
  }, DEBOUNCE_MS);
  timer.unref?.();
  entry.timers.set(sourcePath, timer);
}

/** First subscriber starts the watcher. A start failure only costs the push (the pane still re-lists),
 *  so it never throws. */
export async function watchComments(target: CommentsWatchTarget, subscriberId: number): Promise<{ ok: boolean }> {
  const key = keyFor(target);
  let entry = entries.get(key);
  if (entry) {
    entry.refs.set(subscriberId, (entry.refs.get(subscriberId) ?? 0) + 1);
    return { ok: entry.watcher !== null };
  }
  // Only a new 'document' key counts against the cap.
  if (target.kind === 'document' && documentWatcherCount() >= MAX_DOCUMENT_WATCHERS) {
    return { ok: false };
  }
  entry = {
    watcher: null,
    refs: new Map([[subscriberId, 1]]),
    timers: new Map(),
    stopped: false,
    reconcileTimers: [],
    reconciledMtimes: new Map(),
    delivered: new Set(),
    projectRoot: target.kind === 'project' || target.kind === 'document' ? target.projectRoot : undefined,
    documentSourcePath: target.kind === 'document' ? target.sourcePath : undefined,
  };
  // Registered before the async start, so a concurrent call refcounts this entry.
  entries.set(key, entry);
  // A Word/Excel target watches the file itself.
  const watchPath = target.kind === 'project' ? target.commentsDir : target.kind === 'document' ? target.absolutePath : target.sidecarPath;
  // The comments folder is created first: a first comment makes several folders at once, faster than
  // chokidar can arm a watch on a root that did not exist.
  if (target.kind === 'project') {
    try { await fs.mkdir(target.commentsDir, { recursive: true }); }
    catch { /* best-effort — a failed mkdir here still lets list()/add() work; only the push degrades */ }
  }
  try {
    const watcher = chokidar.watch(watchPath, {
      ignoreInitial: true,
      followSymlinks: false,
      // The request queue's `.pending/` files live in this tree and are not comment changes.
      // A function because chokidar 4+ matches no globs. Relative to the watched folder, so a project that itself
      // lives under some folder named .pending is still watched.
      ignored: target.kind === 'project'
        ? (p: string) => path.relative(target.commentsDir, p).split(/[\\/]/).includes('.pending')
        : undefined,
      // Well under chokidar's 2000ms default: the request queue's response time pays for it.
      awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
    });
    await new Promise<void>((resolve) => {
      watcher.once('ready', () => resolve());
      watcher.once('error', () => resolve());
    });
    if (entry.stopped) { await watcher.close(); return { ok: false }; }
    watcher.on('all', (_event: string, absPath: string) => {
      if (target.kind === 'project') {
        const sourcePath = sourcePathFor(target.commentsDir, absPath);
        if (sourcePath !== null) {
          entry!.delivered.add(sourcePath);
          scheduleChange(entry!, sourcePath);
        }
      } else {
        scheduleChange(entry!, target.sourcePath);
      }
    });
    // An unhandled 'error' on an EventEmitter throws — degrade instead.
    watcher.on('error', () => { /* keep last-known state; no live refresh */ });
    entry.watcher = watcher;
    if (target.kind === 'project' && reconcilePlatform === 'darwin') {
      const startedAtMs = Date.now() - RECONCILE_MTIME_SLACK_MS;
      for (const delay of RECONCILE_DELAYS_MS) {
        const t = setTimeout(() => {
          if (entry!.stopped || entry!.watcher !== watcher) return;
          void reconcileMissedChanges(watcher, target.commentsDir, startedAtMs, entry!.reconciledMtimes,
            entry!.delivered, (sourcePath) => scheduleChange(entry!, sourcePath)).catch(() => { /* best-effort */ });
        }, delay);
        t.unref?.();
        entry.reconcileTimers.push(t);
      }
    }
    return { ok: true };
  } catch {
    // Subscribers stay registered; there is just no push.
    return { ok: false };
  }
}

function closeEntry(key: string, entry: Entry): void {
  entry.stopped = true;
  entries.delete(key);
  for (const t of entry.timers.values()) clearTimeout(t);
  for (const t of entry.reconcileTimers) clearTimeout(t);
  entry.reconcileTimers = [];
  entry.timers.clear();
  void entry.watcher?.close().catch(() => { /* already dead */ });
}

/** A comment changed inside an Office editor holding this (real) path: reading views re-read it now
 *  rather than after its autosave. */
export function nudgeDocumentComments(absolutePath: string): void {
  const entry = entries.get(`document:${absolutePath}`);
  if (entry?.documentSourcePath !== undefined) scheduleChange(entry, entry.documentSourcePath);
}

/** Drop one subscription; closes the watcher once the last one is gone. */
export function unwatchComments(target: CommentsWatchTarget, subscriberId: number): void {
  const key = keyFor(target);
  const entry = entries.get(key);
  if (!entry) return;
  const n = (entry.refs.get(subscriberId) ?? 0) - 1;
  if (n > 0) entry.refs.set(subscriberId, n);
  else entry.refs.delete(subscriberId);
  if (entry.refs.size === 0) closeEntry(key, entry);
}

/** A window or socket died without unwatching. */
export function dropDocCommentsSubscriber(subscriberId: number): void {
  for (const [key, entry] of entries) {
    if (entry.refs.delete(subscriberId) && entry.refs.size === 0) closeEntry(key, entry);
  }
}

// --- macOS start gap ---------------------------------------------------------
// FSEvents starts delivering a moment after chokidar says 'ready', so a sub-folder made in that gap (a
// project's first comment on `docs/x.md`) is never watched, and nothing in it refreshes again. The tree
// is re-checked a few times: unwatched folders are added and missed changes pushed once.
const RECONCILE_DELAYS_MS = [250, 1_000, 3_000, 8_000];
// mtimes can trail Date.now() slightly.
const RECONCILE_MTIME_SLACK_MS = 2_000;
// Still this long before a change counts as missed: past chokidar's 500ms awaitWriteFinish.
const RECONCILE_STABLE_MS = 1_500;
const reconcilePlatform: NodeJS.Platform = process.platform;

interface ReconcilableWatcher {
  getWatched(): Record<string, string[]>;
  add(paths: string | string[]): unknown;
}

/** One reconcile pass. Exported for its test; scheduled on macOS only. */
export async function reconcileMissedChanges(
  watcher: ReconcilableWatcher,
  commentsDir: string,
  startedAtMs: number,
  reconciledMtimes: Map<string, number>,
  delivered: ReadonlySet<string>,
  onChange: (sourcePath: string) => void,
  nowMs: number = Date.now(),
): Promise<void> {
  const watchedDirs = new Set(Object.keys(watcher.getWatched()).map((d) => path.resolve(d)));
  const walk = async (dir: string): Promise<void> => {
    let names: import('fs').Dirent[];
    try { names = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      const abs = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (d.name === '.pending') continue; // never watched (F20) — see watchComments' `ignored`
        if (!watchedDirs.has(path.resolve(abs))) watcher.add(abs);
        await walk(abs);
      } else if (d.isFile() && d.name.endsWith('.json')) {
        let mtimeMs: number;
        try { mtimeMs = (await fs.stat(abs)).mtimeMs; } catch { continue; }
        if (mtimeMs < startedAtMs || reconciledMtimes.get(abs) === mtimeMs) continue;
        // A write chokidar is still holding or already delivered is not missed (it would push twice).
        if (nowMs - mtimeMs < RECONCILE_STABLE_MS) continue;
        const sourcePath = sourcePathFor(commentsDir, abs);
        if (sourcePath === null || delivered.has(sourcePath)) continue;
        reconciledMtimes.set(abs, mtimeMs);
        onChange(sourcePath);
      }
    }
  };
  await walk(commentsDir);
}

/** Test helper: tear everything down between cases. */
export function __resetDocCommentsWatcherForTest(): void {
  for (const [key, entry] of entries) closeEntry(key, entry);
  emit = null;
}
