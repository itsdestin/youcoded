import { describe, it, expect } from 'vitest';
import {
  selectNativeStatusChips,
  type NativeStatusChips,
} from '../src/renderer/components/StatusBar';
import { selectCacheReuse, selectReuseDisplay } from '../src/renderer/state/cache-reuse';

describe('native StatusBar chips', () => {
  it('exposes in/out/speed for the shared In:/Out:/Speed: chips', () => {
    // Native sessions feed the existing Tokens/Speed chips. This pins the selector: in/out/speed
    // of the LAST turn. The In/Out chips themselves show session totals (nativeTotals); only
    // Speed reads this selector's per-turn value.
    const chips = selectNativeStatusChips(
      { inputTokens: 6000, outputTokens: 400, tokensPerSecond: 42, contextUsedTokens: 6400 },
      8192,
    )!;
    expect(chips.inputTokens).toBe(6000);
    expect(chips.outputTokens).toBe(400);
    expect(chips.tokensPerSecond).toBe(42);
  });

  it('null when there is no native usage yet (CC/idle sessions unaffected)', () => {
    expect(selectNativeStatusChips(undefined, 8192)).toBeNull();
  });
});

describe('native context chip — how FULL the window is', () => {
  it('measures occupancy, not the turn total', () => {
    // A multi-step turn re-sends history each step, so only contextUsedTokens (last step's
    // prompt + reply) may drive the gauge.
    const chips = selectNativeStatusChips(
      { inputTokens: 30_000, outputTokens: 900, contextUsedTokens: 6_400 },
      8192,
    )!;
    expect(chips.contextUsedTokens).toBe(6_400);
    expect(chips.contextPct).toBe(22);           // (8192-6400)/8192 ≈ 22% remaining
    // Had it used the summed 30,900 it would have clamped to a flat 0%.
    expect(chips.contextPct).not.toBe(0);
  });

  it('does not fabricate context or speed from cumulative live counters', () => {
    const chips = selectNativeStatusChips({ inputTokens: 6000, outputTokens: 400, liveProgress: true }, 8192)!;
    expect(chips.contextUsedTokens).toBeNull();
    expect(chips.contextPct).toBeNull();
    expect(chips.tokensPerSecond).toBeNull();
    expect(chips.inputTokens).toBe(6000);
    expect(selectNativeStatusChips({ inputTokens: 6000, outputTokens: 400, liveProgress: true }, 8192, 0)?.contextPct).toBe(100);
  });

  it('falls back to in+out for records written before contextUsedTokens existed', () => {
    const chips = selectNativeStatusChips({ inputTokens: 6000, outputTokens: 400 }, 8192)!;
    expect(chips.contextUsedTokens).toBe(6400);
    expect(chips.contextPct).toBe(22);
  });

  it('reports a nearly-full window as nearly full', () => {
    // The gauge measures the conversation, not one turn's output.
    const chips = selectNativeStatusChips(
      { inputTokens: 0, outputTokens: 367, contextUsedTokens: 120_000 },
      128_000,
    )!;
    expect(chips.contextPct).toBe(6);
    expect(chips.contextUsedTokens).toBe(120_000);
  });

  it('clamps to [0,100] rather than reporting a negative window', () => {
    const over = selectNativeStatusChips({ inputTokens: 0, outputTokens: 0, contextUsedTokens: 99_999 }, 8192)!;
    expect(over.contextPct).toBe(0);
  });

  it('never fabricates a percentage when the window size is unknown', () => {
    const chips = selectNativeStatusChips({ inputTokens: 100, outputTokens: 20, contextUsedTokens: 120 }, null)!;
    expect(chips.contextPct).toBeNull();
    expect(chips.inputTokens).toBe(100);         // the other chips still work
  });
});

