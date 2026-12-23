// Daily and hourly usage totals, kept on this computer for 90 days (usage view, card #231).
//
// One file holds its counts AND whatever its writer needs to know what is already counted (`marks`), so a crash
// can never leave the two disagreeing.
import fs from 'fs';
import { createDebouncedJsonWriter, type DebouncedJsonWriter } from './debounced-json-writer';
import { reportFailure } from './report-failure';
import type { UsageProviderId } from '../shared/usage-types';

export const KEPT_DAYS = 90;
const KEPT_HOURS = 25;
const HOUR = 3_600_000;

export interface UsageCounts {
  /** The whole prompt, cached parts included. */
  in: number;
  out: number;
  cr: number;
  cw: number;
  /** Money billed for these tokens. */
  usd: number;
  /** Tokens billed per use whose price was unknown, so `usd` does not cover them. */
  unpriced: number;
}

export interface UsageRecord {
  provider: UsageProviderId;
  model: string;
  at: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd?: number;
  unpricedTokens?: number;
}

/** A plan window's fill at one moment: [time, percent, when that window resets]. */
type LimitPoint = [number, number, number];

export interface LedgerData {
  v: 1;
  since: number;
  days: Record<string, Record<string, UsageCounts>>;
  hours: Record<string, Record<string, UsageCounts>>;
  limits: Record<string, LimitPoint[]>;
  marks?: unknown;
}

/** The computer's own calendar day, `YYYY-MM-DD`. */
export function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Midnight `back` days before `now`. Calendar arithmetic, so a clock change cannot skip or repeat a day. */
export function dayStart(now: number, back: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - back);
  return d.getTime();
}

const bucketKey = (provider: string, model: string) => `${provider}|${model}`;

export function parseBucketKey(key: string): { provider: UsageProviderId; model: string } {
  const at = key.indexOf('|');
  return { provider: key.slice(0, at) as UsageProviderId, model: key.slice(at + 1) };
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

export class UsageLedger {
  private data: LedgerData | null = null;
  private loading: Promise<LedgerData> | null = null;
  private readonly writer: DebouncedJsonWriter;
  private prunedAt = 0;

  constructor(private readonly file: string, private readonly now: () => number = Date.now) {
    this.writer = createDebouncedJsonWriter({ file, getValue: () => this.data, delayMs: 2000 });
  }

  /** The totals, read once. Throws when the file exists and cannot be read, so it is never written over; a
   *  failed read is retried by the next call. */
  ready(): Promise<LedgerData> {
    if (this.data) return Promise.resolve(this.data);
    this.loading ??= this.load().then(
      (d) => { this.data = d; this.prune(); return d; },
      (err) => { this.loading = null; throw err; },
    );
    return this.loading;
  }

  private fresh(): LedgerData {
    return { v: 1, since: this.now(), days: {}, hours: {}, limits: {} };
  }

  private async load(): Promise<LedgerData> {
    let text: string;
    try {
      text = await fs.promises.readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return this.fresh();
      throw err;
    }
    try {
      const d = JSON.parse(text);
      if (d?.v === 1 && typeof d.since === 'number' && isObj(d.days) && isObj(d.hours) && isObj(d.limits)) return d as LedgerData;
    } catch { /* benign: handled as damaged below */ }
    // Damaged: keep it for a person to look at and count again from now, rather than fail on every open.
    await fs.promises.rename(this.file, `${this.file}.damaged`);
    reportFailure({ what: 'usage totals were damaged and set aside', where: 'usage-store' });
    return this.fresh();
  }

  /** Call only after `ready()`. */
  private get loaded(): LedgerData {
    if (!this.data) throw new Error('usage totals are not loaded');
    return this.data;
  }

  add(rec: UsageRecord): void {
    const d = this.loaded;
    const now = this.now();
    if (rec.at < dayStart(now, KEPT_DAYS - 1)) return;
    const key = bucketKey(rec.provider, rec.model);
    const into = (map: Record<string, Record<string, UsageCounts>>, slot: string) => {
      const c = ((map[slot] ??= {})[key] ??= { in: 0, out: 0, cr: 0, cw: 0, usd: 0, unpriced: 0 });
      c.in += rec.inputTokens;
      c.out += rec.outputTokens;
      c.cr += rec.cacheReadTokens;
      c.cw += rec.cacheCreationTokens;
      c.usd += rec.costUsd ?? 0;
      c.unpriced += rec.unpricedTokens ?? 0;
    };
    into(d.days, dayKey(rec.at));
    if (rec.at > now - KEPT_HOURS * HOUR) into(d.hours, String(Math.floor(rec.at / HOUR) * HOUR));
    this.save();
  }

  /** Note how full a window is. Only a change is kept: the line holds its value until the next point. */
  sample(series: string, pct: number, resetsAt: number): void {
    const d = this.loaded;
    const points = (d.limits[series] ??= []);
    const last = points[points.length - 1];
    // Providers restate the same reset time a few seconds apart.
    if (last && last[1] === pct && Math.abs(last[2] - resetsAt) < 5 * 60_000) return;
    points.push([this.now(), pct, resetsAt]);
    this.save();
  }

  /** The writer's own record of what is already counted. */
  get marks(): unknown { return this.loaded.marks; }
  setMarks(marks: unknown): void { this.loaded.marks = marks; this.save(); }

  private prune(): void {
    const d = this.loaded;
    const now = this.now();
    this.prunedAt = now;
    const oldestDay = dayKey(dayStart(now, KEPT_DAYS - 1));
    for (const k of Object.keys(d.days)) if (k < oldestDay) delete d.days[k];
    for (const k of Object.keys(d.hours)) if (Number(k) <= now - KEPT_HOURS * HOUR) delete d.hours[k];
    const oldest = dayStart(now, KEPT_DAYS - 1);
    for (const [series, points] of Object.entries(d.limits)) {
      const kept = points.filter((p) => p[0] >= oldest);
      if (kept.length !== points.length) d.limits[series] = kept;
    }
  }

  private save(): void {
    // Not on every count: the first look through a long history adds tens of thousands in a row.
    if (this.now() - this.prunedAt >= 60_000) this.prune();
    this.writer.schedule();
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }
}
