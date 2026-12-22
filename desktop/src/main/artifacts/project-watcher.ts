// Project watcher: makes the artifact pane react to EXTERNAL changes. Watchers are refcounted per canonical root by
// webContents id (many windows share projects), and parked for WATCH_GRACE_MS after the last ref. Events are
// by:'external', never 'agent': a filesystem watcher cannot know who wrote.
import chokidar, { FSWatcher } from 'chokidar';
import fs, { Stats } from 'fs';
import os from 'os';
import path from 'path';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { readSidecarShared } from './artifact-store';

export type ExternalChangeKind = 'edit' | 'add' | 'remove';

export interface ExternalChangeEvent {
  projectRoot: string;          // as the subscriber passed it (not canonicalized)
  artifactId: string | null;    // tracked sidecar id, or canonical relative path
  kind: ExternalChangeKind;
  by: 'external';
}

// Copy of discovery's SKIP_DIRS (walk-stops there, per-path predicates here); a test compares the sets.
export const WATCH_SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.cache',
  'venv', '__pycache__', 'target', 'bin', 'obj', 'vendor', 'Pods', '.terraform',
  'AppData', 'Application Data', '$Recycle.Bin', 'System Volume Information',
]);

// Matches discovery MAX_DEPTH.
const WATCH_DEPTH = 6;
// Home gets a shallow watch: six levels cost ~250k inotify watches and a main-thread freeze. Deeper files still list
// and open but do not live-refresh.
const HOME_WATCH_DEPTH = 2;

/** chokidar depth for a root. Exported for tests. */
export function watchDepthFor(projectRoot: string, home: string = os.homedir()): number {
  return canonicalize(projectRoot, null) === canonicalize(home, null) ? HOME_WATCH_DEPTH : WATCH_DEPTH;
}

// Sweep expired own-write markers past this size; unwatched paths are never echoed.
const OWN_WRITES_SWEEP_AT = 512;

// Must exceed chokidar's awaitWriteFinish (500ms) with margin, or saves echo back as external.
const OWN_WRITE_TTL_MS = 2500;

/** Ignored: skip dirs, dot-directories and *.tmp (the save's atomic sibling). */
export function isWatchIgnoredPath(root: string, absPath: string): boolean {
  const canonRoot = canonicalize(root, null);
  const canon = canonicalize(absPath, null);
  if (canon === canonRoot) return false; // the root itself is always watchable
  const rel = canon.startsWith(canonRoot + '/') ? canon.slice(canonRoot.length + 1) : canon;
  const segments = rel.split('/');
  const base = segments[segments.length - 1] ?? '';
  if (base.endsWith('.tmp')) return true;
  // Skip rules apply to directory segments only, so dotFILES stay visible.
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (seg.startsWith('.') || WATCH_SKIP_DIRS.has(seg)) return true;
  }
  return false;
}

// Process-wide and under libuv's four workers, so probes leave workers for IPC reads.
const MAX_REPO_PROBES = 2;
interface RepoProbe {
  owner: object;
  dir: string;
  done: (nested: boolean) => void;
}
const repoProbeQueue = new Set<RepoProbe>();
let activeRepoProbes = 0;

function pumpRepoProbes(): void {
  while (activeRepoProbes < MAX_REPO_PROBES && repoProbeQueue.size) {
    const probe = repoProbeQueue.values().next().value!;
    repoProbeQueue.delete(probe);
    activeRepoProbes++;
    // Hold the slot until the real access settles, even after the owner closes.
    void fs.promises.access(path.join(probe.dir, '.git')).then(
      () => true,
      // Fail open: a transient provider error must not disable refresh for good.
      () => false,
    ).then(probe.done).catch(() => { /* owner closed or watcher unavailable */ })
      .finally(() => { activeRepoProbes--; pumpRepoProbes(); });
  }
}

