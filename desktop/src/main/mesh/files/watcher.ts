// Continuous sync for one shared project: notice a local save and start a round promptly.
//
// WHY this exists: a round (`MeshProject.pump`) is what snapshots the local edits and sends them. Without a trigger it ran only when a message from the OTHER device arrived, so a local save sat unsent
// until the other side happened to speak. This is the trigger, built like the older sync's engine (sync-spaces/engine.ts): watch the folder, wait a short moment for the saving to settle, run ONE round
// (a change that arrives during a round makes exactly one more), and fall back to a slow poll when the folder is too big to watch.
//
// Cost is bounded: events inside this app's hidden folder, `.git`, `node_modules` and the usual generated folders never start a round (isOutOfWatchScope, the same rule the older sync uses); a burst of
// saves is one round (trailing debounce with a ceiling, so a constant stream still sends every few seconds); at most one round at a time; a project over the watch budget is polled instead of
// watched; nothing loops (a round's own writes inside `.youcoded` are ignored, and a round with nothing new is cheap and ends).
import chokidar, { type FSWatcher } from 'chokidar';
import type { Stats } from 'fs';
import { isOutOfWatchScope } from '../../sync-spaces/engine';
import { reportFailure } from '../../report-failure';

export interface ProjectWatcherOptions {
  root: string;
  /** One round: snapshot local edits, send them, merge what arrived. */
  pump: () => Promise<unknown>;
  /** Quiet time after the last change before a round starts (default 1 s). */
  debounceMs?: number;
  /** The longest a stream of changes may delay the round (default 4 s). */
  maxWaitMs?: number;
  /** Most files and folders watched; past it the project is polled instead (default 50,000: one OS watch each). */
  budget?: number;
  /** The poll for a project too big to watch (default 60 s). */
  pollMs?: number;
  log?: (note: string) => void;
}

export class ProjectWatcher {
  readonly #o: ProjectWatcherOptions;
  #watcher: FSWatcher | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #poll: ReturnType<typeof setInterval> | null = null;
  #firstChange = 0;
  #running: Promise<void> | null = null;
  #again = false;
  #stopped = false;
  #count = 0;
  private constructor(o: ProjectWatcherOptions) { this.#o = o; }

  /** Start watching. Returns at once: the first look at the folder happens in the background, and when it is done one round runs (it picks up whatever changed while the app was off or the watcher was not yet armed). */
  static start(o: ProjectWatcherOptions): ProjectWatcher {
    const w = new ProjectWatcher(o); w.arm(); return w;
  }

  private arm(): void {
    const budget = this.#o.budget ?? 50_000; const seen = new Set<string>(); let scanning = true; let over = false;
    const watcher = chokidar.watch(this.#o.root, {
      ignored: (p: string, stats?: Stats) => {
        if (isOutOfWatchScope(this.#o.root, new Set(), p, stats)) return true;
        if (scanning && stats && !seen.has(p)) { if (seen.size >= budget) { over = true; return true; } seen.add(p); }
        return false;
      },
      ignoreInitial: true, followSymlinks: false,       // links are never synced
      awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
    });
    this.#watcher = watcher;
    watcher.on('ready', () => {
      scanning = false; this.#count = seen.size; seen.clear();
      if (this.#stopped) return;
      if (over) { this.usePoll(); return; }
      // WHY one round now: a change made before the watch was armed (or while the app was off) is never reported; this round finds it
      this.schedule();
    });
    watcher.on('all', (event: string) => {
      if (event === 'add' || event === 'addDir') this.#count++; else if (event === 'unlink' || event === 'unlinkDir') this.#count = Math.max(0, this.#count - 1);
      if (this.#count > budget && this.#watcher === watcher) { this.#watcher = null; void watcher.close().catch((cause) => reportFailure({ what: 'close a folder watch that grew too large', cause, where: 'mesh.files' })); this.usePoll(); }
      this.schedule();
    });
    // WHY not thrown: an unhandled error on an event emitter would end the app; the poll still carries the changes
    watcher.on('error', (e: unknown) => { this.#o.log?.(`watch failed: ${String((e as Error)?.message ?? e).slice(0, 80)}`); this.usePoll(); });
  }

  private usePoll(): void {
    if (this.#poll || this.#stopped) return;
    this.#o.log?.('folder too big to watch: checking every minute');
    this.#poll = setInterval(() => this.schedule(), this.#o.pollMs ?? 60_000); this.#poll.unref?.();
    this.schedule();
  }

  private schedule(): void {
    if (this.#stopped) return;
    const now = Date.now();
    if (this.#running) { this.#again = true; return; }
    if (!this.#firstChange) this.#firstChange = now;
    if (this.#timer) clearTimeout(this.#timer);
    // trailing debounce, never later than the ceiling after the FIRST change of the burst
    const wait = Math.max(0, Math.min(this.#o.debounceMs ?? 1000, this.#firstChange + (this.#o.maxWaitMs ?? 4000) - now));
    this.#timer = setTimeout(() => { this.#timer = null; this.#firstChange = 0; void this.round(); }, wait);
    this.#timer.unref?.();
  }

  private async round(): Promise<void> {
    if (this.#stopped || this.#running) return;
    this.#again = false;
    this.#running = this.#o.pump().then(() => undefined, (cause) => { reportFailure({ what: 'send this project\'s changes to the other devices (tried again at the next change)', cause, where: 'mesh.files' }); });
    await this.#running; this.#running = null;
    // exactly one more round when something changed during this one
    if (this.#again && !this.#stopped) this.schedule();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer); if (this.#poll) clearInterval(this.#poll);
    this.#timer = null; this.#poll = null;
    const w = this.#watcher; this.#watcher = null;
    await w?.close().catch((cause) => reportFailure({ what: 'close a project folder watch', cause, where: 'mesh.files' }));
    await this.#running;
  }
}
