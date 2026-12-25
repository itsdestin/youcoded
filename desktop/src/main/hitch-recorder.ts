// Always-on, low-overhead "hitch recorder": one local file, `<userData>/perf/hitches.jsonl`
// (rotates to hitches.1.jsonl), one JSON object per line: window frames of 100 ms+, slow input,
// session switches, main-process stalls, a per-minute memory/CPU line and launch timings.
// Read it with `scripts/perf-lab/hitch-report.mjs`. YOUCODED_HITCH_LOG=0 turns it all off.
//
// PRIVACY: every string written is an enum or a tight pattern, enforced on this side
// (hitch-validate.ts), never trusted from the window; free text is dropped, never trimmed.
// NEVER record message text, prompts, user file names or paths, keys typed, element text, ids or
// classes, session names (only counts), URLs or tokens. Only the app's own scripts are named.
//
// COST: nothing blocks (async, batched writes); one unref'd 1 s interval plus Node's event-loop
// sampler. Window data is re-validated and rate-limited here.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { monitorEventLoopDelay, createHistogram, type Histogram, type RecordableHistogram } from 'node:perf_hooks';
import { RotatingJsonlWriter } from './hitch-log-writer';
import { validateBatch, appName, type CleanBatch } from './hitch-validate';
import { createStallProfiler, STALL_PROFILE_MIN_MS, SHORT_STALL_PROFILE_MS } from './stall-profiler';
import { readSystem, type SysSample } from './hitch-system';

export const HITCH_CHANNEL = 'perf:hitch-batch';
/** A main-process stall is written at or above this many ms. */
const STALL_MS = 100;
/** Event-loop sampling interval. Each sample wakes the main process, so shorter costs real CPU;
 *  100 keeps stall length to about +/-50 ms. YOUCODED_HITCH_LOOP_MS (10-1000) overrides. */
const DEFAULT_RESOLUTION_MS = 100;
export function loopResolution(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.YOUCODED_HITCH_LOOP_MS);
  return Number.isFinite(n) && n >= 10 && n <= 1000 ? Math.round(n) : DEFAULT_RESOLUTION_MS;
}
/** A tick-to-tick gap or stall this long (ms) is a suspend/resume, never an app hitch. */
const SLEEP_GAP_MS = 60_000;
/** A window freeze spanning a sleep passes the window's 60 s cap; main drops entries this close to
 *  a power event (counted in rend.slept). */
const SLEEP_MARGIN_MS = 10_000;
/** How often the whole-computer reading (hitch-system.ts) is refreshed; a severe hitch carries the latest one. */
const SYS_EVERY_TICKS = 5;
// Profiler.start blocks the main thread (up to ~0.5 s once all the app's code is loaded), so it runs only in a
// launch that has already stalled after settling: a healthy launch never pays. That first stall has no profile.
const PROFILER_AFTER_LOAD_MS = 5_000;
/** Ticks (seconds) that count as settled, for a window that never loads. */
const PROFILER_FALLBACK_TICKS = 60;
const PER_WINDOW_PER_MIN = 30;
// A few extra >=1 s entries so small ones cannot use up the budget before a long freeze.
// Mirrored in preload (sandbox).
const SEVERE_PER_WINDOW_PER_MIN = 5;
const SEVERE_MS = 1000;
/** Separate cap: rapid session flipping is several a second and every one is wanted. */
const SWITCHES_PER_WINDOW_PER_MIN = 120;
const BATCHES_PER_WINDOW_PER_MIN = 40;

export function hitchLogDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.YOUCODED_HITCH_LOG === '0';
}

// --- "what was main last doing" hook -------------------------------------------------------
export interface IpcTrace { last(): { channel: string; agoMs: number } | null }

/** Wrap ipcMain.handle/on ONCE, before handlers register, to remember the last channel started.
 *  `wrapper.listener` keeps ipcMain.off(channel, original) working. */
export function traceIpc(ipcMain: { handle: (...a: any[]) => any; on: (...a: any[]) => any }, now: () => number = Date.now): IpcTrace {
  let channel = '';
  let at = 0;
  const wrap = (ch: unknown, fn: (...a: any[]) => any) => {
    // Channel names are app constants, but a dynamic one could carry an id: mask long id-like runs.
    const name = appName(ch);
    // Our own batches are left out, or every stall would name them.
    if (ch === HITCH_CHANNEL) return fn;
    const w = function (this: unknown, ...args: any[]) { channel = name; at = now(); return fn.apply(this, args); };
    (w as any).listener = fn;
    return w;
  };
  const origHandle = ipcMain.handle.bind(ipcMain);
  const origOn = ipcMain.on.bind(ipcMain);
  ipcMain.handle = (ch: unknown, fn: (...a: any[]) => any) => origHandle(ch, wrap(ch, fn));
  // once() passes its own wrapper (has `.listener`); wrapping it would break off() and
  // self-removal, so once-registrations go untraced.
  ipcMain.on = (ch: unknown, fn: (...a: any[]) => any) => origOn(ch, (fn as any).listener ? fn : wrap(ch, fn));
  return { last: () => (channel ? { channel, agoMs: now() - at } : null) };
}

