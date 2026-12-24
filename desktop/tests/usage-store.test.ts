// Usage view (card #231): daily totals, 90-day retention and the file they live in.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { dayKey, dayStart, UsageLedger } from '../src/main/usage-store';

const NOON = new Date(2026, 11, 20, 12, 0, 0).getTime();
const DAY = 86_400_000;
const rec = (at: number, over: Record<string, unknown> = {}) => ({
  provider: 'openrouter' as const, model: 'm', at, inputTokens: 100, outputTokens: 10,
  cacheReadTokens: 40, cacheCreationTokens: 0, costUsd: 0.5, ...over,
});

let dir: string;
let now = NOON;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-store-')); now = NOON; });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const file = () => path.join(dir, 'usage-history.json');
const open = () => new UsageLedger(file(), () => now);

describe('UsageLedger', () => {
  it('adds up one day per provider and model, and keeps each model apart', async () => {
    const ledger = open();
    await ledger.ready();
    ledger.add(rec(NOON));
    ledger.add(rec(NOON - 3 * 3_600_000));
    ledger.add(rec(NOON, { model: 'other' }));
    ledger.add(rec(NOON - DAY));
    const d = await ledger.ready();
    expect(d.days[dayKey(NOON)]['openrouter|m']).toEqual({ in: 200, out: 20, cr: 80, cw: 0, usd: 1, unpriced: 0 });
    expect(d.days[dayKey(NOON)]['openrouter|other'].in).toBe(100);
    expect(d.days[dayKey(NOON - DAY)]['openrouter|m'].in).toBe(100);
  });

  it('keeps 90 days and drops older ones as time passes', async () => {
    const ledger = open();
    await ledger.ready();
    ledger.add(rec(NOON));
    ledger.add(rec(dayStart(NOON, 89) + 1000));
    ledger.add(rec(dayStart(NOON, 90) + 1000)); // already too old to keep
    expect(Object.keys((await ledger.ready()).days).sort()).toEqual([dayKey(dayStart(NOON, 89)), dayKey(NOON)]);
    now = NOON + DAY;
    ledger.add(rec(now));
    expect(Object.keys((await ledger.ready()).days).sort()).toEqual([dayKey(NOON), dayKey(now)]);
  });

  it('keeps hours only for the last day', async () => {
    const ledger = open();
    await ledger.ready();
    ledger.add(rec(NOON));
    ledger.add(rec(NOON - 40 * 3_600_000));
    expect(Object.keys((await ledger.ready()).hours)).toHaveLength(1);
  });

  it('comes back from disk with the same totals and start date', async () => {
    const ledger = open();
    await ledger.ready();
    ledger.add(rec(NOON));
    await ledger.flush();
    now = NOON + 1000;
    const again = await open().ready();
    expect(again.since).toBe(NOON);
    expect(again.days[dayKey(NOON)]['openrouter|m'].out).toBe(10);
  });

  it('sets a damaged file aside and starts again', async () => {
    fs.writeFileSync(file(), '{"v":1,"days":');
    const d = await open().ready();
    expect(d.days).toEqual({});
    expect(fs.existsSync(`${file()}.damaged`)).toBe(true);
  });

  it('throws on a file it cannot read, rather than writing over it', async () => {
    fs.mkdirSync(file());
    const ledger = open();
    await expect(ledger.ready()).rejects.toThrow();
    fs.rmdirSync(file());
    await expect(ledger.ready()).resolves.toMatchObject({ days: {} });
  });
});
