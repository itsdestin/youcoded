// Continuous sync for one shared project: notice a local save and start a round promptly, and never let "nothing is syncing" go unnoticed.
//
// WHY this exists: a round (`MeshProject.pump`) is what snapshots the local edits and sends them. Without a trigger it ran only when a message from the OTHER device arrived, so a local save sat unsent
// until the other side happened to speak. This is the trigger, built like the older sync's engine (sync-spaces/engine.ts): watch the folder, wait a short moment for the saving to settle, run ONE round
// (a change that arrives during a round makes exactly one more), and fall back to a slow poll when the folder is too big to watch.
//
// Cost is bounded: events inside this app's hidden folder, `.git`, `node_modules` and the usual generated folders never start a round (isOutOfWatchScope, the same rule the older sync uses); a burst of
// saves is one round (trailing debounce with a ceiling, so a constant stream still sends every few seconds); at most one round at a time; a project over the watch budget is polled instead of
// watched; nothing loops (a round's own writes inside `.youcoded` are ignored, and a round with nothing new is cheap and ends).
//
// Safety net: a slow round every few minutes ALWAYS runs, also when the watch works (a watch can miss changes: a network share, a full watch table, a folder replaced under it).
// Silent non-sync must be impossible: a failing condition (sending fails, a file is too big to send, the folder is gone, the watch broke) is reported ONCE when it starts and again only after it recovered.
import chokidar from 'chokidar';
import { COMMENTS_DIR } from './inbound';
import fs from 'fs';
import path from 'path';
import { isOutOfWatchScope } from '../../sync-spaces/engine';
import { DEFAULT_IGNORED_DIR_NAMES } from '../../sync-spaces/guards';
import { MAYBE_GENERATED } from './generated';
import { reportFailure } from '../../report-failure';
import { ProjectRootGone } from './project';

/** What the watcher needs to know of a round's result. */
export interface RoundResult { sendFailures?: number; oversize?: string[]; braked?: number; held?: number; unstored?: boolean }

/** The source of "something changed in the folder". The default depends on the system (defaultSource); a test hands in its own. */
export interface WatchHandlers {
  /** The first look is done; `over`: the folder has more entries than the budget. */
  ready(over: boolean, count: number): void;
  event(event: string, file: string): void;
  /** The watched folder is gone: the watch has shut itself. */
  gone(): void;
  error(e: unknown): void;
}
export interface WatchSource { close(): Promise<void> }

export interface ProjectWatcherOptions {
  root: string;
  /** Folders (relative to the root) that are not watched, beside the usual ones. */
  ignoredDirs?: ReadonlySet<string>;
  /** One round: snapshot local edits, send them, merge what arrived. */
  pump: () => Promise<RoundResult | undefined | void>;
  /** Quiet time after the last change before a round starts (default 1 s). */
  debounceMs?: number;
  /** The longest a stream of changes may delay the round (default 4 s). */
  maxWaitMs?: number;
  /** Most files and folders watched; past it the project is polled instead (default 50,000: one OS watch each). */
  budget?: number;
  /** The poll for a project too big to watch (default 60 s). */
  pollMs?: number;
  /** The slow round that always runs (default 5 minutes). */
  safetyMs?: number;
  /** how long after a missing/other project folder the next look comes (default 1 minute) */
  rootRecheckMs?: number;
  /** First wait before a failed round is tried again by itself (default 2 s, doubling to a minute). */
  retryBaseMs?: number;
  /** Told when a round finds the project folder gone (so the owner reports it once, in one place); without it the watcher reports it itself. */
  /** The rounds started failing over and over, or one worked again (`keepsFailing` says which). */
  failingChanged?: () => void;
  /** How long saves must have been failing before the row says so (default a minute; three rounds at least, never one hiccup). */
  failingAfterMs?: number;
  rootGone?: (why: 'missing' | 'unreadable' | 'empty' | 'other' | 'history-gone') => void;
  /** A file whose time or size changed within this long is still being written and stays out of the round (default 1 s). */
  settleMs?: number;
  /** A file that GREW at a look (a download, a copy, a big save in steps) must then stay unchanged this long before it counts as finished (default 3 s): a writer that pauses a second or two between steps was committed half-way. Still capped by maxHoldMs. */
  growSettleMs?: number;
  /** How soon a round that was held back (a very large deletion, files still being written) looks again (default 15 s). */
  recheckMs?: number;
  /** A clock that only moves forward, in milliseconds (default: performance.now). Never compared with a file's own time. */
  now?: () => number;
  /** The longest one file may be held back as "still being written" before it is committed as it is, and reported by name (default 10 minutes). WHY not 30 s (review of the third live run, S3): a file that is still changing at that instant would be committed torn, and the next write re-added it with the clock at zero, so a project with two such files never merged anything from the other device. The project now merges after 30 s whatever is still held (project.ts MERGE_BLOCK_MAX_MS) and keeps those files out of the commit. */
  maxHoldMs?: number;
  /** One watch over the whole folder (the default on Windows and Mac), or one per folder (the default on Linux). */
  recursive?: boolean;
  /** Test only: where changes come from. */
  source?: (root: string, h: WatchHandlers) => WatchSource;
  log?: (note: string) => void;
}