// chokidar's end-of-scan cleanup removes entries absent from its filtered snapshot: do not re-add a deferred directory
// until every parent scan has finished.
function parentScanBarrier(watcher: FSWatcher) {
  const scans = new Map<string, Set<Promise<void>>>();
  const finishes = new Set<() => void>();
  let stopped = false;
  const readdirp = watcher._readdirp.bind(watcher);
  watcher._readdirp = (dir, options) => {
    if (stopped || watcher.closed) return;
    const key = canonicalize(dir, null);
    const pending = scans.get(key) ?? new Set<Promise<void>>();
    scans.set(key, pending);
    let resolve!: () => void;
    const done = new Promise<void>((r) => { resolve = r; });
    pending.add(done);
    const stream = readdirp(dir, options);
    const finish = () => {
      stream?.removeListener('end', finish);
      stream?.removeListener('close', finish);
      stream?.removeListener('error', finish);
      finishes.delete(finish);
      pending.delete(done);
      if (!pending.size) scans.delete(key);
      // Continuations run after all synchronous end listeners, including that removal pass.
      resolve();
    };
    finishes.add(finish);
    if (!stream) finish();
    else {
      stream.once('end', finish);
      stream.once('close', finish);
      stream.once('error', finish);
    }
    return stream;
  };
  return {
    async run(dir: string, action: () => Promise<unknown>): Promise<void> {
      const key = canonicalize(path.dirname(dir), null);
      // Another scan can start meanwhile: recheck after every await.
      while (!stopped) {
        const pending = scans.get(key);
        if (!pending?.size) { await action(); return; }
        await Promise.all([...pending]);
      }
    },
    stop(): void {
      stopped = true;
      for (const finish of [...finishes]) finish();
      scans.clear();
    },
  };
}