// The cache chips need the same `?? nativeChips` fallback as In/Out and Speed.
describe('selectNativeStatusChips — cache fields', () => {
  it('passes cache tokens through so the Cached/Hit chips can use them', () => {
    const chips = selectNativeStatusChips(
      { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheCreationTokens: 100 },
      8_000,
    );
    expect(chips?.cacheReadTokens).toBe(900);
    expect(chips?.cacheCreationTokens).toBe(100);
  });

  it('reports null rather than 0 when the provider sent no cache data', () => {
    // 0 and "absent" are different facts: 0 reads is a real 0% hit rate, absent
    // must stay '--'. Collapsing them would invent a statistic.
    const chips = selectNativeStatusChips({ inputTokens: 100, outputTokens: 20 }, 8_000);
    expect(chips?.cacheReadTokens).toBeNull();
    expect(chips?.cacheCreationTokens).toBeNull();
  });

  it('keeps a real zero distinguishable from absent', () => {
    const chips = selectNativeStatusChips(
      { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreationTokens: 500 },
      8_000,
    );
    expect(chips?.cacheReadTokens).toBe(0);
  });
});

// Native providers cache automatically and report no write count, so reads/(reads+writes)
// would read 100% forever.
describe('selectCacheReuse — the fraction of the prompt served from cache', () => {
  const native = (o: Partial<NativeStatusChips>): NativeStatusChips => ({
    contextPct: null, contextUsedTokens: 0, inputTokens: 0, outputTokens: 0,
    tokensPerSecond: 0, cacheReadTokens: null, cacheCreationTokens: null, ...o,
  });

  it('does NOT return 100% when the provider reports no cache writes', () => {
    // The exact shape that pinned the old chip: real reads, zero writes.
    const reuse = selectCacheReuse(null, native({ inputTokens: 331_432, cacheReadTokens: 327_168, cacheCreationTokens: 0 }));
    expect(Math.round(reuse.ratio! * 100)).toBe(99);
    expect(reuse.ratio).not.toBe(1);
  });

  it('treats the native inputTokens as the WHOLE prompt, reads included', () => {
    // An OpenAI-compatible provider's prompt_tokens already contains the cached
    // reads. Adding them again would halve the answer — the bug that made the
    // per-turn strip show 49% for a turn that reused 98.7%.
    const reuse = selectCacheReuse(null, native({ inputTokens: 1000, cacheReadTokens: 900, cacheCreationTokens: 0 }));
    expect(reuse.promptTokens).toBe(1000);
    expect(reuse.ratio).toBeCloseTo(0.9);
  });

  // statusline.sh's input tokens are the WHOLE prompt, cached part included: adding the reads
  // again would cap reuse at 50%. Fixtures are verbatim rows from real session-stats files.
  it.each([
    // input,   read,    create, expected % (was ~50 before the fix)
    [137_831, 137_280,     495, 100],
    [518_721, 518_069,     551, 100],
    [313_449, 312_097,   1_350, 100],
    [390_873, 366_893,  23_978,  94],
    [271_096, 269_917,     913, 100],
    [271_700, 271_361,     337, 100],
    [318_948, 317_401,   1_545, 100],
    [111_152, 109_981,   1_169,  99],
  ])(
    'reports real reuse for a Claude Code session (in=%i read=%i create=%i -> %i%%)',
    (inputTokens, cacheReadTokens, cacheCreationTokens, pct) => {
      const reuse = selectCacheReuse({ inputTokens, cacheReadTokens, cacheCreationTokens }, null);
      expect(Math.round(reuse.ratio! * 100)).toBe(pct);
      // The whole point: never the halved figure the old formula produced.
      expect(Math.round(reuse.ratio! * 100)).toBeGreaterThan(50);
    },
  );

  it("treats the statusline's inputTokens as the WHOLE prompt, like the native one", () => {
    // One denominator for both runtimes now. Passing the identical counts down
    // either branch must give the identical answer — if these two ever diverge,
    // one label means two measurements again.
    const counts = { inputTokens: 111_152, cacheReadTokens: 109_981, cacheCreationTokens: 1_169 };
    const viaStatusline = selectCacheReuse(counts, null);
    const viaNative = selectCacheReuse(null, native(counts));
    expect(viaStatusline.promptTokens).toBe(111_152);
    expect(viaNative.promptTokens).toBe(111_152);
    expect(viaStatusline.ratio).toBe(viaNative.ratio);
  });

  it('bounds the prompt by its known parts if a source ever reports a remainder', () => {
    // Safety rail: if a release reported only the uncached remainder, known reads and writes
    // still hold the denominator up (never above 100%).
    const reuse = selectCacheReuse({ inputTokens: 100, cacheReadTokens: 800, cacheCreationTokens: 100 }, null);
    expect(reuse.promptTokens).toBe(900);
    expect(reuse.ratio).toBeCloseTo(0.889, 3);
    expect(reuse.ratio!).toBeLessThanOrEqual(1);
  });

  it('never mixes a numerator and denominator from different sources', () => {
    // CC wins on cache numbers, so its inputTokens must win too — reading CC's
    // 109,981 against the native 50,000 would report a wrong, clamped 100%.
    const reuse = selectCacheReuse(
      { inputTokens: 111_152, cacheReadTokens: 109_981, cacheCreationTokens: 1_169 },
      native({ inputTokens: 50_000, cacheReadTokens: 10, cacheCreationTokens: 0 }),
    );
    expect(reuse.promptTokens).toBe(111_152);
    expect(reuse.readTokens).toBe(109_981);
  });

  it('stays null when nothing reported cache data (chip shows --)', () => {
    expect(selectCacheReuse(null, native({ inputTokens: 500 })).ratio).toBeNull();
    expect(selectCacheReuse(null, null).ratio).toBeNull();
  });

  it('reports a real zero as zero, not as missing', () => {
    // The chip renders this as "New" on a first turn and red 0% later; both need
    // a real 0 here, distinct from the null above.
    const reuse = selectCacheReuse(null, native({ inputTokens: 165_346, cacheReadTokens: 0, cacheCreationTokens: 0 }));
    expect(reuse.ratio).toBe(0);
  });

  it('clamps inconsistent provider counts instead of showing 340%', () => {
    const reuse = selectCacheReuse(null, native({ inputTokens: 100, cacheReadTokens: 340, cacheCreationTokens: 0 }));
    expect(reuse.ratio).toBe(1);
    expect(reuse.readTokens).toBe(340);   // raw numbers survive for the tooltip
  });

  it('does not divide by zero on an empty prompt', () => {
    expect(selectCacheReuse(null, native({ inputTokens: 0, cacheReadTokens: 0 })).ratio).toBeNull();
  });
});

