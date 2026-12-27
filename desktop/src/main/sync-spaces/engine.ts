// desktop/src/main/sync-spaces/engine.ts
// Watch → debounce → sync (pull-then-push) per space, plus a poll loop as the fallback for
// SyncHub signals. Single-flight per space: a change mid-sync queues one follow-up.
import chokidar, { FSWatcher } from 'chokidar';
import fs, { type Stats } from 'fs';
import path from 'path';
import type { PushOnlyOptions, PullResult, SpaceSyncEvent, SyncSpace, SyncTransport } from './types';
import { DEFAULT_IGNORED_DIR_NAMES } from './guards';
import { REPO_CORRUPT_ERROR_CODE, REPO_REPAIR_FAILED_ERROR_CODE } from '../sync-error-classifier';
import { formatBytes, formatMbWhole } from '../../shared/format-bytes';

interface EngineOpts {
  debounceMs?: number;  // default 15s
  pollMs?: number;      // default 120s; 0 disables
  sizeWarnBytes?: number; // default 500MB; injectable so tests can use a low threshold
  watchBudget?: number; // default WATCH_BUDGET; injectable so tests can use a low one
  onEvent: (e: SpaceSyncEvent) => void;
  // Creates the space's remote when a cycle finds none. MUST throw a plain-language error:
  // syncSpace surfaces it verbatim.
  ensureProvisioned?: (space: SyncSpace) => Promise<void>;
  // Runs before every pull/push cycle; a throw stops the cycle. service.ts refuses a PUBLIC
  // GitHub repo here (cached, so cheap).
  verifyBeforeSync?: (space: SyncSpace) => Promise<void>;
  // The GitHub BACKUP mode (after the switch to the Mesh): every cycle only pushes to its own branch. WHY here and not in the transport alone: the engine is what calls `pull`, and in this
  // mode it must never be called (a pull merges, and old and new sync must never run side by side). The visibility check moves into the push (`verifyBeforePush`), where it runs on every push.
  pushOnly?: PushOnlyOptions;
}

// Warn once per launch when a space's hidden history exceeds this. Never automate a
// force-push or peer re-clone to compact it.
const SIZE_WARN_BYTES = 500 * 1024 * 1024;

// Most files and folders one space may live-watch. On Linux watches come from a per-user
// pool shared with other apps. Past this the space is poll-only. Keep well above
// MAX_IMPORT_FILE_COUNT (20k).
const WATCH_BUDGET = 50_000;

interface SpaceState {
  space: SyncSpace;
  // null = poll-only: over WATCH_BUDGET, or the watcher failed to start.
  watcher: FSWatcher | null;
  // Folders that never sync (relative, '/'-separated). Replaced wholesale, never mutated, so
  // the live `ignored` closure only reads a complete set.
  ignoredDirs: Set<string>;
  // A folder or .gitignore appeared since the last refresh: re-ask the
  // transport after the next sync (see refreshIgnoredDirs).
  ignoredDirty: boolean;
  // Approximate live watch count (initial scan + adds − removals) for the budget.
  watchCount: number;
  debounce: ReturnType<typeof setTimeout> | null;
  syncing: boolean;
  rerun: boolean;
  // In-flight sync, awaited by stop(): on Windows the git subprocesses' handles block
  // directory removal.
  current: Promise<void> | null;
}

// Always-skipped paths (either slash style). `.json.lock` dirs are cas-write.ts's short-lived
// locks: on Windows chokidar racing their rmdir throws EPERM and shows "Couldn't sync".
// NOT bare `.lock`: Cargo.lock and friends must still sync.
const WATCH_IGNORED = [/(^|[\\/])\.youcoded([\\/]|$)/, /(^|[\\/])node_modules([\\/]|$)/, /(^|[\\/])\.git([\\/]|$)/, /\.json\.lock([\\/]|$)/];

/** Should the watcher skip `absPath`? Each watched entry costs an OS watch; the watcher only
 *  accelerates the poll, so skipping can delay a change, never lose it. The DEFAULT_IGNORES
 *  name check applies to the last segment only if it is a folder (a file named `build` still
 *  syncs). A `.gitignore` re-include like `!build/` syncs on the poll. Pure, for tests. */
