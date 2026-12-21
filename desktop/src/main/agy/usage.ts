// The Antigravity plan's 5-hour and weekly limits, read with `agy usage --json` (a local command of agy's own; it starts no chat turn).
// WHY one reader for the whole app: the limits belong to the account, not to a chat, and each read starts a process (about 3 seconds).
import os from 'node:os';
import { buildAgyEnv } from './acp-client';
import { isRecord } from './acp-types';
import { later, failureKind } from './helpers';
import { runAgyCommand, type AgyRunner } from './plugin-runner';
import type { AgyUsage, AgyUsageGroup, AgyUsageWindow } from '../../shared/agy-usage';

const READ_TIMEOUT_MS = 30_000;
/** Never more often than this, however many chats ask. */
export const USAGE_MIN_GAP_MS = 60_000;
/** Numbers older than this are dropped as soon as a refresh fails: by then they may belong to another account or describe a long-gone limit. */
export const USAGE_MAX_AGE_MS = 30 * 60_000;

/** The share left (0-1) as the answer's own text gives it: one tab-separated line per limit, "Gemini Models<TAB>Five Hour Limit Remaining<TAB>96%<TAB>...". */
function leftInText(response: unknown, group: string, limit: unknown): number | undefined {
  if (typeof response !== 'string' || typeof limit !== 'string') return undefined;
  const cells = response.split('\n').map((line) => line.split('\t')).find((c) => c[0] === group && c[1] === limit);
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(cells?.[2]?.trim() ?? '');
  return percent ? Number(percent[1]) / 100 : undefined;
}

type Log = (message: string, data?: Record<string, unknown>) => void;

function windowOf(group: string, buckets: unknown[], id: string, response: unknown, log?: Log): AgyUsageWindow | undefined {
  const b = buckets.find((x): x is Record<string, unknown> => isRecord(x) && x.window === id);
  if (!b) return undefined;
  const resets_at = typeof b.reset_time === 'string' ? b.reset_time : '';
  // WHY the text as a second source: agy leaves empty fields out of its answer, so a limit at exactly 0 may arrive without its number, and
  // dropping it would hide the limit at the one moment it matters.
  const left = typeof b.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction) ? b.remaining_fraction : leftInText(response, group, b.name);
  if (left === undefined) {
    log?.('antigravity gave no number for a limit', { group, window: id });
    return { utilization: null, resets_at };
  }
  // agy reports the fraction LEFT; every usage bar in the app shows the percent USED.
  const used = Math.min(100, Math.max(0, (1 - left) * 100));
  // WHY the 99 cap: exactly 100 means "used up" to the limit message, so rounding must never turn a sliver that is left into it.
  return { utilization: left > 0 ? Math.min(99, Math.round(used)) : 100, resets_at };
}

/** Parse the command's output. Null when it is not a usable answer (never a guess, never zeros). Shape: tests/fixtures/agy/usage.json. */
export function parseAgyUsage(stdout: string, log?: Log): AgyUsage | null {
  let root: unknown;
  try { root = JSON.parse(stdout); } catch { return null; /* benign: not JSON means no reading; the caller keeps the last one */ }
  if (!isRecord(root) || !isRecord(root.command) || !isRecord(root.command.data)) return null;
  const data = root.command.data;
  if (!Array.isArray(data.groups)) return null;
  const out: AgyUsage = [];
  for (const g of data.groups) {
    if (!isRecord(g) || typeof g.name !== 'string' || !Array.isArray(g.buckets)) continue;
    // WHY the description: it is the only place agy says which models share a limit ("Models within this group: A, B, C").
    const listed = typeof g.description === 'string' ? g.description.slice(g.description.indexOf(':') + 1) : '';
    const five_hour = windowOf(g.name, g.buckets, '5h', root.response, log);
    const seven_day = windowOf(g.name, g.buckets, 'weekly', root.response, log);
    if (!five_hour && !seven_day) continue;
    const group: AgyUsageGroup = { name: g.name, models: listed.split(',').map((m) => m.trim()).filter(Boolean), ...(five_hour ? { five_hour } : {}), ...(seven_day ? { seven_day } : {}) };
    out.push(group);
  }
  return out.length ? out : null;
}

export interface AgyUsageReaderDeps {
  /** The same `agy` the chats run (null = not installed). */
  findAgy: () => Promise<string | null>;
  run?: AgyRunner;
  now?: () => number;
  /** Run `fn` after `ms`; answers a cancel. */
  later?: (fn: () => void, ms: number) => () => void;
  log?: Log;
}