function repoWatchFilter(root: string, depth: number, readd: (dir: string, initial: boolean, dirDepth: number, allow: () => void) => Promise<unknown>) {
  const canonRoot = canonicalize(root, null);
  const cache = new Map<string, boolean | 'pending'>();
  const owner = {};
  // Initial-vs-live comes from the parent's scan, not the root ready event.
  const initialScans = new Set<string>([canonRoot]);
  let stopped = false;

  return {
    ignored(p: string, stats?: Stats): boolean {
      if (stopped || isWatchIgnoredPath(root, p)) return true;
      const canon = canonicalize(p, null);
      if (canon === canonRoot) return false;
      const rel = path.relative(root, p);
      if (rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return true;
      const segments = rel.split(path.sep);
      // Second root-relative depth boundary, whichever path chokidar used to add.
      if (segments.length - (stats?.isDirectory() ? 0 : 1) > depth) return true;
      const cached = cache.get(canon);
      if (cached !== undefined) return cached !== false;
      // Raw events have no stats: let chokidar stat them.
      if (!stats?.isDirectory()) return false;
      const base = segments[segments.length - 1];
      if (base.startsWith('.') || WATCH_SKIP_DIRS.has(base)) return true;
      cache.set(canon, 'pending');
      const initial = initialScans.has(canonicalize(path.dirname(p), null));
      if (initial) initialScans.add(canon);
      repoProbeQueue.add({ owner, dir: p, done: (nested) => {
        if (stopped) return;
        if (nested) { cache.set(canon, true); initialScans.delete(canon); return; }
        // Stays pending through parent cleanup, without holding a probe slot.
        void readd(p, initial, segments.length, () => cache.set(canon, false)).catch(() => { /* no live refresh */ })
          .finally(() => initialScans.delete(canon));
      } });
      pumpRepoProbes();
      // true defers traversal; a returned Promise would be truthy and silently disable refresh.
      return true;
    },
    ready(): void { initialScans.delete(canonRoot); },
    stop(): void {
      stopped = true;
      for (const probe of repoProbeQueue) if (probe.owner === owner) repoProbeQueue.delete(probe);
      cache.clear();
      initialScans.clear();
    },
  };
}

interface WatchEntry {
  watcher: FSWatcher | null;
  stopProbes?: () => void;
  cancelStart?: () => void;
  // webContents id -> count; one window can hold two hosts on a project.
  refs: Map<number, number>;
  stopped: boolean;
  // Set only while parked with no subscribers.
  graceTimer: ReturnType<typeof setTimeout> | null;
  graceAt: number | null;
  // chokidar threw. Unlike watcher === null, which is also normal during the initial walk.
  failed: boolean;
}

// Rebuilding a watcher re-walks the tree and stalls main for hundreds of ms, and tab switches unsubscribe, so it is
// parked instead.
const WATCH_GRACE_MS = 60_000;
let graceMs = WATCH_GRACE_MS;

// Bounds parked watchers (inotify handles are capped per user).
const MAX_GRACE_ENTRIES = 4;

const entries = new Map<string, WatchEntry>();          // canonical root → entry
// Test-only: proves parked watchers are reused.
let watchersStarted = 0;
const ownWrites = new Map<string, number>();            // canonical abs path → expiry
const sidecarIdCache = new Map<string, { at: number; ids: Map<string, string> }>();
const SIDECAR_CACHE_TTL_MS = 5000;

// The sink gets the root's subscriber ids so only those windows receive changes.
let emit: ((evt: ExternalChangeEvent, subscriberIds: number[]) => void) | null = null;

export function initProjectWatchers(onChange: (evt: ExternalChangeEvent, subscriberIds: number[]) => void): void {
  emit = onChange;
}

/** Suppresses the watcher's echo of the app's own write. */
export function noteOwnWrite(absPath: string): void {
  if (ownWrites.size >= OWN_WRITES_SWEEP_AT) {
    const now = Date.now();
    for (const [p, expiry] of ownWrites) if (now >= expiry) ownWrites.delete(p);
  }
  ownWrites.set(canonicalize(absPath, null), Date.now() + OWN_WRITE_TTL_MS);
}

/** Test only. */
export function __ownWritesHeld(): number {
  return ownWrites.size;
}

/** Drop the path-to-id map after a sidecar write. */
export function invalidateSidecarIdCache(projectRoot: string): void {
  sidecarIdCache.delete(canonicalize(projectRoot, null));
}

// Tracked ids are sidecar ids, not paths; without this the renderer never matches the event.
async function resolveArtifactId(projectRoot: string, absPath: string): Promise<string | null> {
  const canonRoot = canonicalize(projectRoot, null);
  const canonAbs = canonicalize(absPath, null);
  let cached = sidecarIdCache.get(canonRoot);
  if (!cached || Date.now() - cached.at > SIDECAR_CACHE_TTL_MS) {
    const ids = new Map<string, string>();
    try {
      const sidecar = await readSidecarShared(projectRoot);
      if (sidecar && !('corrupted' in sidecar)) {
        for (const a of sidecar.artifacts) {
          const p = a.kind === 'internal' ? path.join(projectRoot, a.path) : a.absolutePath;
          if (p) ids.set(canonicalize(p, null), a.id);
        }
      }
    } catch {
      // Unreadable sidecar: treat everything as discovered.
    }
    cached = { at: Date.now(), ids };
    sidecarIdCache.set(canonRoot, cached);
  }
  const tracked = cached.ids.get(canonAbs);
  if (tracked) return tracked;
  // A discovered file's id is its canonical relative path.
  return canonAbs.startsWith(canonRoot + '/') ? canonAbs.slice(canonRoot.length + 1) : null;
}

/** A watch failure degrades to no live refresh. */
export async function watchProject(projectRoot: string, subscriberId: number): Promise<{ ok: boolean }> {
  const key = canonicalize(projectRoot, null);
  let entry = entries.get(key);
  if (entry) {
    if (entry.graceTimer) { clearTimeout(entry.graceTimer); entry.graceTimer = null; entry.graceAt = null; }
    entry.refs.set(subscriberId, (entry.refs.get(subscriberId) ?? 0) + 1);
    return { ok: entry.watcher !== null };
  }
  entry = { watcher: null, refs: new Map([[subscriberId, 1]]), stopped: false, graceTimer: null, graceAt: null, failed: false };
  // Registered before the async start, so a concurrent call refcounts it instead of starting a second.
  entries.set(key, entry);
  try {
    // Nested repos are skipped, as in discovery (walking them is very expensive). So a tracked file inside one does
    // not live-refresh on an OUTSIDE edit.
    const filter = repoWatchFilter(projectRoot, watchDepthFor(projectRoot), async (dir, initial, dirDepth, allow) => {
      if (entry.stopped || watcher.closed) return;
      // Internal chokidar API: public add() treats the path as an initial scan (silencing populated new directories)
      // and resets depth. _incrReadyCount mirrors add()'s accounting so 'ready' cannot fire early.
      watcher._incrReadyCount();
      await barrier.run(dir, async () => {
        if (entry.stopped || watcher.closed) return;
        allow();
        const result = await watcher._nodeFsHandler._addToNodeFs(dir, initial, undefined, dirDepth);
        if (result) watcher._emitReady();
      });
    });
    entry.stopProbes = filter.stop;
    const watcher = chokidar.watch(projectRoot, {
      ignored: filter.ignored,
      ignoreInitial: true,
      followSymlinks: false,
      depth: watchDepthFor(projectRoot),
      awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
    });
    // Installed before chokidar's first _readdirp.
    const barrier = parentScanBarrier(watcher);
    entry.stopProbes = () => { filter.stop(); barrier.stop(); };
    watchersStarted++;
    // 'error' resolves too, so the IPC reply cannot hang.
    await new Promise<void>((resolve) => {
      // Shutdown must not wait on a parent scan.
      entry.cancelStart = resolve;
      watcher.once('ready', () => { filter.ready(); resolve(); });
      watcher.once('error', () => resolve());
    });
    entry.cancelStart = undefined;
    // All subscribers left during the wait.
    if (entry.stopped) { await watcher.close(); return { ok: false }; }
    watcher.on('all', (event: string, absPath: string) => {
      void handleFsEvent(projectRoot, event, absPath);
    });
    // An unhandled 'error' event throws.
    watcher.on('error', () => { /* keep last-known state; no live refresh */ });
    entry.watcher = watcher;
    return { ok: true };
  } catch {
    // Marked failed so parking does not cache it.
    entry.stopProbes?.();
    entry.failed = true;
    return { ok: false };
  }
}

async function handleFsEvent(projectRoot: string, event: string, absPath: string): Promise<void> {
  let kind: ExternalChangeKind;
  if (event === 'change') kind = 'edit';
  else if (event === 'add') kind = 'add';
  else if (event === 'unlink') kind = 'remove';
  else return; // addDir/unlinkDir carry no artifact identity
  const canon = canonicalize(absPath, null);
  const expiry = ownWrites.get(canon);
  if (expiry) {
    if (Date.now() < expiry) return; // the app's own write echoing back
    ownWrites.delete(canon);
  }
  const artifactId = await resolveArtifactId(projectRoot, absPath);
  const subscribers = entries.get(canonicalize(projectRoot, null))?.refs.keys() ?? [];
  emit?.({ projectRoot, artifactId, kind, by: 'external' }, [...subscribers]);
}

export function unwatchProject(projectRoot: string, subscriberId: number): void {
  const key = canonicalize(projectRoot, null);
  const entry = entries.get(key);
  if (!entry) return;
  const count = entry.refs.get(subscriberId) ?? 0;
  if (count <= 1) entry.refs.delete(subscriberId);
  else entry.refs.set(subscriberId, count - 1);
  if (entry.refs.size === 0) parkEntry(key, entry);
}

function parkEntry(key: string, entry: WatchEntry): void {
  if (entry.graceTimer) return;    // already parked
  // Never park a failed entry: it would block recovery for the grace period. A still-starting one does park, so the
  // walk is not restarted.
  if (entry.failed) { closeEntry(key, entry); return; }
  entry.graceAt = Date.now();
  entry.graceTimer = setTimeout(() => closeEntry(key, entry), graceMs);
  // The parked watcher's handles still hold the process: stopProjectWatchers() handles quit.
  entry.graceTimer.unref?.();
  const parked = [...entries].filter(([, e]) => e.graceTimer !== null);
  if (parked.length <= MAX_GRACE_ENTRIES) return;
  parked.sort((a, b) => (a[1].graceAt ?? 0) - (b[1].graceAt ?? 0));
  for (const [k, e] of parked.slice(0, parked.length - MAX_GRACE_ENTRIES)) closeEntry(k, e);
}

/** A dead renderer never unwatches: drop all its refs. */
export function dropSubscriber(subscriberId: number): void {
  for (const [key, entry] of entries) {
    if (entry.refs.delete(subscriberId) && entry.refs.size === 0) parkEntry(key, entry);
  }
}

function closeEntry(key: string, entry: WatchEntry): void {
  entry.stopped = true;
  entry.stopProbes?.();
  entry.cancelStart?.();
  if (entry.graceTimer) { clearTimeout(entry.graceTimer); entry.graceTimer = null; }
  entry.graceAt = null;
  entries.delete(key);
  void entry.watcher?.close().catch(() => { /* already dead */ });
}

/** Shutdown: parked watchers live with zero windows and their handles are ref'd. */
export function stopProjectWatchers(): void {
  for (const [key, entry] of entries) closeEntry(key, entry);
}

/** Test only. */
export function __resetProjectWatchersForTest(): void {
  for (const [key, entry] of entries) closeEntry(key, entry);
  ownWrites.clear();
  sidecarIdCache.clear();
  graceMs = WATCH_GRACE_MS;
  watchersStarted = 0;
  emit = null;
}

/** Test only. */
export function __setWatchGraceMsForTest(ms: number): void { graceMs = ms; }

/** Test only. */
export function __watchersStartedForTest(): number { return watchersStarted; }