// --- the recorder --------------------------------------------------------------------------
interface ProcessMetric { type: string; memory?: { workingSetSize?: number }; cpu?: { percentCPUUsage?: number } }
export interface RecorderDeps {
  userDataDir: string;
  appVersion: string;
  /** app.isPackaged: written on the startup line so a developer-build file is never mistaken for installed-app data. */
  isPackaged: boolean;
  ipcMain: { on: (ch: string, fn: (e: any, raw: unknown) => void) => unknown };
  getWindowCount: () => number;
  getSessionCount: () => number;
  getAppMetrics: () => ProcessMetric[];
  getMarks: () => Array<{ name: string; t: number }>;
  processStartMs: () => number;
  trace?: IpcTrace;
  now?: () => number;
  writer?: Pick<RotatingJsonlWriter, 'append' | 'flush'>;
  /** Test seams: the per-second event-loop monitor and the per-minute accumulator. */
  histogram?: () => Histogram & { enable?: () => boolean; disable?: () => boolean };
  minuteHistogram?: () => RecordableHistogram;
  /** Tests drive ticks by hand; production passes true to start the 1 s timer. */
  startTimer?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Saves a CPU profile when a stall of STALL_PROFILE_MIN_MS or more ends (stall-profiler.ts). */
  stallProfiler?: { start?: () => boolean; onStall: (endedAtMs: number, ms: number) => Promise<void>; onShortStall?: (endedAtMs: number, ms: number) => void; stop: () => Promise<void> } | null;
  /** Test seam: the whole-computer reading (hitch-system.ts). */
  readSystem?: () => Promise<SysSample | null>;
}

interface WindowState { id: string; minStart: number; minCount: number; severeCount: number; batchStart: number; batchCount: number; swStart: number; swCount: number }
const mb = (bytes: number) => Math.round(bytes / 1048576 * 10) / 10;
const r1 = (ms: number) => Math.round(ms * 10) / 10;

