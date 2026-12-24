// The usage view's figures (design 2026-09-29, card #231): what was used, by hour and day, per provider and
// model, plus the limits and balances as they stand. Nothing here leaves this computer.
//
// Two files in the profile folder: turns this app ran (built-in assistant, its helpers, Antigravity), and Claude
// Code's records (usage-claude-scan.ts). Prices for the plan estimates are applied when the view is read.
import fs from 'fs';
import path from 'path';
import { dayKey, dayStart, KEPT_DAYS, parseBucketKey, UsageLedger, type LedgerData, type UsageCounts } from './usage-store';
import { scanClaudeRecords } from './usage-claude-scan';
import { costForUsage, type ModelPricing } from './harness/pricing';
import { reportFailure } from './report-failure';
import type { AgyUsage } from '../shared/agy-usage';
import { type CatalogModel, type DirectProviderType, type ProviderStatus } from '../shared/provider-types';
import type { TranscriptEvent } from '../shared/types';
import type {
  ChatGptUsageExtras, LimitSeries, UsageAccounts, UsageEntry, UsageHistory, UsagePlanWindows, UsageProviderId, UsageSlot,
} from '../shared/usage-types';

const HOUR = 3_600_000;
const SAMPLE_MS = 60_000;
/** The first look through Claude Code's records waits until the app has finished opening. */
const FIRST_SCAN_MS = 90_000;
const SCAN_EVERY_MS = 60 * 60_000;
const SCAN_FRESH_MS = 30_000;
/** How long the view waits for a look before showing what it has and asking again. */
const SCAN_WAIT_MS = 2500;
const BALANCE_FRESH_MS = 3 * 60_000;
const BALANCE_TIMEOUT_MS = 8000;
const COUNTED_KEPT = 2000;

export interface SpentBy {
  modelId: string;
  providerType?: string;
  /** The model runs on this computer (a local engine, Ollama, LM Studio): nobody is billed. */
  runsHere?: boolean;
}

function providerOf({ providerType, runsHere }: SpentBy): UsageProviderId {
  if (providerType === 'chatgpt' || providerType === 'antigravity' || providerType === 'openrouter') return providerType;
  if (providerType === 'local-engine' || runsHere) return 'local';
  return 'api'; // a direct key, a custom endpoint, or unknown (counted as paid, as the status bar does)
}

export interface UsageServiceDeps {
  /** The profile folder. */
  dir: string;
  claudeProjectsDir: string;
  /** Claude plan windows as hook-scripts/statusline.sh last wrote them. */
  claudeUsageCache: string;
  chatgpt: () => { usageForStatus(): UsagePlanWindows | null; extrasForStatus(): ChatGptUsageExtras | null } | null;
  agyUsage: () => AgyUsage | null;
  providers: () => Promise<ProviderStatus[]>;
  /** The OpenRouter key, only while it is one OpenRouter accepted. */
  openRouterKey: () => Promise<{ key: string; baseUrl: string } | null>;
  catalog: {
    listPrice(vendor: DirectProviderType, modelId: string): Promise<{ label: string; pricing?: ModelPricing } | null>;
    get(providers: ProviderStatus[], opts?: { cacheOnly?: boolean }): Promise<CatalogModel[]>;
  };
  fetch?: typeof fetch;
  now?: () => number;
}

const PLAN_VENDOR: Partial<Record<UsageProviderId, DirectProviderType>> = { 'claude-code': 'anthropic', chatgpt: 'openai' };
const BILLED: ReadonlySet<UsageProviderId> = new Set(['openrouter', 'api']);

export class UsageService {
  private readonly turns: UsageLedger;
  private readonly claude: UsageLedger;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private scanning: Promise<void> | null = null;
  private scannedAt = -Infinity;
  private balance: { fingerprint: string; value: NonNullable<UsageAccounts['openrouter']> } | null = null;
  private balanceStale = true;
  private asking: Promise<UsageAccounts['openrouter'] | null> | null = null;
  /** Event ids already counted, so one delivered twice is counted once. */
  private readonly counted = new Set<string>();
  private noting: Promise<void> = Promise.resolve();

