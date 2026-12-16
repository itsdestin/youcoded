// The Antigravity plan's 5-hour and weekly limits, read with `agy usage --json` (a local command of agy's own; it starts no chat turn).
// WHY one reader for the whole app: the limits belong to the account, not to a chat, and each read starts a process (about 3 seconds).
import os from 'node:os';
import { buildAgyEnv } from './acp-client';
import { isRecord } from './acp-types';
import { runAgyPlugin, type AgyRunner } from './plugin-runner';
import type { AgyUsage, AgyUsageGroup, AgyUsageWindow } from '../../shared/agy-usage';

const READ_TIMEOUT_MS = 30_000;
/** Never more often than this, however many chats ask. */
export const USAGE_MIN_GAP_MS = 60_000;

function windowOf(buckets: unknown[], id: string): AgyUsageWindow | undefined {
  const b = buckets.find((x): x is Record<string, unknown> => isRecord(x) && x.window === id);
  if (!b || typeof b.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) return undefined;
  // agy reports the fraction LEFT; every usage bar in the app shows the percent USED.
  const used = Math.min(100, Math.max(0, (1 - b.remaining_fraction) * 100));
  // WHY the 99 cap: exactly 100 means "used up" to the limit message, so rounding must never turn a sliver that is left into it.
  return { utilization: b.remaining_fraction > 0 ? Math.min(99, Math.round(used)) : 100, resets_at: typeof b.reset_time === 'string' ? b.reset_time : '' };
}

/** Parse the command's output. Null when it is not a usable answer (never a guess, never zeros). Shape: tests/fixtures/agy/usage.json. */
export function parseAgyUsage(stdout: string): AgyUsage | null {
  let root: unknown;
  try { root = JSON.parse(stdout); } catch { return null; /* benign: not JSON means no reading; the caller keeps the last one */ }
  const data = isRecord(root) && isRecord(root.command) && isRecord(root.command.data) ? root.command.data : null;
  if (!data || !Array.isArray(data.groups)) return null;
  const out: AgyUsage = [];
  for (const g of data.groups) {
    if (!isRecord(g) || typeof g.name !== 'string' || !Array.isArray(g.buckets)) continue;
    // WHY the description: it is the only place agy says which models share a limit ("Models within this group: A, B, C").
    const listed = typeof g.description === 'string' ? g.description.slice(g.description.indexOf(':') + 1) : '';
    const five_hour = windowOf(g.buckets, '5h');
    const seven_day = windowOf(g.buckets, 'weekly');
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
  log?: (message: string, data?: Record<string, unknown>) => void;
}

const laterWithTimer = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.(); // WHY: a waiting usage read must never keep the app open
  return () => clearTimeout(t);
};

export class AgyUsageReader {
  private latest: AgyUsage | null = null;
  private lastStart = -Infinity;
  private reading = false;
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
    if (!this.reading && wait <= 0) { void this.read(); return; }
    this.cancelLater = (this.deps.later ?? laterWithTimer)(() => { this.cancelLater = null; this.refresh(); }, Math.max(wait, 1000));
  }

  /** The next reading that STARTS from now on (null if it fails). Used after a failed turn, when an older reading proves nothing. */
  nextReading(): Promise<AgyUsage | null> {
    if (this.disposed) return Promise.resolve(null);
    const answer = new Promise<AgyUsage | null>((resolve) => { this.waiters.push(resolve); });
    this.refresh();
    return answer;
  }

  /** Forget the numbers (agy said the person is signed out: they belong to an account that is no longer there). */
  clear(): void {
    this.epoch += 1;
    if (!this.latest) return;
    this.latest = null;
    this.onChange();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelLater?.();
    this.cancelLater = null;
    for (const w of this.waiters.splice(0)) w(null);
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }

  private async read(): Promise<void> {
    this.reading = true;
    this.lastStart = this.now();
    const waiting = this.waiters.splice(0);
    const epoch = this.epoch;
    let usage: AgyUsage | null = null;
    try {
      const agy = await this.deps.findAgy();
      if (agy) {
        // WHY the temp folder: the command is about the account; it must not pick up any project's Antigravity settings.
        const r = await (this.deps.run ?? runAgyPlugin)(agy, ['usage', '--json'], buildAgyEnv(process.env), os.tmpdir(), READ_TIMEOUT_MS);
        usage = r.code === 0 ? parseAgyUsage(r.stdout) : null;
        if (!usage) this.deps.log?.('antigravity usage could not be read', { code: r.code, stderr: r.stderr.slice(0, 300) });
      }
    } catch (e) { this.deps.log?.('antigravity usage could not be read', { error: String(e) }); }
    this.reading = false;
    // WHY a failed read keeps the last numbers: they age out by their own reset time, and a blink to nothing would look like a fault.
    if (usage && epoch === this.epoch && !this.disposed) {
      const changed = JSON.stringify(usage) !== JSON.stringify(this.latest);
      this.latest = usage;
      if (changed) this.onChange();
    }
    for (const w of waiting) w(epoch === this.epoch ? usage : null);
  }
}
