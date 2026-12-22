// Tokens → dollars. OpenRouter prices `:free` models with the STRING "0"; an
// all-zero rate card must read as FREE, not as a priced $0.00 session
// (docs/error-message-standards.md).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { costForUsage, isFreePricing } from '../src/main/harness/pricing';
import { ModelCatalog } from '../src/main/providers/model-catalog';

const usage = { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheCreationTokens: 0 };

describe('costForUsage', () => {
  it('prices plain input and output per 1M tokens', () => {
    expect(costForUsage(usage, { in: 3, out: 15 })).toBeCloseTo(3 + 1.5, 10);
  });

  it('charges cached reads at the cache rate, not the full input rate', () => {
    const u = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 900_000, cacheCreationTokens: 0 };
    // 100k uncached at $3/M + 900k cached at $0.30/M
    expect(costForUsage(u, { in: 3, out: 15, cacheRead: 0.3 })).toBeCloseTo(0.3 + 0.27, 10);
  });

    // The SDK's `inputTokens` is the whole prompt (noCache + cacheRead +
    // cacheWrite), so written tokens come OUT of it before the write premium.
  it('charges cache writes at the write rate INSTEAD of the input rate, not on top of it', () => {
    const u = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 500_000 };
    // 500k uncached at $3/M + 500k written at $3.75/M
    expect(costForUsage(u, { in: 3, out: 15, cacheWrite: 3.75 })).toBeCloseTo(1.5 + 1.875, 10);
  });

  it('charges reads and writes out of the same prompt, never twice over', () => {
    // A cache-establishing turn that also reused a warm prefix: 200k fresh,
    // 300k written, 500k read — one million prompt tokens, billed once each.
    const u = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 500_000, cacheCreationTokens: 300_000 };
    const cost = costForUsage(u, { in: 3, out: 15, cacheRead: 0.3, cacheWrite: 3.75 })!;
    expect(cost).toBeCloseTo(0.6 + 1.125 + 0.15, 10);
    // The whole point: never more than pricing the entire prompt at the dearest
    // of the three rates.
    expect(cost).toBeLessThan((1_000_000 / 1e6) * 3.75);
  });

  it('leaves written tokens at the full input rate when no write rate is published', () => {
    // Same fallback the read side has: an unpublished rate means we don't know
    // the premium, so the tokens stay where they are rather than going free.
    const u = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 500_000 };
    expect(costForUsage(u, { in: 3, out: 15 })).toBeCloseTo(3, 10);
  });

    // Exact values: `>= 0` is guaranteed by costForUsage's trailing Math.max alone.
  it('bounds a malformed cache report by the prompt, on BOTH the subtraction and the charge', () => {
        // Only the 1,000 that came out of the prompt may be billed at the write rate.
    const u = { inputTokens: 1_000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 5_000 };
    const cost = costForUsage(u, { in: 3, out: 15, cacheWrite: 3.75 })!;
    expect(cost).toBeCloseTo((1_000 / 1e6) * 3.75, 10);          // 0.00375, not 0.01875
    expect(cost).toBeLessThanOrEqual((1_000 / 1e6) * 3.75);
  });

  it('never bills a negative prompt when reads and writes together overrun it', () => {
    const u = { inputTokens: 100, outputTokens: 0, cacheReadTokens: 5_000, cacheCreationTokens: 5_000 };
    // Reads take the whole prompt, leaving nothing for writes to claim.
    expect(costForUsage(u, { in: 3, out: 15, cacheRead: 0.3, cacheWrite: 3.75 }))
      .toBeCloseTo((100 / 1e6) * 0.3, 10);
  });

  it('falls back to the full input rate when no cache rate is published', () => {
    const u = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 900_000, cacheCreationTokens: 0 };
    expect(costForUsage(u, { in: 3, out: 15 })).toBeCloseTo(3, 10);
  });

  it('returns null — never 0 — when there is no price at all', () => {
    expect(costForUsage(usage, null)).toBeNull();
    expect(costForUsage(usage, undefined)).toBeNull();
  });

  it('never returns a negative number if a provider reports more cached than prompt tokens', () => {
    const u = { inputTokens: 100, outputTokens: 0, cacheReadTokens: 5_000, cacheCreationTokens: 0 };
    expect(costForUsage(u, { in: 3, out: 15, cacheRead: 0.3 })).toBeGreaterThanOrEqual(0);
  });

    // Pins the figure: the trailing Math.max(0, …) would keep a sign-only check
    // green with the clamp deleted.
  it('bills at most the prompt size when a provider reports more cached reads than prompt tokens', () => {
    const u = { inputTokens: 100, outputTokens: 0, cacheReadTokens: 5_000, cacheCreationTokens: 0 };
    expect(costForUsage(u, { in: 3, out: 15, cacheRead: 0.3 })).toBeCloseTo(100 / 1e6 * 0.3, 10);
  });
});

describe('a rate card of all zeroes means FREE, not priced-at-zero', () => {
  it('costForUsage returns null for an all-zero rate card', () => {
    expect(costForUsage(usage, { in: 0, out: 0 })).toBeNull();
    expect(costForUsage(usage, { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 })).toBeNull();
  });

  it('isFreePricing checks all four rates, not just in and out', () => {
    expect(isFreePricing({ in: 0, out: 0 })).toBe(true);
    expect(isFreePricing({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0 })).toBe(true);
    // A card that charges for cache reads is NOT free, even at in/out of zero —
    // a real cached session would cost real money.
    expect(isFreePricing({ in: 0, out: 0, cacheRead: 0.3 })).toBe(false);
    expect(isFreePricing({ in: 0, out: 0, cacheWrite: 3.75 })).toBe(false);
    expect(isFreePricing({ in: 3, out: 15 })).toBe(false);
  });

  it('a card that charges only for cache reads still prices those reads', () => {
    const u = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 1_000_000, cacheCreationTokens: 0 };
    expect(costForUsage(u, { in: 0, out: 0, cacheRead: 0.3 })).toBeCloseTo(0.3, 10);
  });

  it('"no price published" is NOT free — the two states must not collapse', () => {
    expect(isFreePricing(null)).toBe(false);
    expect(isFreePricing(undefined)).toBe(false);
  });
});

describe("an OpenRouter ':free' model, end to end through the catalog", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-pricing-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('maps to a zero rate card, which costForUsage refuses to price', async () => {
    // The exact upstream shape: OpenRouter publishes `:free` variants with
    // price STRINGS of "0", which pass the mapper's non-empty-string guard.
    const payload = { data: [
      { id: 'meta-llama/llama-3-8b:free', name: 'Llama 3 8B (free)', context_length: 8192,
        pricing: { prompt: '0', completion: '0', input_cache_read: '0', input_cache_write: '0' } },
    ] };
    const cat = new ModelCatalog(dir, vi.fn(async () => ({ ok: true, json: async () => payload })) as any);
    const models = await cat.get([
      { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true, builtIn: true, hasKey: true, ready: true },
    ] as any);
    const free = models.find((m) => m.id === 'meta-llama/llama-3-8b:free');
    // The catalog still reports the published rate faithfully — zero IS what
    // upstream said. Deciding what a zero MEANS is this module's job.
    expect(free!.pricing).toEqual({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0 });
    expect(isFreePricing(free!.pricing)).toBe(true);
    expect(costForUsage(usage, free!.pricing)).toBeNull();
  });
});