  constructor(private readonly deps: UsageServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.fetchImpl = deps.fetch ?? fetch;
    this.turns = new UsageLedger(path.join(deps.dir, 'usage-history.json'), this.now);
    this.claude = new UsageLedger(path.join(deps.dir, 'usage-claude.json'), this.now);
  }

  start(): void {
    const later = (t: ReturnType<typeof setTimeout>) => { (t as { unref?: () => void }).unref?.(); this.timers.push(t); };
    // Counting starts now, so "since" is the day the person first ran a version that counts.
    this.noting = this.noting.then(() => this.turns.ready()).then(() => {}, (e) => this.failed('usage totals could not be read', e));
    later(setInterval(() => { void this.sampleLimits(); }, SAMPLE_MS));
    later(setTimeout(() => { void this.scan(); }, FIRST_SCAN_MS));
    later(setInterval(() => { void this.scan(); }, SCAN_EVERY_MS));
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  private failed(what: string, cause: unknown): void {
    reportFailure({ what, cause, where: 'usage-service' });
  }

  /** Count what an event says was spent. Turns, stops, errors and summaries carry it; each is counted once. */
  noteSpent(event: TranscriptEvent, who: SpentBy): Promise<void> {
    if (event.type !== 'turn-complete' && event.type !== 'user-interrupt' && event.type !== 'session-error' && event.type !== 'compact-summary') {
      return this.noting;
    }
    const usage = event.data.usage;
    if (!usage || this.counted.has(event.uuid)) return this.noting;
    this.counted.add(event.uuid);
    if (this.counted.size > COUNTED_KEPT) this.counted.delete(this.counted.values().next().value as string);
    const model = (event.type === 'turn-complete' && event.data.model) || who.modelId;
    this.noting = this.noting.then(async () => {
      try {
        const provider = providerOf(who);
        await this.turns.ready();
        const total = usage.inputTokens + usage.outputTokens;
        if (total <= 0) return;
        const billed = BILLED.has(provider);
        const cost = (usage as { costUsd?: number | null }).costUsd;
        this.turns.add({
          provider, model, at: event.timestamp,
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens, cacheCreationTokens: usage.cacheCreationTokens,
          ...(billed && typeof cost === 'number' ? { costUsd: cost } : {}),
          ...(billed && typeof cost !== 'number' && !(usage as { free?: boolean }).free ? { unpricedTokens: total } : {}),
        });
        if (provider === 'openrouter') this.balanceStale = true;
      } catch (e) {
        this.failed('a reply\u2019s usage could not be counted', e);
      }
    });
    return this.noting;
  }

  /** One look through Claude Code's records at a time; a recent one is good enough. */
  private scan(): Promise<void> {
    if (this.scanning) return this.scanning;
    if (this.now() - this.scannedAt < SCAN_FRESH_MS) return Promise.resolve();
    this.scanning = scanClaudeRecords(this.deps.claudeProjectsDir, this.claude, this.now())
      .then(() => { this.scannedAt = this.now(); })
      .catch((e) => this.failed('Claude Code\u2019s records could not be read', e))
      .finally(() => { this.scanning = null; });
    return this.scanning;
  }

  private async claudeWindows(): Promise<UsagePlanWindows | null> {
    let cache: UsagePlanWindows;
    try {
      cache = JSON.parse(await fs.promises.readFile(this.deps.claudeUsageCache, 'utf8'));
    } catch {
      return null; // benign: not written yet, or caught mid-write
    }
    const out: UsagePlanWindows = {};
    for (const key of ['five_hour', 'seven_day'] as const) {
      const w = cache?.[key];
      // A window whose reset has passed says nothing about the one running now.
      if (w && typeof w.utilization === 'number' && !(Date.parse(w.resets_at) <= this.now())) out[key] = w;
    }
    return out.five_hour || out.seven_day ? out : null;
  }

  private async sampleLimits(): Promise<void> {
    try {
      await this.turns.ready();
      const plans: Array<[LimitSeries['provider'], UsagePlanWindows | null]> = [
        ['claude-code', await this.claudeWindows()],
        ['chatgpt', this.deps.chatgpt()?.usageForStatus() ?? null],
      ];
      for (const [provider, windows] of plans) {
        for (const key of ['five_hour', 'seven_day'] as const) {
          const w = windows?.[key];
          const resets = w ? Date.parse(w.resets_at) : NaN;
          if (w && typeof w.utilization === 'number' && Number.isFinite(resets)) {
            this.turns.sample(`${provider}:${key}`, Math.round(w.utilization), resets);
          }
        }
      }
    } catch (e) {
      this.failed('plan limits could not be noted', e);
    }
  }

  private limitSeries(data: LedgerData): LimitSeries[] {
    const now = this.now();
    return Object.entries(data.limits).map(([series, stored]) => {
      const [provider, window] = series.split(':') as [LimitSeries['provider'], LimitSeries['window']];
      const from = window === 'five_hour' ? now - 25 * HOUR : dayStart(now, KEPT_DAYS - 1);
      const points: LimitSeries['points'] = [];
      stored.forEach(([t, pct, resets], i) => {
        points.push({ t, pct });
        // Nothing reports the moment a window resets, so draw the drop where it was due.
        const next = stored[i + 1]?.[0] ?? now;
        if (resets > t && resets < next) points.push({ t: resets, pct: 0 });
      });
      return { provider, window, points: points.filter((p, i) => p.t >= from || points[i + 1]?.t > from) };
    });
  }

  /** Names and, for plans, the price each model would cost per use. Looked up once per read. */
  private async describe(keys: Set<string>): Promise<Map<string, { label: string; pricing?: ModelPricing }>> {
    const out = new Map<string, { label: string; pricing?: ModelPricing }>();
    const others: string[] = [];
    for (const key of keys) {
      const { provider, model } = parseBucketKey(key);
      const vendor = PLAN_VENDOR[provider];
      const hit = vendor ? await this.deps.catalog.listPrice(vendor, model) : null;
      if (hit) out.set(key, hit);
      else others.push(key);
    }
    if (others.length) {
      // Names only; a list that cannot be read leaves the model's own id.
      let rows: CatalogModel[] = [];
      try { rows = await this.deps.catalog.get(await this.deps.providers(), { cacheOnly: true }); }
      catch (e) { this.failed('model names could not be read', e); }
      for (const key of others) {
        const { model } = parseBucketKey(key);
        out.set(key, { label: rows.find((m) => m.id === model)?.label ?? model });
      }
    }
    return out;
  }

  /** Throws when a totals file is there and cannot be read: the view then says so and offers another try. */
  async history(): Promise<UsageHistory> {
    await this.noting;
    await this.turns.ready();
    await this.claude.ready();
    let waited: ReturnType<typeof setTimeout> | undefined;
    const scanned = await Promise.race([
      this.scan().then(() => true),
      new Promise<boolean>((r) => { waited = setTimeout(() => r(false), SCAN_WAIT_MS); }),
    ]);
    clearTimeout(waited);
    await this.sampleLimits();

    const turns = await this.turns.ready();
    const claude = await this.claude.ready();
    const now = this.now();
    const hourStarts = Array.from({ length: 24 }, (_, i) => Math.floor(now / HOUR) * HOUR - (23 - i) * HOUR);
    const dayStarts = Array.from({ length: KEPT_DAYS }, (_, i) => dayStart(now, KEPT_DAYS - 1 - i));
    const hourKeys = hourStarts.map(String);
    const dayKeys = dayStarts.map(dayKey);

    // Copied before the names are looked up: counting goes on meanwhile, and a model that arrives then has none.
    const copy = (keys: string[], field: 'hours' | 'days') =>
      keys.map((k) => [turns, claude].map((d): Record<string, UsageCounts> => ({ ...d[field][k] })));
    const hourMaps = copy(hourKeys, 'hours');
    const dayMaps = copy(dayKeys, 'days');
    const used = new Set([...hourMaps, ...dayMaps].flat().flatMap((m) => Object.keys(m)));
    const about = await this.describe(used);

    const entries = (maps: Array<Record<string, UsageCounts>>): UsageEntry[] => {
      // Two ids of one model (dated and undated) are one row.
      const rows = new Map<string, UsageEntry>();
      for (const map of maps) {
        for (const [key, c] of Object.entries(map)) {
          const { provider } = parseBucketKey(key);
          const { label, pricing } = about.get(key)!;
          const estimate = PLAN_VENDOR[provider] && pricing
            // Base rates: a tier is chosen per request, and these are sums of many.
            ? costForUsage({ inputTokens: c.in, outputTokens: c.out, cacheReadTokens: c.cr, cacheCreationTokens: c.cw }, { ...pricing, tiers: undefined })
            : null;
          const billed = BILLED.has(provider);
          const id = `${provider}|${label}`;
          const row = rows.get(id) ?? { provider, model: label, tokens: 0, costUsd: null, estimateUsd: null };
          row.tokens += c.in + c.out;
          if (billed && !(c.unpriced > 0 && c.usd === 0)) row.costUsd = (row.costUsd ?? 0) + c.usd;
          if (billed && c.unpriced > 0) row.unpriced = true;
          if (estimate !== null) row.estimateUsd = (row.estimateUsd ?? 0) + estimate;
          rows.set(id, row);
        }
      }
      return [...rows.values()];
    };

    const hours: UsageSlot[] = hourStarts.map((start, i) => ({ start, entries: entries(hourMaps[i]) }));
    const days: UsageSlot[] = dayStarts.map((start, i) => ({ start, entries: entries(dayMaps[i]) }));
    return { since: turns.since, hours, days, limits: this.limitSeries(turns), ...(scanned ? {} : { stillReading: true }) };
  }

  /** One request at a time: several cards on one page ask together. */
  private openRouterBalance(): Promise<UsageAccounts['openrouter'] | null> {
    this.asking ??= this.readOpenRouterBalance().finally(() => { this.asking = null; });
    return this.asking;
  }

  private async readOpenRouterBalance(): Promise<UsageAccounts['openrouter'] | null> {
    const auth = await this.deps.openRouterKey();
    if (!auth) { this.balance = null; return null; }
    const fingerprint = auth.key.slice(-8);
    const held = this.balance?.fingerprint === fingerprint ? this.balance.value : null;
    if (held && !this.balanceStale && this.now() - held.checkedAt < BALANCE_FRESH_MS) return held;
    const ask = async (what: string): Promise<any> => {
      try {
        const res = await this.fetchImpl(`${auth.baseUrl.replace(/\/+$/, '')}/${what}`, {
          headers: { Authorization: `Bearer ${auth.key}` }, signal: AbortSignal.timeout(BALANCE_TIMEOUT_MS),
        });
        return res.ok ? (await res.json())?.data : null;
      } catch {
        return null; // benign: offline or refused; the last figure stands and no number is made up
      }
    };
    const [credits, key] = await Promise.all([ask('credits'), ask('key')]);
    const account = typeof credits?.total_credits === 'number' && typeof credits?.total_usage === 'number'
      ? credits.total_credits - credits.total_usage : null;
    const cap = typeof key?.limit_remaining === 'number' ? key.limit_remaining : null;
    // What stops a reply is whichever of the two runs out first.
    const limitedBy = cap !== null && (account === null || cap < account) ? 'key' as const : 'account' as const;
    const left = limitedBy === 'key' ? cap : account;
    if (left === null) return held;
    this.balanceStale = false;
    this.balance = { fingerprint, value: { balanceUsd: Math.max(0, left), limitedBy, checkedAt: this.now() } };
    return this.balance.value;
  }

  async accounts(): Promise<UsageAccounts> {
    await this.noting;
    const [claude, openrouter] = await Promise.all([this.claudeWindows(), this.openRouterBalance()]);
    const chatgpt = this.deps.chatgpt();
    const windows = chatgpt?.usageForStatus() ?? null;
    const extras = chatgpt?.extrasForStatus() ?? null;
    const agy = this.deps.agyUsage();
    return {
      ...(claude ? { claude } : {}),
      ...(windows || extras ? { chatgpt: { ...extras, windows } } : {}),
      ...(agy?.length ? { antigravity: agy } : {}),
      ...(openrouter ? { openrouter } : {}),
    };
  }

  flush(): Promise<void> {
    return this.noting.then(() => Promise.all([this.turns.flush(), this.claude.flush()])).then(() => {});
  }
}