export function isOutOfWatchScope(root: string, ignoredDirs: ReadonlySet<string>, absPath: string, stats?: Stats, skipNames: ReadonlySet<string> = DEFAULT_IGNORED_DIR_NAMES): boolean {
  if (WATCH_IGNORED.some(re => re.test(absPath))) return true;
  const rel = path.relative(root, absPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false; // the root itself, or outside it
  const segments = rel.split(/[\\/]/);
  let prefix = '';
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    prefix = prefix ? `${prefix}/${seg}` : seg;
    if (ignoredDirs.has(prefix)) return true;
    const isFolder = i < segments.length - 1 || !!stats?.isDirectory();
    if (isFolder && skipNames.has(seg)) return true;
  }
  return false;
}

export class SpaceSyncEngine {
  private states = new Map<string, SpaceState>();
  // Latch set in stop(): an addSpace() still awaiting 'ready' must close its watcher instead
  // of registering it, or it keeps syncing after sync is turned off.
  private stopped = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private debounceMs: number;
  private pollMs: number;
  private sizeWarnBytes: number;
  private ensureProvisioned?: (space: SyncSpace) => Promise<void>;
  private verifyBeforeSync?: (space: SyncSpace) => Promise<void>;
  // Large-history warning: once per launch per space.
  private warnedLargeSpaces = new Set<string>();
  // One heal attempt per space per LAUNCH: a second corruption is not crash damage, and
  // retrying at poll cadence would loop.
  private healedSpaces = new Set<string>();
  // Over-cap files already reported: they are re-detected every sync, and re-emitting would
  // push useful events out of the service's buffer.
  private reportedOversize = new Map<string, Set<string>>();
  private watchBudget: number;
  // One "too big to watch" notice per space per launch.
  private warnedUnwatched = new Set<string>();
  private onEvent: (e: SpaceSyncEvent) => void;
  private pushOnly?: PushOnlyOptions;

  constructor(private transport: SyncTransport, opts: EngineOpts) {
    this.debounceMs = opts.debounceMs ?? 15_000;
    this.pollMs = opts.pollMs ?? 120_000;
    this.sizeWarnBytes = opts.sizeWarnBytes ?? SIZE_WARN_BYTES;
    this.watchBudget = opts.watchBudget ?? WATCH_BUDGET;
    this.ensureProvisioned = opts.ensureProvisioned;
    this.verifyBeforeSync = opts.verifyBeforeSync;
    this.onEvent = opts.onEvent;
    this.pushOnly = opts.pushOnly;
    if (this.pollMs > 0) {
      this.pollTimer = setInterval(() => {
        this.syncStaggered([...this.states.values()].map(st => st.space), this.pollMs / this.states.size);
      }, this.pollMs);
      // Don't keep the process alive for polling alone.
      (this.pollTimer as any).unref?.();
    }
  }

  /** Sync several spaces, starting them `gapMs` apart. WHY not together: each cycle starts many git processes and every
   *  start holds the main thread, so all spaces in one instant froze the app. A space removed meanwhile is skipped. */
  syncStaggered(spaces: SyncSpace[], gapMs: number): void {
    spaces.forEach((space, i) => {
      if (i === 0) { void this.syncSpace(space); return; }
      const t = setTimeout(() => void this.syncSpace(space), i * gapMs);
      (t as any).unref?.();
    });
  }

  async addSpace(space: SyncSpace): Promise<void> {
    if (this.states.has(space.id)) return;
    await this.transport.init(space);
    const st: SpaceState = {
      space, watcher: null, debounce: null, syncing: false, rerun: false, current: null,
      ignoredDirs: new Set((await this.readIgnoredDirs(space)) ?? []), ignoredDirty: false, watchCount: 0,
    };
    await this.startWatcher(st);
    // Disabled mid-add: stop() already snapshotted the map, so don't register.
    if (this.stopped) { await st.watcher?.close(); st.watcher = null; return; }
    this.states.set(space.id, st);
    // On macOS fs.watch returns before the OS watch is armed, so an early write is never
    // reported (scripts/diag/fswatch-probe.mjs). No "armed" event exists: sync once anyway.
    this.schedule(st);
  }

  /** The transport's never-synced folders, or null when it can't say (no
   *  method, or it failed) — callers keep what they had rather than widen. */
  private async readIgnoredDirs(space: SyncSpace): Promise<string[] | null> {
    try { return (await this.transport.ignoredDirs?.(space)) ?? null; } catch { return null; }
  }

