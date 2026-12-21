// Always-on, low-overhead "hitch recorder" (perf gap review M1-M3, 2026-10-05).
//
// WHAT IT IS: one private local file, `<userData>/perf/hitches.jsonl` (+ `hitches.1.jsonl`
// after rotation, ~10 MiB max in total), one JSON object per line. It records each time a
// window froze for 100 ms or more, each slow keypress/click, each time the main process
// stopped answering, once a minute the memory/CPU of every app process, and once per launch
// the startup timings. Read it with `scripts/perf-lab/hitch-report.mjs`.
//
// RECORDED, per line (always): ts (ISO), v (app version), launch (random id of this launch),
// win (window id w1, w2 ... of this launch), kind.
//  - frame:  duration, blocking time, style+layout time, render time, whether a keypress/click
//            was waiting, and the 3 slowest scripts of the APP'S OWN BUNDLE: invoker type (fixed list),
//            invoker (none for script starts; "url" for anything path-like; TAG.onevent for element
//            listeners, ids and classes dropped), function name, bundle file BASENAME (index-abc.js),
//            character position, ms, forced-layout ms. A script from anywhere else is "other" with no name.
//  - event:  type (keydown/pointerdown/pointerup/click/input), duration, input delay, handler
//            time, wait-to-draw time, a COARSE target kind (terminal/text-input/chat/other).
//  - task:   duration only (fallback when the browser has no long-animation-frame).
//  - context, only when a hitch is recorded: page visible/hidden, focused, view mode
//            (chat/terminal), whether a dialog or full screen is open (yes/no), pixel ratio,
//            DOM element count (at most every 10 s), session COUNT, window COUNT.
//  - switch: one per session switch in a window (2026-10-05, "switch marks"): cause (pill/menu/key/drawer/auto/other), view
//            (chat/terminal), destination kind (claude/native/shell), whether it was streaming, ms to the first frame that
//            shows the new pane, ms until its content stopped changing (or why that is unknown), counts only (open sessions,
//            entries at first frame / at settle, DOM mutations, layout shifts, long frames, worst slow-input delay), ms since the
//            previous switch, first visit or revisit. Every field is an enum or a number (validated in hitch-validate.ts); no id.
//  - main-stall: how many ms the main process did not respond (a sleep/resume or a "stall" over a
//            minute is discarded), and the NAME of the last IPC channel it started plus how long ago
//            (a hint, not proof).
//  - minute: event-loop delay p50/p99/max, memory + CPU % per process type (browser, each
//            renderer, GPU, utility), main-process heap, window count, session count, and
//            the renderers' tallies of 50-100 ms frames.
//  - startup: millisecond gaps between the boot marks, first window loaded, the renderer's
//            yc:* marks and first-contentful-paint, and `packaged` (boolean: installed build vs developer build).
// EVERY STRING that reaches the file is an enum or a tight pattern, enforced here (hitch-validate.ts), not
// trusted from the window: invoker type (6 fixed names), invoker (url, TAG.onevent, or a short letters-only API name like Window.requestAnimationFrame, else "other"), function
// (^[A-Za-z_$][\w$.]{0,59}$ else dropped), source (^[\w.-]{1,60}\.(js|mjs)$, "inline" or "other"), event type (5
// fixed), target kind (5 fixed), mode and window kind (fixed), view mode (^[a-z][a-z0-9-]{0,19}$), visibility (3
// fixed), mark names (^yc:[a-z0-9:-]{1,40}$ from the window; app mark names matched against a name pattern in
// main), IPC channel names (^[A-Za-z0-9_:.*-]{1,60}$ with id-like runs masked, else "?"), process-type keys (fixed:
// browser, gpu, utility, other, renderer), plus ids this module generates itself. Free text is dropped, never trimmed.
// NEVER recorded: message text, prompts, file names or paths of the user's files, keys typed,
// element text, ids or classes, session names (only the COUNT), URLs, tokens. Function names and bundle
// file basenames are the app's own code, never user content: only scripts under the window's own app
// directory are named. User HTML (HtmlView, Pages) runs in sandboxed opaque-origin frames and Office in its
// own sealed office:// origin, so the browser does not attribute their scripts to this window.
//
// COST RULES: nothing here blocks (all writes async, batched, <= one flush / 2 s); the recurring
// work is ONE unref'd 1 s interval (reads event-loop delay; every 60th tick also writes the minute
// line) plus Node's event-loop sampler (a timer every 100 ms, see DEFAULT_RESOLUTION_MS for what it
// costs and why) — justified because stall detection and the memory-over-hours record need a clock. Renderer data is re-validated field by field (hitch-validate.ts) and
// rate-limited again here, so a compromised renderer cannot flood or poison the file.
// OFF SWITCH: env YOUCODED_HITCH_LOG=0 turns everything off (no file, no timers, no hooks).
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { monitorEventLoopDelay, createHistogram, type Histogram, type RecordableHistogram } from 'node:perf_hooks';
import { RotatingJsonlWriter } from './hitch-log-writer';
import { validateBatch, appName, type CleanBatch } from './hitch-validate';
import { startStallProfiler, STALL_PROFILE_MIN_MS } from './stall-profiler';
import { readSystem, type SysSample } from './hitch-system';