// A fresh session has nothing to reuse (no red 0%); the same zero later must stay loud.
describe('selectReuseDisplay — zero means different things at different times', () => {
  const zero = { readTokens: 0, promptTokens: 165_346, ratio: 0 };
  const high = { readTokens: 327_168, promptTokens: 331_432, ratio: 327_168 / 331_432 };

  it('shows "New" on the session\'s first turn instead of a red 0%', () => {
    expect(selectReuseDisplay(zero, 1)).toEqual({ kind: 'first-turn' });
    expect(selectReuseDisplay(zero, 0)).toEqual({ kind: 'first-turn' });
  });

  it('shows a real 0% once the session has history — the cache stopped working', () => {
    expect(selectReuseDisplay(zero, 2)).toEqual({ kind: 'percent', pct: 0 });
  });

  it('defaults to the calm reading when the turn count is not wired up', () => {
    expect(selectReuseDisplay(zero, undefined)).toEqual({ kind: 'first-turn' });
  });

  it('never says "New" when reuse actually happened', () => {
    // A first turn WITH tool calls reuses within itself, so "New" must not
    // swallow a genuine number just because the turn count is 1.
    expect(selectReuseDisplay(high, 1)).toEqual({ kind: 'percent', pct: 99 });
  });

  it('stays unknown when no cache data was reported at all', () => {
    const none = { readTokens: null, promptTokens: null, ratio: null };
    expect(selectReuseDisplay(none, 1)).toEqual({ kind: 'unknown' });
    expect(selectReuseDisplay(none, 2)).toEqual({ kind: 'unknown' });
  });
});