  /** Start watching st's space under its current ignoredDirs and set
   *  st.watcher — or leave it null (poll-only, with a one-per-launch notice)
   *  when the space holds more than watchBudget watchable entries. */
  private async startWatcher(st: SpaceState): Promise<void> {
    const { space } = st;
    // Budget is checked DURING the initial scan (chokidar asks `ignored` before watching each
    // entry): after it, the OS watches are already spent.
    let scanning = true;
    let over = false;
    const seen = new Set<string>();
    const watcher = chokidar.watch(space.root, {
      ignored: (p: string, stats?: Stats) => {
        if (isOutOfWatchScope(space.root, st.ignoredDirs, p, stats)) return true;
        if (scanning && stats && !seen.has(p)) {
          if (seen.size >= this.watchBudget) { over = true; return true; }
          seen.add(p);
        }
        return false;
      },
      ignoreInitial: true,
      followSymlinks: false,       // symlinks are not synced
      awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
    });
    // Wait for 'ready': with ignoreInitial, a file written before it is silently never
    // emitted. 'error' resolves too so startup can't hang. Not enough on macOS: see addSpace.
    await new Promise<void>(resolve => {
      watcher.once('ready', () => resolve());
      watcher.once('error', () => resolve());
    });
    scanning = false;
    if (over) {
      await watcher.close();
      this.noteUnwatched(space);
      return;
    }
    st.watchCount = seen.size;
    seen.clear();
    st.watcher = watcher;
    watcher.on('all', (event: string, p: string) => this.onWatchEvent(st, watcher, event, p));
    // A dying watcher must surface as a sync error: an unhandled 'error' event throws, and
    // 'all' does not receive errors.
    watcher.on('error', (e: any) => this.onEvent({ type: 'error', spaceId: space.id, message: String(e?.message ?? e) }));
  }

  private onWatchEvent(st: SpaceState, watcher: FSWatcher, event: string, p: string): void {
    if (event === 'add' || event === 'addDir') st.watchCount++;
    else if (event === 'unlink' || event === 'unlinkDir') st.watchCount = Math.max(0, st.watchCount - 1);
    // A new folder or .gitignore edit can change what's skipped: re-ask after the next sync.
    if (event === 'addDir' || path.basename(p) === '.gitignore') st.ignoredDirty = true;
    this.schedule(st);
    // Grew past the budget after startup: go poll-only.
    if (st.watchCount > this.watchBudget && st.watcher === watcher) {
      st.watcher = null;
      this.noteUnwatched(st.space);
      void watcher.close().catch(() => {});
    }
  }

  private noteUnwatched(space: SyncSpace): void {
    if (this.warnedUnwatched.has(space.id)) return;
    this.warnedUnwatched.add(space.id);
    // 'notice', not 'error': sync still works, so the dot must not turn red.
    this.onEvent({ type: 'notice', spaceId: space.id, message: `${path.basename(space.root)} is very large, so its changes sync every couple of minutes instead of right away.` });
  }

  /** Re-ask which folders never sync and bring the watcher in line. Runs after a sync, only when a folder or
   *  .gitignore change was seen. The project is re-read (a full rebuild) only when a folder must be watched again. */
  private async refreshIgnoredDirs(st: SpaceState): Promise<void> {
    st.ignoredDirty = false;
    const next = await this.readIgnoredDirs(st.space);
    if (!next) return; // can't tell — keep the current scope rather than widen it
    const nextSet = new Set(next);
    const added = next.filter(d => !st.ignoredDirs.has(d));
    const removed = [...st.ignoredDirs].filter(d => !nextSet.has(d));
    if (!added.length && !removed.length) return;
    const widens = await this.watchesMore(st.space.root, nextSet, removed);
    st.ignoredDirs = nextSet;
    // WHY no rebuild: the watcher reads ignoredDirs live, and re-reading a large project takes about a second of CPU.
    if (st.watcher && !widens) { this.dropWatches(st, st.watcher, added); return; }
    const old = st.watcher;
    if (this.stopped || this.states.get(st.space.id) !== st) return; // detached: nothing to rebuild
    // Rebuild: chokidar's unwatch(dir) leaves the handles beneath it open and keeps the path
    // ignored. A poll-only space is re-armed too, since the new scope may fit the budget.
    st.watcher = null;
    if (old) await old.close();
    await this.startWatcher(st);
    // startWatcher set it; TS still holds the `= null` narrowing from above.
    const rebuilt = st.watcher as FSWatcher | null;
    // Torn down mid-rebuild (stop()/removeSpace() already ran their close pass).
    if (this.stopped || this.states.get(st.space.id) !== st) { await rebuilt?.close(); st.watcher = null; return; }
    // A change between close and 'ready' was swallowed by the initial scan: sync once.
    this.schedule(st);
  }