const MAX_RECENT = 5000;

export class ProjectWatcher {
  readonly #o: ProjectWatcherOptions;
  #source: WatchSource | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #poll: ReturnType<typeof setInterval> | null = null;
  #safety: ReturnType<typeof setInterval> | null = null;
  #recheck: ReturnType<typeof setTimeout> | null = null;
  #firstChange = 0;
  #running: Promise<void> | null = null;
  #again = false;
  #braked = false;
  #stopped = false;
  #count = 0;
  #watch: () => void = () => {};
  #rearm = false;
  /** Files that changed lately: where they were last seen, so a file still growing is told apart from one that has settled. */
  /** Files seen growing, and when: remembered for a minute so the NEXT step of a slow write is treated as growing from its first look (the entry above is forgotten once a file has been quiet for a moment). */
  readonly #grew = new Map<string, number>();
  readonly #recent = new Map<string, { size: number; mtime: number; at: number; since: number; grew?: boolean }>();
  /** The conditions that are failing right now (each is reported once). */
  readonly #failing = new Set<string>();
  private constructor(o: ProjectWatcherOptions) { this.#o = o; }

  /** Start watching. Returns at once: the first look at the folder happens in the background, and when it is done one round runs (it picks up whatever changed while the app was off or the watcher was not yet armed). */
  static start(o: ProjectWatcherOptions): ProjectWatcher {
    const w = new ProjectWatcher(o); w.arm(); return w;
  }

  private now(): number { return (this.#o.now ?? (() => performance.now()))(); }

  /** Report a failing condition once; `ok` clears it so a later failure is reported again. */
  private bad(key: string, what: string, cause: unknown): void {
    if (this.#failing.has(key)) return;
    this.#failing.add(key);
    reportFailure({ what, cause, where: 'mesh.files', scope: this.#o.root });
  }
  private ok(key: string): void { this.#failing.delete(key); }

  private arm(): void {
    // WHY always: whatever the watch misses, this round finds
    this.#safety = setInterval(() => this.schedule(), this.#o.safetyMs ?? 5 * 60_000); this.#safety.unref?.();
    const handlers: WatchHandlers = {
      ready: (over, count) => {
        if (this.#stopped) return;
        this.#count = count;
        this.ok('watch');
        if (over) { this.usePoll(); return; }
        // WHY one round now: a change made before the watch was armed (or while the app was off) is never reported; this round finds it
        this.schedule();
      },
      event: (event, file) => {
        if (event === 'add' || event === 'addDir') this.#count++; else if (event === 'unlink' || event === 'unlinkDir') this.#count = Math.max(0, this.#count - 1);
        if (event === 'add' || event === 'change') this.noteRecent(file);
        if (this.#count > (this.#o.budget ?? 50_000) && this.#source) { const s = this.#source; this.#source = null; void s.close().catch((cause) => reportFailure({ what: 'close a folder watch that grew too large', cause, where: 'mesh.files' })); this.usePoll(); }
        this.schedule();
      },
      gone: () => { this.letGo(); this.schedule(); },
      // WHY not thrown: an unhandled error on an event emitter would end the app; the poll still carries the changes. And never silent: the person is told once that changes are found by a slower check.
      error: (e) => {
        const code = (e as NodeJS.ErrnoException)?.code;
        this.#o.log?.(`watch failed: ${String((e as Error)?.message ?? e).slice(0, 80)}`);
        this.bad('watch', code === 'ENOSPC' ? 'watch this project folder for changes (the system has no more file watches; changes are found by a slower check)' : 'watch this project folder for changes (changes are found by a slower check)', e);
        this.usePoll();
      },
    };
    this.#watch = () => { this.#source = (this.#o.source ?? defaultSource(this.#o))(this.#o.root, handlers); };
    this.#watch();
  }

  /** The folder under the watch is gone, moved or unplugged: the watch is shut, and the first round that works again puts a new one on. */
  private letGo(): void {
    this.#rearm = true;
    if (this.#poll) { clearInterval(this.#poll); this.#poll = null; }
    const s = this.#source; this.#source = null;
    void s?.close().catch((cause) => reportFailure({ what: 'close the watch of a folder that is gone', cause, where: 'mesh.files' }));
  }

  private noteRecent(file: string): void {
    const rel = path.relative(this.#o.root, file).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) return;
    const known = this.#recent.get(rel);
    if (!known && this.#recent.size >= MAX_RECENT) return; // a burst this large is a tool rewriting the tree; the settle check below stays bounded
    // WHY only OUR clock: when the watch told us about it. A file's own time is never compared with a clock (the two can disagree by any amount, and a file would be held for ever or never)
    const at = this.now(); const entry = known ?? { size: -1, mtime: -1, at, since: 0, grew: (this.#grew.get(rel) ?? -Infinity) > at - 60_000 };
    entry.at = at; this.#recent.set(rel, entry);
  }

  /**
   * The files that must stay out of the next commit because they are still being written: modified within the last moment, or different in size or time from when they were last looked at.
   * A file that has settled is forgotten here (it goes with the next round). WHY: a partial file committed as final would be sent to the other devices as the person's real file.
   */
  async unsettled(): Promise<string[]> {
    const out: string[] = []; const now = this.now(); const settle = this.#o.settleMs ?? 1000; const cap = this.#o.maxHoldMs ?? 600_000;
    for (const [rel, seen] of [...this.#recent]) {
      let st: fs.Stats;
      try { st = await fs.promises.lstat(path.join(this.#o.root, rel)); }
      catch { this.#recent.delete(rel); continue; /* benign: the file is gone, so there is nothing half-written to hold back */ }
      // a change since the last look (or since the watch told us) restarts the wait; the first look only records what the file is
      if (seen.size !== -1 && (st.size !== seen.size || st.mtimeMs !== seen.mtime)) seen.at = now;
      // WHY a longer wait once it has grown (third live run: a 100 MB file written in ten steps with 2 s pauses was committed after each step, and every half-written version was sent): growing files wait for a quieter moment
      if (seen.size !== -1 && st.size > seen.size) { seen.grew = true; if (this.#grew.size < MAX_RECENT) this.#grew.set(rel, now); }
      seen.size = st.size; seen.mtime = st.mtimeMs;
      if (now - seen.at >= (seen.grew ? Math.max(settle, this.#o.growSettleMs ?? 3000) : settle)) { this.#recent.delete(rel); continue; }
      // WHY a limit: a file that never stops changing (a log) must not hold back the whole project (and the other device's updates) for ever; it goes as it is, and the person is told
      if (!seen.since) seen.since = now;
      if (now - seen.since >= cap) { this.#recent.delete(rel); this.bad('held', 'keep a file that never stops changing out of a sync (it was synced as it was after ten minutes of changing)', new Error(`file-kept-changing: ${rel}`)); continue; }
      out.push(rel);
    }
    return out;
  }

  /** A change that no round has taken yet, or a round under way. */
  get busy(): boolean { return !!this.#timer || !!this.#running || (!!this.#recheck && this.#recent.size > 0); }
  /** Do not wait for the folder to settle longer: a round now (the app is quitting). */
  flush(): void { if (!this.#timer) return; clearTimeout(this.#timer); this.#timer = null; this.#firstChange = 0; void this.round(); }
  /** Start a round soon (a network came back, the computer woke up, the relay reconnected). */
  nudge(): void { this.schedule(); }

  private usePoll(): void {
    if (this.#poll || this.#stopped) return;
    this.#o.log?.('folder too big to watch: checking every minute');
    this.#poll = setInterval(() => this.schedule(), this.#o.pollMs ?? 60_000); this.#poll.unref?.();
    this.schedule();
  }

  private schedule(): void {
    if (this.#stopped) return;
    const now = this.now();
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
    this.#running = this.#o.pump().then((r) => { if (this.#rearm && !this.#stopped) { this.#rearm = false; this.#watch(); } this.judge(r); }, (cause) => this.failed(cause));
    await this.#running; this.#running = null;
    // exactly one more round when something changed during this one; and a look again soon when something was held back
    if (this.#again && !this.#stopped) this.schedule();
    else if (this.#recent.size > 0 && !this.#braked && !this.#stopped) this.recheckSoon(this.#o.settleMs ?? 1000);
  }

  private recheckSoon(ms: number): void {
    if (this.#recheck || this.#stopped) return;
    this.#recheck = setTimeout(() => { this.#recheck = null; this.schedule(); }, ms);
    this.#recheck.unref?.();
  }

  /** What a finished round says about whether changes are really getting out. */
  private judge(r: RoundResult | undefined | void): void {
    this.ok('round'); this.ok('root'); this.#failStreak = 0; this.#rounds = 0; this.setFailing(false);
    const res = r ?? {}; this.#braked = (res.braked ?? 0) > 0;
    if ((res.sendFailures ?? 0) > 0) this.bad('send', 'send this project\'s changes to another device (it is tried again at the next round)', new Error(`${res.sendFailures} send(s) failed`));
    else this.ok('send');
    if ((res.oversize?.length ?? 0) > 0) this.bad('oversize', 'keep every file of this project in sync (some files are over the size limit and stay on this device)', new Error(`${res.oversize!.length} file(s) over the limit`));
    else this.ok('oversize');
    if ((res.held ?? 0) > 0) this.recheckSoon(this.#o.settleMs ?? 1000); else this.ok('held');
    // the newest change still waits to be stored for a device that is off: look again once it has been quiet (files/keep.ts; files still settling get their own, sooner look)
    if (res.unstored && !res.held && this.#recent.size === 0) this.recheckSoon(this.#o.recheckMs ?? 15_000);
    if ((res.braked ?? 0) > 0) { this.#o.log?.(`a large deletion (${res.braked} files) is held until the folder is quiet`); this.recheckSoon(this.#o.recheckMs ?? 15_000); }
  }
  #failStreak = 0;
  #keepsFailing = false;
  #failedSince = 0;
  #why = '';
  /** The last failure's own words, for a bug report (never drawn on the row). */
  get why(): string { return this.#why; }
  /** Saving has been failing for a while and has not worked since: the project's row says so. */
  get keepsFailing(): boolean { return this.#keepsFailing; }
  get root(): string { return this.#o.root; }
  private setFailing(on: boolean): void { if (this.#keepsFailing === on) return; this.#keepsFailing = on; this.#o.failingChanged?.(); }
  /** "Try again": a round now, not at the next wait. */
  retryNow(): Promise<void> { return this.#running ?? this.round(); }
  /** Rounds that failed one after another (not capped, unlike the wait): the 10th is reported again. */
  #rounds = 0;
  private failed(cause: unknown): void {
    this.#braked = false;
    // WHY a round again by itself, soon (live run 10): a round that failed once (a lock another git command held) used to wait for the NEXT CHANGE, so one edit reached the other device two minutes late. Now 2 s, 4 s, 8 s ... up to a minute, and the first good round starts over.
    if (!(cause instanceof ProjectRootGone) && !this.#stopped) { this.#failStreak = Math.min(this.#failStreak + 1, 10); this.recheckSoon(Math.min((this.#o.retryBaseMs ?? 2_000) * 2 ** (this.#failStreak - 1), 60_000)); }
    // WHY a round again in a minute (fourth live run, E2): the folder may be back (renamed back, a drive plugged in) without one change event the watch can see; the 5-minute safety poll was too slow and, after a restart, never came
    if (cause instanceof ProjectRootGone && !this.#stopped) this.recheckSoon(this.#o.rootRecheckMs ?? 60_000);
    // (an empty folder is still there, and a file put back into it should be seen at once)
    if (cause instanceof ProjectRootGone && cause.why !== 'empty' && !this.#stopped) this.letGo();
    if (cause instanceof ProjectRootGone && this.#o.rootGone) this.#o.rootGone(cause.why);
    else if (cause instanceof ProjectRootGone) this.bad('root', 'sync this project (its folder was not found here, or is empty; nothing was deleted on the other devices, and it is checked again every few minutes)', new Error(`project-root-gone:${cause.why}`));   // WHY the machine reason: a screen can later say which of the three it is
    else {
      this.bad('round', 'send this project\'s changes to the other devices (tried again at the next change)', cause);
      // WHY said again at the 10th failure in a row (review note): the first report says "tried again", and it is, by itself and about once a minute, but nothing ever said that it kept failing. The detail (not a new sentence) names what really happens.
      if (++this.#rounds === 1) this.#failedSince = this.now();
      this.#why = cause instanceof Error ? cause.message.slice(0, 200) : String(cause).slice(0, 200);
      // WHY time as well as a count: a burst of saves can fail many rounds in a few seconds
      if (this.#rounds >= 3 && this.now() - this.#failedSince >= (this.#o.failingAfterMs ?? 60_000)) this.setFailing(true);
      if (this.#rounds === 10) reportFailure({ what: 'send this project\'s changes to the other devices (tried again at the next change)', cause: new Error(`still failing after 10 rounds in a row; tried again about every minute, not only at the next change (${cause instanceof Error ? cause.message.slice(0, 80) : 'error'})`), where: 'mesh.files', scope: this.#o.root });
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    for (const t of [this.#timer, this.#recheck]) if (t) clearTimeout(t);
    if (this.#poll) clearInterval(this.#poll); if (this.#safety) clearInterval(this.#safety);
    this.#timer = null; this.#poll = null; this.#safety = null; this.#recheck = null;
    const w = this.#source; this.#source = null;
    await w?.close().catch((cause) => reportFailure({ what: 'close a project folder watch', cause, where: 'mesh.files' }));
    await this.#running;
  }
}

// WHY not the ordinary words: a person's own "build" or "out" folder syncs (generated.ts); the generated ones arrive in `ignoredDirs`
const SKIPPED_BY_NAME: ReadonlySet<string> = new Set([...DEFAULT_IGNORED_DIR_NAMES].filter((d) => !MAYBE_GENERATED.includes(d)));

// WHY not chokidar on Windows: it watches every folder inside the project, and Windows then refuses to rename or move the project folder ("in use").
// One recursive watch does not hold it. Linux keeps chokidar: its recursive watch is one per folder anyway.
function defaultSource(o: ProjectWatcherOptions): (root: string, h: WatchHandlers) => WatchSource {
  return o.recursive ?? (process.platform === 'win32' || process.platform === 'darwin') ? recursiveSource(o) : chokidarSource(o);
}

/** Of this app's own folder only the comments are watched: they travel (inbound.ts), the rest is this round's own writing. */
function unwatchedPath(root: string, ignoredDirs: ReadonlySet<string> | undefined, p: string, stats?: fs.Stats): boolean {
  const rel = path.relative(root, p).split(path.sep).join('/');
  if (rel === '.youcoded') return false;
  if (rel.startsWith('.youcoded/')) return !(rel === '.youcoded/comments' || rel.startsWith(COMMENTS_DIR));
  return isOutOfWatchScope(root, ignoredDirs ?? new Set(), p, stats, SKIPPED_BY_NAME);
}

// No budget: one watch costs the same however many files there are.
function recursiveSource(o: ProjectWatcherOptions): (root: string, h: WatchHandlers) => WatchSource {
  return (root, h) => {
    let closed = false;
    const seen = (type: string, name: string | Buffer | null): void => {
      if (closed) return;
      // no name: the system lost track of which file; a round finds out
      if (!name) { h.event('unknown', root); return; }
      // WHY: Windows, once the watched folder is deleted, sends this (the folder's own full path, no error) over 200,000 times a second until closed
      if (path.isAbsolute(String(name))) { shut(); h.gone(); return; }
      const file = path.join(root, String(name));
      if (unwatchedPath(root, o.ignoredDirs, file)) return;   // before the look: a package install is thousands of these
      void fs.promises.lstat(file).then((st) => st, () => undefined /* benign: gone, which is a change too */).then((st) => {
        if (closed || unwatchedPath(root, o.ignoredDirs, file, st)) return;
        // WHY a folder's "changed" is dropped: Windows sends it for anything inside, ignored folders and this app's own included (a round would
        // then start the next one); what matters inside has its own event, and a new or renamed folder is a "rename"
        if (st?.isDirectory() && type === 'change') return;
        // WHY only a file is 'change': it is then held back until it stops changing. Not the other watch's 'add'/'unlink' words: nothing is counted here
        h.event(!st ? 'gone' : st.isDirectory() ? 'dir' : 'change', file);
      });
    };
    let watcher: fs.FSWatcher; let armed: ReturnType<typeof setTimeout> | null = null;
    const shut = (): void => { if (closed) return; closed = true; if (armed) clearTimeout(armed); watcher.close(); };
    // watch() throws at once for a folder gone that instant, or a disk that cannot be watched: said the same way as a later error
    try { watcher = fs.watch(root, { recursive: true }, seen); }
    catch (e) { queueMicrotask(() => h.error(e)); return { close: async () => {} }; }
    watcher.on('error', (e) => h.error(e));
    // Windows and Mac start reporting a moment after watch() returns; the first round comes after that
    armed = setTimeout(() => h.ready(false, 0), 500); armed.unref?.();
    return { close: async () => shut() };
  };
}

/** The per-folder watch: chokidar, with the same scope rule as the older sync and a count of what it watches. */
function chokidarSource(o: ProjectWatcherOptions): (root: string, h: WatchHandlers) => WatchSource {
  return (root, h) => {
    const budget = o.budget ?? 50_000; const seen = new Set<string>(); let scanning = true; let over = false;
    const watcher = chokidar.watch(root, {
      ignored: (p: string, stats?: fs.Stats) => {
        if (unwatchedPath(root, o.ignoredDirs, p, stats)) return true;
        const rel = path.relative(root, p).split(path.sep).join('/');
        if (rel === '.youcoded' || rel.startsWith('.youcoded/')) return false;   // never counted against the budget
        if (scanning && stats && !seen.has(p)) { if (seen.size >= budget) { over = true; return true; } seen.add(p); }
        return false;
      },
      ignoreInitial: true, followSymlinks: false,       // links are never synced
      awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
    });
    watcher.on('ready', () => { const n = seen.size; scanning = false; seen.clear(); h.ready(over, n); });
    watcher.on('all', (event: string, file: string) => h.event(event, file));
    watcher.on('error', (e: unknown) => h.error(e));
    return { close: () => watcher.close() };
  };
}