export class HitchRecorder {
  readonly launch = randomUUID().slice(0, 8);
  private readonly res: number;
  private readonly now: () => number;
  private readonly writer: Pick<RotatingJsonlWriter, 'append' | 'flush'>;
  private readonly hist: Histogram & { enable?: () => boolean; disable?: () => boolean };
  private readonly minuteHist: RecordableHistogram;
  private readonly windows = new Map<number, WindowState>();
  private nextWindow = 1;
  private tick = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private minuteTally = { frames: 0, framesMs: 0, over: 0, overMs: 0, dropped: 0, rejected: 0, entries: 0, switches: 0, swOver: 0, slept: 0 };
  /** Recent power events (suspend/resume/lock/unlock), newest last, at most 8. */
  private powerAt: number[] = [];
  /** The latest whole-computer reading, refreshed every SYS_EVERY_TICKS seconds; attached to severe hitches. */
  private sys: SysSample | null = null;
  private sysReading = false;
  /** Re-written at the top of a fresh file after a rotation. */
  private startupRow: Record<string, unknown> | null = null;
  private stalls = 0;
  private skipTicks = 0;
  private profilerAsked = false;
  private discardTick = false;
  private lastTick = 0;
  private startupWritten = false;
  private mainLoadedAt = 0;
  private startupFallback: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly d: RecorderDeps) {
    this.now = d.now ?? Date.now;
    this.res = loopResolution(d.env);
    this.lastTick = this.now();
    this.writer = d.writer ?? new RotatingJsonlWriter({
      dir: join(d.userDataDir, 'perf'),
      // A copy, marked `copy: true` so the reader uses it for the build kind but never counts it as a second launch.
      header: () => this.rotationHeader(),
    });
    const mk = d.histogram ?? (() => monitorEventLoopDelay({ resolution: this.res }));
    this.hist = mk();
    this.hist.enable?.();
    // The per-minute record merges each second's histogram into this one (percentiles survive the 1 s reset).
    this.minuteHist = (d.minuteHistogram ?? (() => createHistogram()))();
    d.ipcMain.on(HITCH_CHANNEL, (e, raw) => this.onBatch(e?.sender, raw));
    if (d.startTimer) { this.timer = setInterval(() => this.onSecond(), 1000); this.timer.unref(); }
  }

  private line(kind: string, extra: Record<string, unknown>, win?: string, ts = this.now()): void {
    this.writer.append({ ts: new Date(ts).toISOString(), v: this.d.appVersion, launch: this.launch, ...(win ? { win } : {}), kind, ...extra });
  }

  // ---- renderer batches ----
  /** The window's state, or null when 64 windows are already alive (ids come from webContents, never from the page). */
  private windowFor(sender: { id?: number; once?: (e: string, f: () => void) => unknown } | undefined): WindowState | null {
    const id = typeof sender?.id === 'number' ? sender.id : -1;
    let w = this.windows.get(id);
    if (!w) {
      if (this.windows.size >= 64) return null;
      w = { id: `w${this.nextWindow++}`, minStart: 0, minCount: 0, severeCount: 0, batchStart: 0, batchCount: 0, swStart: 0, swCount: 0 };
      this.windows.set(id, w);
      // Prune, or after 64 windows opened and closed every later batch is dropped.
      try { sender?.once?.('destroyed', () => this.windows.delete(id)); } catch { /* ignore */ }
    }
    return w;
  }

  onBatch(sender: { id?: number; once?: (e: string, f: () => void) => unknown } | undefined, raw: unknown): void {
    try {
      const t = this.now();
      const w = this.windowFor(sender);
      if (!w) { this.minuteTally.rejected++; return; }
      if (t - w.batchStart >= 60_000) { w.batchStart = t; w.batchCount = 0; }
      if (++w.batchCount > BATCHES_PER_WINDOW_PER_MIN) { this.minuteTally.rejected++; return; }
      const b = validateBatch(raw, t);
      if (!b) { this.minuteTally.rejected++; return; }
      this.minuteTally.frames += b.tally.f; this.minuteTally.framesMs += b.tally.fms;
      this.minuteTally.over += b.tally.over; this.minuteTally.overMs += b.tally.oms; this.minuteTally.dropped += b.dropped; this.minuteTally.rejected += b.rejected;
      if (t - w.minStart >= 60_000) { w.minStart = t; w.minCount = 0; w.severeCount = 0; }
      const sessions = this.d.getSessionCount();
      const windows = this.d.getWindowCount();
      for (const e of b.entries) {
        // Dropped before the budget, so it cannot crowd out real entries.
        if (this.nearPowerEvent(e.t, e.d)) { this.minuteTally.slept++; continue; }
        // Trust-boundary cap, on validated values only.
        if (w.minCount < PER_WINDOW_PER_MIN) w.minCount++;
        else if (e.d >= SEVERE_MS && w.severeCount < SEVERE_PER_WINDOW_PER_MIN) w.severeCount++;
        else { this.minuteTally.over++; this.minuteTally.overMs += e.d; continue; }
        const { k, t: et, ...rest } = e;
        this.minuteTally.entries++;
        this.line(k, { ...rest, sessions, windows, ...(e.d >= SEVERE_MS && this.sys ? { sys: this.sys } : {}), ...(b.kind !== 'main' ? { window: b.kind } : {}), src: b.mode }, w.id, et);
      }
      // Excess switches (ours and the window's own) are only counted.
      this.minuteTally.swOver += b.swOver;
      if (t - w.swStart >= 60_000) { w.swStart = t; w.swCount = 0; }
      for (const s of b.sw) {
        if (w.swCount >= SWITCHES_PER_WINDOW_PER_MIN) { this.minuteTally.swOver++; continue; }
        w.swCount++;
        this.minuteTally.switches++;
        const { t: st, end, ...rest } = s;
        this.line('switch', { ...rest, end, interrupted: end === 'interrupted', ...(b.kind !== 'main' ? { window: b.kind } : {}), src: b.mode }, w.id, st);
      }
      if (b.startup) this.onRendererStartup(b, w.id);
    } catch { /* instrumentation never throws into main */ }
  }

  // ---- startup ----
  noteMainWindowLoaded(): void {
    this.mainLoadedAt = this.now();
    // If the renderer never reports, still write the main-side half.
    this.startupFallback = setTimeout(() => this.writeStartup(null), 30_000);
    this.startupFallback.unref();
  }

  private onRendererStartup(b: CleanBatch, win: string): void {
    if (b.kind !== 'main' || !b.startup) return;
    this.writeStartup({ marks: b.startup.marks, fcp: b.startup.fcp }, win);
  }

  private writeStartup(renderer: { marks: Record<string, number>; fcp: number | null } | null, win?: string): void {
    if (this.startupWritten) return;
    this.startupWritten = true;
    if (this.startupFallback) { clearTimeout(this.startupFallback); this.startupFallback = undefined; }
    const start = this.d.processStartMs();
    const marks: Record<string, number> = {};
    let n = 0;
    for (const m of this.d.getMarks()) if (n++ < 60) marks[appName(m.name)] = Math.max(0, Math.round(m.t - start));
    const row = {
      // Developer builds are much slower; hitch-report.mjs warns. A yes/no only, never a path.
      packaged: this.d.isPackaged === true,
      main: marks,
      loadedMs: this.mainLoadedAt ? Math.max(0, Math.round(this.mainLoadedAt - start)) : null,
      renderer: renderer ?? null,
    };
    this.startupRow = { v: this.d.appVersion, launch: this.launch, ...(win ? { win } : {}), kind: 'startup', ...row };
    this.line('startup', row, win);
  }

  rotationHeader(): Record<string, unknown> | null {
    return this.startupRow ? { ...this.startupRow, ts: new Date(this.now()).toISOString(), copy: true } : null;
  }

  private nearPowerEvent(start: number, d: number): boolean {
    for (const p of this.powerAt) if (p >= start - SLEEP_MARGIN_MS && p <= start + d + SLEEP_MARGIN_MS) return true;
    return false;
  }

  /** One read in flight at a time. */
  private refreshSys(): void {
    if (this.sysReading) return;
    this.sysReading = true;
    void (this.d.readSystem ?? (() => readSystem()))().then((s) => { if (s) this.sys = s; }, () => {}).finally(() => { this.sysReading = false; });
  }

  /** Node cannot merge the event-loop monitor's histogram, so its percentile rows are replayed
   *  as samples; the minute's percentiles then cover the whole minute. */
  private fold(h: Histogram): void {
    let prev = 0;
    for (const [p, v] of h.percentiles) {
      const n = Math.min(60, Math.round(((p - prev) / 100) * h.count));
      for (let i = 0; i < n; i++) this.minuteHist.record(Math.max(1, Math.round(v)));
      prev = p;
    }
    // A 100th-percentile row can round to zero samples; the max must still land in the minute's max.
    this.minuteHist.record(Math.max(1, Math.round(h.max)));
  }

  /** Sleep, wake or (un)lock: the monitor's data spans the gap, so discard it. */
  noteSleep(): void {
    try {
      this.hist.reset(); this.minuteHist.reset(); this.skipTicks = 1; this.lastTick = this.now();
      this.powerAt.push(this.lastTick); if (this.powerAt.length > 8) this.powerAt.shift();
    } catch { /* ignore */ }
  }

  // ---- once a second ----
  onSecond(): void {
    try {
      const h = this.hist;
      const nowMs = this.now();
      if (this.tick % SYS_EVERY_TICKS === 0) this.refreshSys();
      const gap = nowMs - this.lastTick;
      const timerDelay = this.lastTick ? Math.max(0, gap - 1000) : 0;
      this.lastTick = nowMs;
      // The second that held the profiler's own start is not the app stalling.
      if (this.discardTick) { this.discardTick = false; h.reset(); if (++this.tick % 60 === 0) this.onMinute(); return; }
      // Suspend guard: after a sleep the first tick is hours late. Over a minute is not a hitch.
      const slept = this.skipTicks > 0 || gap > SLEEP_GAP_MS || (h.count > 0 && h.max / 1e6 > SLEEP_GAP_MS);
      if (slept) {
        if (this.skipTicks > 0) this.skipTicks--;
        h.reset(); this.minuteHist.reset();
        if (++this.tick % 60 === 0) this.onMinute();
        return;
      }
      // A quiet loop reads ~res; a stall of S is seen late by (S-res, S], so add res/2.
      // This callback can run before the sampler catches up, so timer lateness is a second
      // lower bound: take the maximum, not the sum.
      const histogramMs = h.count > 0 ? Math.max(0, h.max / 1e6 - this.res) + this.res / 2 : 0;
      const maxMs = Math.max(histogramMs, timerDelay);
      if (h.count > 0) this.fold(h);
      h.reset();
      if (maxMs >= STALL_MS) {
        const last = this.d.trace?.last();
        this.stalls++;
        this.line('main-stall', {
          ms: Math.round(maxMs), resMs: this.res, sessions: this.d.getSessionCount(), windows: this.d.getWindowCount(),
          ...(maxMs >= SEVERE_MS && this.sys ? { sys: this.sys } : {}),
          ...(last ? { lastIpc: last.channel, lastIpcAgoMs: Math.round(last.agoMs) } : {}),
        });
        // Saves the covering CPU profile under the same timestamp.
        if (maxMs >= STALL_PROFILE_MIN_MS) void this.d.stallProfiler?.onStall(nowMs, maxMs).catch(() => {});
        // Shorter ones are sampled (see SHORT_STALL_PROFILE_MS).
        else this.d.stallProfiler?.onShortStall?.(nowMs, maxMs);
        if (maxMs >= SHORT_STALL_PROFILE_MS) this.startProfilerOnceSettled(nowMs);
      }
      if (++this.tick % 60 === 0) this.onMinute();
    } catch { /* ignore */ }
  }

  private startProfilerOnceSettled(nowMs: number): void {
    if (this.profilerAsked) return;
    const settled = this.mainLoadedAt ? nowMs - this.mainLoadedAt >= PROFILER_AFTER_LOAD_MS : this.tick >= PROFILER_FALLBACK_TICKS;
    if (!settled) return;
    this.profilerAsked = true;
    if (this.d.stallProfiler?.start?.()) this.discardTick = true;
  }

  // ---- once a minute ----
  onMinute(): void {
    const windows = this.d.getWindowCount();
    const mh = this.minuteHist;
    const loop = mh.count > 0
      ? { p50: r1(Math.max(0, mh.percentile(50) / 1e6 - this.res)), p99: r1(Math.max(0, mh.percentile(99) / 1e6 - this.res)), max: r1(Math.max(0, mh.max / 1e6 - this.res)), res: this.res }
      : { p50: 0, p99: 0, max: 0, res: this.res };
    mh.reset();
    const tally = this.minuteTally;
    this.minuteTally = { frames: 0, framesMs: 0, over: 0, overMs: 0, dropped: 0, rejected: 0, entries: 0, switches: 0, swOver: 0, slept: 0 };
    const stalls = this.stalls;
    this.stalls = 0;
    if (windows < 1) return; // one line per minute only while a window exists
    const procs: Record<string, unknown> = {};
    const renderers: Array<{ ws: number; cpu: number }> = [];
    const agg: Record<string, { n: number; ws: number; cpu: number }> = {};
    try {
      for (const p of this.d.getAppMetrics()) {
        const ws = mb((p.memory?.workingSetSize ?? 0) * 1024); // Electron reports KB
        const cpu = r1(p.cpu?.percentCPUUsage ?? 0);
        if (p.type === 'Tab') { renderers.push({ ws, cpu }); continue; }
        const key = p.type === 'Browser' ? 'browser' : p.type === 'GPU' ? 'gpu' : p.type === 'Utility' ? 'utility' : 'other';
        const a = (agg[key] ??= { n: 0, ws: 0, cpu: 0 });
        a.n++; a.ws = r1(a.ws + ws); a.cpu = r1(a.cpu + cpu);
      }
    } catch { /* getAppMetrics can throw during shutdown */ }
    Object.assign(procs, agg);
    procs.renderer = renderers.sort((a, b) => b.ws - a.ws).slice(0, 12);
    const mem = process.memoryUsage();
    this.line('minute', {
      loop, procs, windows, sessions: this.d.getSessionCount(),
      main: { rss: mb(mem.rss), heapUsed: mb(mem.heapUsed), heapTotal: mb(mem.heapTotal), external: mb(mem.external), arrayBuffers: mb(mem.arrayBuffers) },
      rend: tally, stalls,
      ...(this.sys ? { sys: this.sys } : {}),
      lost: (this.writer as RotatingJsonlWriter).lost ?? 0,
    });
  }

  /** The caller bounds this. */
  async stop(): Promise<void> {
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    if (this.startupFallback) { clearTimeout(this.startupFallback); this.startupFallback = undefined; }
    this.hist.disable?.();
    await this.d.stallProfiler?.stop().catch(() => {});
    await this.writer.flush();
  }
}

export function startHitchRecorder(deps: RecorderDeps): HitchRecorder | null {
  if (hitchLogDisabled(deps.env)) return null;
  const stallProfiler = deps.stallProfiler !== undefined ? deps.stallProfiler
    : createStallProfiler({ dir: join(deps.userDataDir, 'perf', 'stall-profiles') }, deps.env);
  try { return new HitchRecorder({ startTimer: true, ...deps, stallProfiler }); } catch { void stallProfiler?.stop(); return null; }
}