  /** True when a folder that stopped being ignored is still there and the watcher would now take it. */
  private async watchesMore(root: string, ignored: ReadonlySet<string>, removed: string[]): Promise<boolean> {
    const asFolder = { isDirectory: () => true } as Stats;
    for (const rel of removed) {
      const abs = path.join(root, rel);
      if (isOutOfWatchScope(root, ignored, abs, asFolder)) continue;
      try { await fs.promises.stat(abs); return true; } catch { /* benign: gone, so nothing to watch */ }
    }
    return false;
  }

  /** Release the watches already taken inside folders that have just become ignored: otherwise they keep their OS
   *  watches and keep reporting changes. WHY chokidar's private methods: its public unwatch() leaves the watches
   *  open (the lockfile holds the version, and tests/sync-engine.test.ts fails if they change). */
  private dropWatches(st: SpaceState, watcher: FSWatcher, rels: string[]): void {
    if (!rels.length) return;
    const watched = watcher.getWatched();
    for (const rel of rels) {
      const abs = path.join(st.space.root, rel);
      const parent = path.dirname(abs), name = path.basename(abs);
      if (!watched[parent]?.includes(name)) continue;
      let entries = 1;
      for (const [dir, names] of Object.entries(watched)) if (dir === abs || dir.startsWith(abs + path.sep)) entries += names.length;
      const inner = watcher as unknown as { _remove(dir: string, item: string): void; _closeFile(p: string): void; _closers: Map<string, unknown> };
      inner._remove(parent, name);
      // _remove stops early on a file still being written (awaitWriteFinish), which would leave its watch open.
      for (const p of [...inner._closers.keys()]) if (p.startsWith(abs + path.sep)) inner._closeFile(p);
      st.watchCount = Math.max(0, st.watchCount - entries);
    }
  }

  private schedule(st: SpaceState): void {
    if (st.debounce) clearTimeout(st.debounce);
    st.debounce = setTimeout(() => { st.debounce = null; void this.syncSpace(st.space); }, this.debounceMs);
  }