export const HITCH_CHANNEL = 'perf:hitch-batch';
/** A main-process stall is written at or above this many ms. */
const STALL_MS = 100;
/** Event-loop sampling interval. WHY 100 and tunable: each sample is a timer wake-up of the main process, and in Electron a
 *  wake-up is far dearer than in plain Node. Measured idle on the rig (2026-10-05, main process, % of one core, recorder
 *  off 0.25-0.32): 20 ms -> 1.4-1.7, 50 ms -> 0.9, 100 ms -> 0.6, 250 ms -> 0.37. 100 ms keeps a stall's length accurate to
 *  about +/-50 ms (see onSecond) for ~0.3 of a core-percent; env YOUCODED_HITCH_LOOP_MS (10-1000) overrides. */
const DEFAULT_RESOLUTION_MS = 100;
export function loopResolution(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.YOUCODED_HITCH_LOOP_MS);
  return Number.isFinite(n) && n >= 10 && n <= 1000 ? Math.round(n) : DEFAULT_RESOLUTION_MS;
}
/** A tick-to-tick gap or stall this long (ms) is a suspend/resume, never an app hitch. */
const SLEEP_GAP_MS = 60_000;
/** WHY (2026-12-21): a window freeze that spans a sleep is the laptop sleeping, not the app freezing. The owner's log
 *  recorded the lid-open after a suspend as a 27 s "freeze" (and a 4.6 s one at another wake): the window's long-frame
 *  entry is under the 60 s plausibility cap, so the window half kept it. Main knows the power events, so any window entry
 *  whose span comes within this margin of one is dropped (counted in the minute line's rend.slept). */
const SLEEP_MARGIN_MS = 10_000;
/** How often the whole-computer reading (hitch-system.ts) is refreshed; a severe hitch carries the latest one. */
const SYS_EVERY_TICKS = 5;
const PER_WINDOW_PER_MIN = 30;
// WHY: small interactions can exhaust the first-30 budget before a multi-second freeze arrives.
// Keep five additional >=1 s details, never an unlimited severe-event bypass. Mirrored in preload (sandbox).
const SEVERE_PER_WINDOW_PER_MIN = 5;
const SEVERE_MS = 1000;
/** Switch lines per window per minute (separate from the 30 above: a rapid A-B-A-B flip is 4 a second, and every one is wanted). */
const SWITCHES_PER_WINDOW_PER_MIN = 120;
const BATCHES_PER_WINDOW_PER_MIN = 40;

export function hitchLogDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.YOUCODED_HITCH_LOG === '0';
}