export class AgyUsageReader {
  private latest: AgyUsage | null = null;
  private lastStart = -Infinity;
  private reading: Promise<AgyUsage | null> | null = null;
  private readAt = -Infinity;
  private readonly stop = new AbortController();
  private cancelLater: (() => void) | null = null;
  private waiters: Array<(usage: AgyUsage | null) => void> = [];
  private disposed = false;
  /** Bumped by clear(), so a read that began before a sign-out cannot bring the old account's numbers back. */
  private epoch = 0;
  onChange: () => void = () => undefined;

  constructor(private readonly deps: AgyUsageReaderDeps) {}

  current(): AgyUsage | null { return this.latest; }

  /**
   * Ask for a fresh reading; returns at once. A request inside the minute (or during a read) is remembered and served by ONE read when the
   * minute is up. WHY not dropped: the last turn of a burst is the one whose cost the person wants to see.
   */
  refresh(): void {
    if (this.disposed || this.cancelLater) return;
    const wait = this.lastStart + USAGE_MIN_GAP_MS - this.now();
    if (!this.reading && wait <= 0) { this.reading = this.read(); return; }
    this.cancelLater = (this.deps.later ?? later)(() => { this.cancelLater = null; this.refresh(); }, Math.max(wait, 1000));
  }

  /** The next reading that STARTS from now on (null if it fails). Used after a failed turn, when an older reading proves nothing. */
  nextReading(): Promise<AgyUsage | null> {
    if (this.disposed) return Promise.resolve(null);
    const answer = new Promise<AgyUsage | null>((resolve) => { this.waiters.push(resolve); });
    this.refresh();
    return answer;
  }

  /** True when a reading is running or may start now (the minute since the last one is up): asking would not wait out the minute. */
  readingSoon(): boolean { return !!this.reading || this.lastStart + USAGE_MIN_GAP_MS - this.now() <= 0; }

  /** The reading that is running now, else the next one. For a person who just asked to see the numbers. */
  soonestReading(): Promise<AgyUsage | null> { return this.reading ?? this.nextReading(); }

  /** Forget the numbers (agy said the person is signed out: they belong to an account that is no longer there). */
  clear(): void {
    this.epoch += 1;
    if (!this.latest) return;
    this.latest = null;
    this.onChange();
  }

  /** Nobody is left to show numbers to: drop the read that is waiting for its minute. One already running finishes by itself. */
  stopWaiting(): void {
    this.cancelLater?.();
    this.cancelLater = null;
    for (const w of this.waiters.splice(0)) w(null);
  }

  dispose(): void {
    this.disposed = true;
    this.stopWaiting();
    this.stop.abort(); // the app is closing: its own timeout goes with it, so a hung `agy usage` would stay behind
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  private async read(): Promise<AgyUsage | null> {
    this.lastStart = this.now();
    const waiting = this.waiters.splice(0);
    const epoch = this.epoch;
    let usage: AgyUsage | null = null;
    try {
      const agy = await this.deps.findAgy();
      if (agy) {
        // WHY the temp folder: the command is about the account; it must not pick up any project's Antigravity settings.
        const r = await (this.deps.run ?? runAgyCommand)(agy, ['usage', '--json'], buildAgyEnv(process.env), os.tmpdir(), READ_TIMEOUT_MS, this.stop.signal);
        usage = r.code === 0 ? parseAgyUsage(r.stdout, this.deps.log) : null;
        if (!usage) this.deps.log?.('antigravity usage could not be read', { code: r.code });
      }
    } catch (e) { this.deps.log?.('antigravity usage could not be read', { error: failureKind(e) }); }
    this.reading = null;
    // WHY a failed read keeps the last numbers for a while: a blink to nothing would look like a fault. Not for ever: USAGE_MAX_AGE_MS.
    if (usage && epoch === this.epoch && !this.disposed) {
      this.readAt = this.now();
      const changed = JSON.stringify(usage) !== JSON.stringify(this.latest);
      this.latest = usage;
      if (changed) this.onChange();
    } else if (!usage && this.latest && !this.disposed && this.now() - this.readAt >= USAGE_MAX_AGE_MS) {
      this.clear();
    }
    const answer = epoch === this.epoch ? usage : null;
    for (const w of waiting) w(answer);
    return answer;
  }
}