  /** Pull first (reduces non-fast-forward pushes), then push. Never throws. */
  async syncSpace(space: SyncSpace): Promise<void> {
    const st = this.states.get(space.id);
    if (!st) return;
    // Single-flight: flag ONE follow-up, and wait for it too ("Sync now" shows "Syncing…"
    // until this resolves).
    if (st.syncing) {
      st.rerun = true;
      await st.current;
      // The finished run's finally block has started the follow-up by now.
      const followUp = this.states.get(space.id)?.current;
      if (followUp) await followUp;
      return;
    }
    st.syncing = true;
    // Kept as a promise so stop() can await an in-flight sync.
    st.current = (async () => {
      try {
        // A space with NO remote must never emit 'synced' (pull/push silently no-op, showing
        // green without contacting GitHub). (Re)provision EVERY cycle so it self-heals and the
        // real error keeps re-surfacing.
        if (!(await this.transport.hasRemote(space))) {
          if (!this.ensureProvisioned) {
            throw new Error(`${space.id} is not connected to a sync repository yet`);
          }
          await this.ensureProvisioned(space);
        }
        // WHY before the pull: a public repo must receive nothing, and fetching from it is pointless.
        if (this.verifyBeforeSync && !this.pushOnly) await this.verifyBeforeSync(space);
        // WHY no pull in push-only mode: the old two-way sync is over for good; a pull would merge GitHub's `main` into this device and bring old and new side by side.
        const pull: PullResult = this.pushOnly ? { updated: false, conflictCopies: [] } : await this.transport.pull(space);
        if (pull.conflictCopies.length) this.onEvent({ type: 'conflict', spaceId: space.id, copies: pull.conflictCopies });
        const push = await this.transport.push(space, `sync from ${space.id}`, this.pushOnly ? { pushOnly: this.pushOnly } : undefined);
        // A rejected push recovers by pulling: emit that pull's outcome too, or nothing
        // downstream reacts to the peer's changes.
        if (push.conflictCopies?.length) this.onEvent({ type: 'conflict', spaceId: space.id, copies: push.conflictCopies });
        const reported = this.reportedOversize.get(space.id) ?? new Set<string>();
        const fresh = push.oversize.filter(f => !reported.has(f));
        if (fresh.length) {
          for (const f of fresh) reported.add(f);
          this.reportedOversize.set(space.id, reported);
          this.onEvent({ type: 'oversize', spaceId: space.id, files: fresh });
        }
        // An offline cycle still emits 'synced' so the panel sees it end; `contacted` stops the
        // service stamping "last synced" from it. Unreported = contacted.
        const contacted = this.pushOnly ? (push.contacted ?? true) : (pull.contacted ?? true) || (push.contacted ?? true);
        this.onEvent({ type: 'synced', spaceId: space.id, pushed: push.pushed, updated: pull.updated || !!push.updated, contacted });
        // Post-sync maintenance must never break a sync that already succeeded.
        try {
          // Local gc every Nth sync; idle polls count too, and --auto no-ops when unneeded.
          await this.transport.maybeGc?.(space);
          // 'notice' so the dot never turns red. The size probe walks the whole git dir, so
          // skip it once warned.
          if (!this.warnedLargeSpaces.has(space.id)) {
            const size = (await this.transport.gitDirSizeBytes?.(space)) ?? 0;
            if (size > this.sizeWarnBytes) {
              this.warnedLargeSpaces.add(space.id);
              // Decimal MB/GB, as file managers show sizes.
              const shown = size >= 1e9 ? formatBytes(size) : formatMbWhole(size);
              this.onEvent({ type: 'notice', spaceId: space.id, message: `Sync history for ${space.id} is large (${shown}). Sync still works normally.` });
            }
          }
          // After the sync, keeping git's ignore walk off the change-to-upload path.
          if (st.ignoredDirty) await this.refreshIgnoredDirs(st);
        } catch { /* maintenance is best-effort; the sync itself already succeeded */ }
      } catch (e: any) {
        const errorCode = typeof e?.syncErrorCode === 'string' ? e.syncErrorCode : undefined;
        // Corrupt repo: repair, notify, rerun so green rests on real evidence. healedSpaces is
        // marked BEFORE the call, so a repair that throws or hangs still uses the one attempt.
        if (errorCode === REPO_CORRUPT_ERROR_CODE && this.transport.repair && !this.healedSpaces.has(space.id)) {
          this.healedSpaces.add(space.id);
          try {
            await this.transport.repair(space);
            this.onEvent({ type: 'notice', spaceId: space.id, message: 'Sync repaired itself after a crash. Your files were untouched.' });
            st.rerun = true; // the finally block fires the healed sync
          } catch (re: any) {
            // Cause unknown: show the real detail, guess nothing.
            this.onEvent({ type: 'error', spaceId: space.id, message: `Sync self-repair failed: ${String(re?.message ?? re)}`, errorCode: REPO_REPAIR_FAILED_ERROR_CODE });
          }
        } else {
          // Forward the typed code so the panel offers the matching button; never string-match.
          this.onEvent({ type: 'error', spaceId: space.id, message: String(e?.message ?? e), errorCode });
        }
      } finally {
        st.syncing = false;
        st.current = null;
        if (st.rerun) { st.rerun = false; void this.syncSpace(space); }
      }
    })();
    await st.current;
  }

  /** Ids of the spaces this engine currently watches. Used by the service's
   *  reconcile to decide which stopped projects have a live space to detach. */
  liveSpaceIds(): string[] {
    return [...this.states.keys()];
  }

  /** True while any space's sync chain is in flight — feeds the self row's
   *  live "Syncing…" band (the legacy .sync-lock stat never fires for spaces). */
  anySyncing(): boolean {
    return [...this.states.values()].some(s => s.syncing);
  }

  /** Detach ONE space (Stop-syncing) without touching the folder or the others.
  /** Detach ONE space (Stop syncing), leaving the folder. Delete from the map FIRST so a
   *  queued rerun early-returns; then close the watcher and await the in-flight sync (its git
   *  handles block folder use on Windows). */
  async removeSpace(id: string): Promise<void> {
    const st = this.states.get(id);
    if (!st) return;
    this.states.delete(id);
    if (st.debounce) clearTimeout(st.debounce);
    await st.watcher?.close();
    if (st.current) await st.current.catch(() => {});
  }

  async stop(): Promise<void> {
    this.stopped = true; // latch: see `stopped`
    if (this.pollTimer) clearInterval(this.pollTimer);
    // Snapshot then clear FIRST, so a finishing sync's queued rerun early-returns.
    const states = [...this.states.values()];
    this.states.clear();
    for (const st of states) {
      if (st.debounce) clearTimeout(st.debounce);
      await st.watcher?.close();
      // Git subprocess handles in the space root block folder removal on Windows.
      if (st.current) await st.current.catch(() => {});
    }
  }
}