// --- "what was main last doing" hook -------------------------------------------------------
export interface IpcTrace { last(): { channel: string; agoMs: number } | null }

/** Wrap ipcMain.handle / ipcMain.on ONCE, before the handlers register, so the recorder can say
 *  which channel main started last. A wrapper only stores a name and a timestamp (nanoseconds).
 *  `wrapper.listener` keeps ipcMain.off(channel, original) working (EventEmitter looks for it). */
export function traceIpc(ipcMain: { handle: (...a: any[]) => any; on: (...a: any[]) => any }, now: () => number = Date.now): IpcTrace {
  let channel = '';
  let at = 0;
  const wrap = (ch: unknown, fn: (...a: any[]) => any) => {
    // Channel names are app constants, but a dynamic one could carry an id: mask long id-like runs.
    const name = appName(ch);
    // The recorder's own batches are not 'work main was doing' — leave them out or every stall names us.
    if (ch === HITCH_CHANNEL) return fn;
    const w = function (this: unknown, ...args: any[]) { channel = name; at = now(); return fn.apply(this, args); };
    (w as any).listener = fn;
    return w;
  };
  const origHandle = ipcMain.handle.bind(ipcMain);
  const origOn = ipcMain.on.bind(ipcMain);
  ipcMain.handle = (ch: unknown, fn: (...a: any[]) => any) => origHandle(ch, wrap(ch, fn));
  // EventEmitter's once() hands us ITS wrapper (it carries `.listener`). Wrapping that would hide the original from
  // off(channel, original) and stop once-wrappers removing themselves, so once-registrations are passed through untraced.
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
  stallProfiler?: { onStall: (endedAtMs: number, ms: number) => Promise<void>; onShortStall?: (endedAtMs: number, ms: number) => void; stop: () => Promise<void> } | null;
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
  /** This launch's startup line, re-written at the top of a fresh file after a rotation (hitch-log-writer header). */
  private startupRow: Record<string, unknown> | null = null;
  private stalls = 0;
  private skipTicks = 0;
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
      // WHY: without pruning, a long launch that opens and closes 64 windows would silently drop every later batch.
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
        // A freeze spanning a sleep is dropped before the budget, so it cannot crowd out real entries that minute.
        if (this.nearPowerEvent(e.t, e.d)) { this.minuteTally.slept++; continue; }
        // Independent trust-boundary cap: first 30 of any duration, then only five validated severe details.
        // WHY validate first: a renderer-supplied priority flag or malformed duration cannot buy a reserved slot.
        if (w.minCount < PER_WINDOW_PER_MIN) w.minCount++;
        else if (e.d >= SEVERE_MS && w.severeCount < SEVERE_PER_WINDOW_PER_MIN) w.severeCount++;
        else { this.minuteTally.over++; this.minuteTally.overMs += e.d; continue; }
        const { k, t: et, ...rest } = e;
        this.minuteTally.entries++;
        this.line(k, { ...rest, sessions, windows, ...(e.d >= SEVERE_MS && this.sys ? { sys: this.sys } : {}), ...(b.kind !== 'main' ? { window: b.kind } : {}), src: b.mode }, w.id, et);
      }
      // Switch marks: an independent per-window cap, and the excess (this side's AND the window's own) is only COUNTED.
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
  /** Called when the main window's page has loaded (perfMark main:main-window:did-finish-load). */
  noteMainWindowLoaded(): void {
    this.mainLoadedAt = this.now();
    // If the renderer never reports (broken page, off-switch in preload), still write the main-side half after 30 s.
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
      // WHY: the lab found a developer build switches sessions ~3x slower than the installed app, and the owner's first
      // recording came from a dev window. A plain yes/no (never a path or version string) lets hitch-report.mjs warn.
      packaged: this.d.isPackaged === true,
      main: marks,
      loadedMs: this.mainLoadedAt ? Math.max(0, Math.round(this.mainLoadedAt - start)) : null,
      renderer: renderer ?? null,
    };
    this.startupRow = { v: this.d.appVersion, launch: this.launch, ...(win ? { win } : {}), kind: 'startup', ...row };
    this.line('startup', row, win);
  }

  /** The line a fresh file starts with after a rotation: this launch's startup line, marked as a copy (or null before it exists). */
  rotationHeader(): Record<string, unknown> | null {
    return this.startupRow ? { ...this.startupRow, ts: new Date(this.now()).toISOString(), copy: true } : null;
  }

  /** A window entry spanning [start, start+d] that comes within SLEEP_MARGIN_MS of a power event spans a sleep. */
  private nearPowerEvent(start: number, d: number): boolean {
    for (const p of this.powerAt) if (p >= start - SLEEP_MARGIN_MS && p <= start + d + SLEEP_MARGIN_MS) return true;
    return false;
  }

  /** Refresh the whole-computer reading without ever blocking (one read in flight at a time). */
  private refreshSys(): void {
    if (this.sysReading) return;
    this.sysReading = true;
    void (this.d.readSystem ?? (() => readSystem()))().then((s) => { if (s) this.sys = s; }, () => {}).finally(() => { this.sysReading = false; });
  }

  /** Fold this second's distribution into the minute histogram, then the caller resets the second's.
   *  WHY not histogram.add(): Node only merges RecordableHistograms, not the event-loop monitor's.
   *  The monitor's percentile table (a handful of rows) is replayed as samples — at most ~50 per
   *  second — so the minute's p50/p99 are real percentiles of the whole minute, not of one second. */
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

  /** The computer slept, woke or (un)locked: whatever the monitor holds spans the gap, so discard it and skip the next tick. */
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
      // WHY (suspend guard): after a sleep the first tick is hours late (Windows' monotonic clock even counts the sleep).
      // A wall-clock gap or a "stall" over a minute is not a hitch of this app; discard it and its histogram.
      const slept = this.skipTicks > 0 || gap > SLEEP_GAP_MS || (h.count > 0 && h.max / 1e6 > SLEEP_GAP_MS);
      if (slept) {
        if (this.skipTicks > 0) this.skipTicks--;
        h.reset(); this.minuteHist.reset();
        if (++this.tick % 60 === 0) this.onMinute();
        return;
      }
      // The histogram records tick-to-tick gaps, so a quiet loop reads ~res; the delay is the excess. A stall of S ms makes
      // the next tick late by anywhere in (S-res, S], so S is estimated at delay + res/2 (accurate to +/- res/2) and a line is
      // written when that estimate reaches STALL_MS.
      // WHY: the 1 s callback can run before the sampler catches up, then reset away a real block.
      // Timer lateness is an independent lower bound, even with an empty/quiet histogram; take the
      // maximum, not the sum. Sleep exclusions above still apply and backwards clock jumps clamp to zero.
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
        // A long stall also saves the CPU profile that covers it, named with the SAME timestamp as the line above.
        if (maxMs >= STALL_PROFILE_MIN_MS) void this.d.stallProfiler?.onStall(nowMs, maxMs).catch(() => {});
        // A shorter one is noted for a sampled profile (at most one per 10 minutes; see SHORT_STALL_PROFILE_MS).
        else this.d.stallProfiler?.onShortStall?.(nowMs, maxMs);
      }
      if (++this.tick % 60 === 0) this.onMinute();
    } catch { /* ignore */ }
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

  /** Flush at quit. Bounded by the caller. */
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
  // The stall profiler (stall-profiler.ts) rides along with the recorder: same off-switch family, same perf/ folder.
  const stallProfiler = deps.stallProfiler !== undefined ? deps.stallProfiler
    : startStallProfiler({ dir: join(deps.userDataDir, 'perf', 'stall-profiles') }, deps.env);
  try { return new HitchRecorder({ startTimer: true, ...deps, stallProfiler }); } catch { void stallProfiler?.stop(); return null; }
}
