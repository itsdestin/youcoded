// What a chat costs, from the provider's bill to the numbers on the /usage card.
//
// THE RULE: an absent provider figure must never read as zero, and never as agreement. Only OpenRouter
// reports one; a local model, an Anthropic key or a plain OpenAI-compatible server report nothing, and
// "nothing" is a different state from "we checked and it matched".
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { streamText } from 'ai';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { NativeHome } from '../src/main/native-home';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { ProviderRegistry } from '../src/main/providers/provider-registry';
import {
  providerCostFromMetadata, servedByFromMetadata, costDisagreement,
  COST_DISAGREEMENT_THRESHOLD, COST_COMPARE_FLOOR_USD, COST_GAP_RELOG_FACTOR,
  addComparableTurn, sessionCostDisagreement, modelCostDisagreements, NO_SESSION_COST_TOTALS,
} from '../src/main/harness/pricing';
import { HarnessSession } from '../src/main/harness/harness-session';
import { makeOpts, fakeTool } from './helpers/harness-fakes';
import { textChunks, stream } from './helpers/scripted-model';
import { log } from '../src/main/logger';
import { buildUsageSnapshot, nativeContextWindow, type UsageSnapshotInput } from '../src/renderer/state/usage-snapshot';
import { emptyTotals } from '../src/renderer/state/session-totals';
import { nativeDisplayTotals, widgetUnavailableReason } from '../src/renderer/state/status-widgets';
import { selectNativeStatusChips } from '../src/renderer/components/StatusBar';
import type { TurnUsage } from '../src/renderer/state/chat-types';

vi.mock('../src/main/logger', () => ({ log: vi.fn(), rotateLog: vi.fn() }));

// ---------------------------------------------------------------------------
// 1. Reading the provider's own bill off a real streamed response.
// ---------------------------------------------------------------------------

// OpenRouter's documented streaming shape (Usage Accounting docs), NOT a capture of a live billed request:
// it pins that we read the documented shape, not that our dollar figure matches a real bill.
function openRouterSse(usage: Record<string, unknown> | null, opts: { silentChunkAfter?: boolean; provider?: unknown } = {}): string {
  const P = opts.provider === undefined ? {} : { provider: opts.provider };
  const chunk = (choices: unknown[], extra: object = {}) =>
    `data: ${JSON.stringify({ id: 'gen-1', object: 'chat.completion.chunk', ...P, model: 'openai/gpt-4o', choices, ...extra })}\n\n`;
  return [
    chunk([{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }]),
    chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]),
    // The usage block rides the LAST chunk, which has an empty choices array: the case a naive reader skips.
    ...(usage ? [chunk([], { usage })] : []),
    // Synthetic: a later chunk with no usage must not wipe the figure an earlier chunk carried.
    ...(opts.silentChunkAfter ? [chunk([])] : []),
    'data: [DONE]\n\n',
  ].join('');
}
const BILLED = {
  completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 0 }, cost: 0.95,
  cost_details: { upstream_inference_cost: 19 }, prompt_tokens: 194,
  prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 100, audio_tokens: 0 }, total_tokens: 196,
};
// A plain OpenAI-compatible server: token counts, no cost. The shape every non-OpenRouter provider produces.
const NO_COST = { completion_tokens: 2, prompt_tokens: 194, total_tokens: 196 };

describe('the provider’s own per-request cost, read off a streamed response', () => {
  let root: string; let reg: ProviderRegistry;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-provcost-'));
    reg = new ProviderRegistry(new NativeHome(root), new SecretsStore(root, getSecretStorage()));
    await reg.init();
    await reg.setKey('openrouter', 'sk-or-' + 'test');
  });
  afterEach(() => { vi.unstubAllGlobals(); fs.rmSync(root, { recursive: true, force: true }); });

  // The only way to express a raw `cost` field: other stubs return SDK-level parts, above where it lives on the wire.
  async function turnAgainst(body: string): Promise<{ meta: any; sentBody: any }> {
    let sentBody: any;
    vi.stubGlobal('fetch', async (_url: any, init: any) => {
      sentBody = JSON.parse(init.body);
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const model = await reg.languageModel({ providerId: 'openrouter', modelId: 'openai/gpt-4o' });
    const result = streamText({ model: model as any, prompt: 'hi' });
    for await (const _ of result.textStream) { /* drain */ }
    return { meta: await result.providerMetadata, sentBody };
  }

  it('reports a figure only when the response carried one: nothing is never zero, a genuine zero is kept', async () => {
    const cases: [string, string, number | undefined][] = [
      ['a billed request', openRouterSse(BILLED), 0.95],
      ['no cost field', openRouterSse(NO_COST), undefined],
      ['no usage block at all', openRouterSse(null), undefined],
      ['a free model billed nothing', openRouterSse({ ...BILLED, cost: 0 }), 0],
      ['a later chunk with no usage', openRouterSse(BILLED, { silentChunkAfter: true }), 0.95],
    ];
    for (const [label, body, want] of cases) {
      const { meta } = await turnAgainst(body);
      if (want === undefined) expect(providerCostFromMetadata(meta), label).toBeUndefined();
      else expect(providerCostFromMetadata(meta), label).toBeCloseTo(want, 10);
    }
  });

  it('asks for the cost in no request-body parameter, and reads which company served it', async () => {
    const { sentBody } = await turnAgainst(openRouterSse(BILLED));
    // The body parameters that would ask are documented no-ops; the body is left as the SDK builds it.
    expect(sentBody.usage).toBeUndefined();
    expect(sentBody.stream_options).toBeUndefined();
    expect(sentBody.model).toBe('openai/gpt-4o');   // proves a real request was captured

    const named = await turnAgainst(openRouterSse(BILLED, { provider: 'DeepInfra' }));
    expect(servedByFromMetadata(named.meta)).toBe('DeepInfra');
    expect(providerCostFromMetadata(named.meta)).toBeCloseTo(0.95, 10);
    expect(servedByFromMetadata((await turnAgainst(openRouterSse(BILLED))).meta)).toBeUndefined();
    expect(servedByFromMetadata((await turnAgainst(openRouterSse(BILLED, { provider: 42 }))).meta)).toBeUndefined();
    // Odd values are cleaned (control characters dropped, length capped).
    const long = servedByFromMetadata((await turnAgainst(openRouterSse(BILLED, { provider: ' Ac\nme' + 'x'.repeat(200) }))).meta)!;
    expect(long).toMatch(/^Acmexxx/);
    expect(long).toHaveLength(64);
  });
});

describe('comparing our arithmetic with the provider’s figure', () => {
  it('only compares when both figures are real and big enough, against the provider as the authority', () => {
    for (const metadata of [undefined, {}, { openrouter: {} }, { openrouter: { costUsd: 'lots' } }, { openrouter: { costUsd: NaN } }, { anthropic: { costUsd: 3 } }]) {
      expect(providerCostFromMetadata(metadata as any)).toBeUndefined();
    }
    expect(costDisagreement(1, undefined)).toBeNull();           // provider silent: absence is never agreement
    expect(costDisagreement(null, 1)).toBeNull();                // no rate of ours
    expect(costDisagreement(undefined, 1)).toBeNull();
    expect(costDisagreement(0, COST_COMPARE_FLOOR_USD / 2)).toBeNull();   // below the floor, rounding dominates
    expect(costDisagreement(1, 0)).toBeNull();
    expect(costDisagreement(0.9, 1)!).toBeCloseTo(0.1, 10);
    expect(costDisagreement(1.1, 1)!).toBeCloseTo(0.1, 10);      // symmetric: over-reporting counts
    expect(costDisagreement(1, 1)).toBe(0);
    // Above the few-percent band the two formulas can honestly differ by.
    expect(COST_DISAGREEMENT_THRESHOLD).toBeGreaterThan(0.02);
    expect(COST_DISAGREEMENT_THRESHOLD).toBeLessThan(0.5);
  });

  it('keeps a session pair where a turn enters both sums or neither, and a mis-priced model shows up alone', () => {
    let t = addComparableTurn(NO_SESSION_COST_TOTALS, 2, 3);
    const first = { ourUsd: 2, theirUsd: 3, turns: 1, byModel: {} };
    expect(t).toEqual(first);
    for (const [ours, theirs] of [[100, undefined], [null, 100], [undefined, 100]] as const) {
      expect(addComparableTurn(t, ours, theirs)).toEqual(first);   // unpaired turns leave both sums alone
    }
    expect(addComparableTurn(NO_SESSION_COST_TOTALS, 0, 0).turns).toBe(1);   // a reported zero is a reading
    const withModel = addComparableTurn(NO_SESSION_COST_TOTALS, 2, 3, 'm-a');
    addComparableTurn(withModel, 5, 5, 'm-a');
    expect(withModel.byModel).toEqual({ 'm-a': { ourUsd: 2, theirUsd: 3, turns: 1 } });   // input not mutated
    expect(NO_SESSION_COST_TOTALS.turns).toBe(0);
    expect(sessionCostDisagreement(NO_SESSION_COST_TOTALS)).toBeNull();   // a 0 here would read as agreement
    expect(sessionCostDisagreement({ ourUsd: 0.0004, theirUsd: 0.0002, turns: 1, byModel: {} })).toBeNull();   // under the floor

    // 100 exact turns on model-a hide model-b's double-reporting in the session sum, so model-b is checked alone.
    t = NO_SESSION_COST_TOTALS;
    for (let i = 0; i < 100; i++) t = addComparableTurn(t, 0.01, 0.01, 'model-a');
    for (let i = 0; i < 2; i++) t = addComparableTurn(t, 0.004, 0.002, 'model-b');
    expect(sessionCostDisagreement(t)!).toBeLessThan(0.01);
    const found = modelCostDisagreements(t);
    expect(found.map((f) => f.modelId)).toEqual(['model-b']);
    expect(found[0].gap).toBeCloseTo(1, 6);
    expect(found[0].totals).toEqual({ ourUsd: 0.008, theirUsd: 0.004, turns: 2 });
    // Under the floor, or agreeing, stays silent per model; a turn with no model id still counts for the session.
    let quiet = addComparableTurn(NO_SESSION_COST_TOTALS, 0.0004, 0.0002, 'cheap');
    quiet = addComparableTurn(quiet, 1, 1, 'fine');
    expect(modelCostDisagreements(quiet)).toEqual([]);

    // Cheap model: neither figure ever clears the floor alone, but the SUM does at the sixth turn.
    t = NO_SESSION_COST_TOTALS;
    for (let i = 0; i < 5; i++) { t = addComparableTurn(t, 0.00034, 0.00017); expect(sessionCostDisagreement(t)).toBeNull(); }
    t = addComparableTurn(t, 0.00034, 0.00017);
    expect(sessionCostDisagreement(t)!).toBeCloseTo(1, 6);
  });
});

// ---------------------------------------------------------------------------
// 2. A real HarnessSession turn: the provider's figure rides beside ours.
//    The provider reports per REQUEST while we price a whole TURN of N steps, so a turn where only some
//    steps reported must publish no provider figure at all, never a part-bill beside a whole-turn price.
// ---------------------------------------------------------------------------

type Step = { inTok: number; outTok: number; cost?: number; tool?: boolean };
function costScriptedModel(steps: Step[]) {
  let call = 0;
  const scripts = steps.map((s, i) => stream(
    ...textChunks(`t${i}`, 'ok'),
    ...(s.tool ? [{ type: 'tool-call', toolCallId: `c${i}`, toolName: 'Noop', input: JSON.stringify({ file_path: 'f' }) }] : []),
    {
      type: 'finish', finishReason: { unified: s.tool ? 'tool-calls' : 'stop', raw: 'x' },
      usage: { inputTokens: { total: s.inTok }, outputTokens: { total: s.outTok } },
      ...(s.cost === undefined ? {} : { providerMetadata: { openrouter: { costUsd: s.cost } } }),
    },
  ));
  return new MockLanguageModelV4({ doStream: async () => ({ stream: simulateReadableStream({ chunks: scripts[Math.min(call++, scripts.length - 1)] }) }) });
}

/** Runs the given single-or-multi-step turns on ONE session ($1/token in, $2/token out unless overridden) and
 *  returns each turn-complete usage. `between` runs on the same session after each turn (e.g. /clear). */
async function turnsOn(turns: Step[][], over: Record<string, unknown> = {}, between?: (s: HarnessSession, i: number) => void) {
  const flat = turns.flat();
  const model = costScriptedModel(flat);
  const session = new HarnessSession(
    makeOpts({ tools: [fakeTool('Noop')], decide: async () => ({ action: 'allow' }) as any, pricing: { in: 1_000_000, out: 2_000_000 }, ...over }),
    async () => model as any,
  );
  const seen: any[] = [];
  session.on('transcript-event', (e: any) => seen.push(e));
  for (let i = 0; i < turns.length; i++) { await session.send(`turn ${i}`); between?.(session, i); }
  return seen.filter((e) => e.type === 'turn-complete').map((e) => e.data.usage);
}
const turnOf = async (steps: Step[], over: Record<string, unknown> = {}) => (await turnsOn([steps], over))[0];

const costWarnings = () => vi.mocked(log).mock.calls.filter((c) => /cost/i.test(String(c[2])));
// Two lines with different jobs: one localises a fault to a turn, one catches a systematic error the floor hides.
const turnWarnings = () => costWarnings().filter((c) => /for this turn/.test(String(c[2])));
const sessionWarnings = () => costWarnings().filter((c) => /across this session/.test(String(c[2])));
const CHEAP = { in: 0.1, out: 0.4 };   // a Flash-class rate card in real units: USD per 1M tokens
const cheapTurn = (cost: number): Step[] => [{ inTok: 3000, outTok: 100, cost }];   // ours: $0.00034

describe('the provider’s figure beside ours, turn by turn', () => {
  beforeEach(() => { vi.mocked(log).mockClear(); });

  it('sums the provider’s per-step figures, and publishes none unless EVERY step reported', async () => {
    const both = await turnOf([{ inTok: 1, outTok: 1, cost: 3, tool: true }, { inTok: 1, outTok: 1, cost: 3 }]);
    expect(both.costUsd).toBeCloseTo(6, 10);
    expect(both.providerCostUsd).toBeCloseTo(6, 10);

    const silent = await turnOf([{ inTok: 1, outTok: 1 }]);
    expect(silent.costUsd).toBeCloseTo(3, 10);
    expect('providerCostUsd' in silent).toBe(false);   // absent, NOT 0: silence is not "free"

    const partial = await turnOf([{ inTok: 1, outTok: 1, cost: 3, tool: true }, { inTok: 1, outTok: 1 }]);
    expect(partial.costUsd).toBeCloseTo(6, 10);
    expect('providerCostUsd' in partial).toBe(false);   // $3 for one step must not sit beside $6 for two

    // `free` is resolved by the host from the provider type, so the fixture states both as the host would.
    const free = await turnOf([{ inTok: 1, outTok: 1, cost: 0 }], { pricing: { in: 0, out: 0 }, free: true });
    expect(free.free).toBe(true);
    expect(free.costUsd).toBeNull();
    expect(free.providerCostUsd).toBe(0);
  });

  it('logs when the figures disagree beyond the threshold, carrying both numbers, and is silent otherwise', async () => {
    await turnOf([{ inTok: 1, outTok: 1, cost: 6 }]);   // ours $3 vs $6
    expect(turnWarnings()).toHaveLength(1);
    expect(turnWarnings()[0][0]).toBe('WARN');
    expect(turnWarnings()[0][3]).toMatchObject({ ourCostUsd: 3, providerCostUsd: 6 });
    // One turn is also the whole session, so the session line fires too.
    expect(sessionWarnings()).toHaveLength(1);
    expect(sessionWarnings()[0][3]).toMatchObject({ ourCostUsd: 3, providerCostUsd: 6, comparableTurns: 1 });

    vi.mocked(log).mockClear();
    await turnOf([{ inTok: 1, outTok: 1, cost: 3 }]);                          // exact agreement
    await turnOf([{ inTok: 1, outTok: 1 }]);                                   // provider said nothing
    await turnOf([{ inTok: 1, outTok: 1, cost: 3 }], { pricing: null });       // we have no rate
    expect(costWarnings()).toHaveLength(0);
  });
});

describe('the session sum catches what no single turn could', () => {
  beforeEach(() => { vi.mocked(log).mockClear(); });

  it('never fires per turn on a cheap model, fires ONCE on the session sum, and stays quiet when sums agree', async () => {
    // We report double what was charged on every turn, yet each turn is a third of the floor.
    const usage = await turnsOn(Array.from({ length: 8 }, () => cheapTurn(0.00017)), { pricing: CHEAP });
    expect(usage).toHaveLength(8);
    expect(usage[0].costUsd).toBeCloseTo(0.00034, 10);
    expect(turnWarnings()).toHaveLength(0);
    // Once, at the sixth turn where the provider's running total clears the floor; turns 7 and 8 add nothing new.
    expect(sessionWarnings()).toHaveLength(1);
    expect(sessionWarnings()[0][0]).toBe('WARN');
    expect(sessionWarnings()[0][3]).toMatchObject({ comparableTurns: 6, relativeGap: 1 });

    vi.mocked(log).mockClear();
    await turnsOn(Array.from({ length: 8 }, () => cheapTurn(0.00034)), { pricing: CHEAP });
    expect(costWarnings()).toHaveLength(0);
  });

  it('never sums a partial provider total against a complete cost total', async () => {
    // Turn two reported nothing and is 100x bigger; counting it on our side only would read as a 99% gap.
    await turnsOn([[{ inTok: 1, outTok: 1, cost: 3 }], [{ inTok: 100, outTok: 100 }]]);
    expect(costWarnings()).toHaveLength(0);
    // Same shape where the paired turn genuinely disagrees: the logged figures are that one turn alone.
    await turnsOn([[{ inTok: 1, outTok: 1, cost: 6 }], [{ inTok: 100, outTok: 100 }]]);
    expect(sessionWarnings()).toHaveLength(1);
    expect(sessionWarnings()[0][3]).toMatchObject({ ourCostUsd: 3, providerCostUsd: 6, comparableTurns: 1 });
  });

  it('re-logs only once the gap has worsened by the escalation factor, never deaf and never per turn', async () => {
    // Six turns at double, then the provider's charge collapses (a rate-card regression mid-session).
    const early = Array.from({ length: 6 }, () => cheapTurn(0.00017));
    const collapse = (n: number) => Array.from({ length: n }, () => cheapTurn(0.000001));
    // Twelve turns in the gap is ~2.98, worse but under 3x the one on record: still ONE line.
    await turnsOn([...early, ...collapse(6)], { pricing: CHEAP });
    expect(turnWarnings()).toHaveLength(0);
    expect(sessionWarnings()).toHaveLength(1);
    expect(sessionWarnings()[0][3]).toMatchObject({ comparableTurns: 6, relativeGap: 1 });

    vi.mocked(log).mockClear();
    await turnsOn([...early, ...collapse(7)], { pricing: CHEAP });
    expect(sessionWarnings()).toHaveLength(2);
    expect(sessionWarnings()[0][3]).toMatchObject({ comparableTurns: 6, relativeGap: 1 });
    const escalated = sessionWarnings()[1][3] as { comparableTurns: number; relativeGap: number };
    expect(escalated.comparableTurns).toBe(13);
    expect(escalated.relativeGap).toBeGreaterThanOrEqual(COST_GAP_RELOG_FACTOR);
  });

  it('/clear does not reset the running sums, since they measure our arithmetic, not the conversation', async () => {
    // Five turns sit under the floor; reset on /clear and turn six would go silent exactly where it must fire.
    await turnsOn(Array.from({ length: 6 }, () => cheapTurn(0.00017)), { pricing: CHEAP }, (session, i) => {
      if (i === 4) expect(session.clearHistory()).toEqual({ ok: true });
    });
    expect(sessionWarnings()).toHaveLength(1);
    expect(sessionWarnings()[0][3]).toMatchObject({ comparableTurns: 6, relativeGap: 1 });
  });
});

// ---------------------------------------------------------------------------
// 3. The /usage and /cost card: ONE pure derivation, so a native session never falls through the
//    slash-command dispatcher (null here means the literal text "/usage" is typed at the model).
// ---------------------------------------------------------------------------

const base: UsageSnapshotInput = { sessionId: 's1', now: 1_700_000_000_000, stats: null, contextPercent: null, usage: null, isNative: false, session: undefined };
const turn = (over: Partial<TurnUsage> = {}): TurnUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, ...over });
/** A native session's timeline holding one completed turn with `usage`. */
function nativeSession(usage: TurnUsage, totals = emptyTotals()) {
  return { timeline: [{ kind: 'assistant-turn' as const, turnId: 't1' }], assistantTurns: new Map([['t1', { usage }]]), totals };
}
const liveOnly = (progress: TurnUsage, totals = emptyTotals()) =>
  ({ timeline: [], assistantTurns: new Map(), totals, inProgressUsage: progress });
const snapOf = (session: any, extra: Partial<UsageSnapshotInput> = {}) => buildUsageSnapshot({ ...base, isNative: true, session, ...extra });

describe('the usage card’s totals', () => {
  it('always describes a native chat, reads a zero total as unmeasured, and lets a counted zero through', () => {
    const fresh = snapOf(nativeSession(turn()))!;
    expect(fresh.countsFromSessionTotals).toBe(true);
    for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'linesAdded', 'linesRemoved'] as const) expect(fresh[k], k).toBeNull();
    expect(fresh.timestamp).toBe(base.now);
    expect(fresh.entryId).toBe(`usage-s1-${base.now}`);
    // A Claude Code chat with no counted turn, or nothing at all, has nothing to snapshot.
    expect(buildUsageSnapshot({ ...base, isNative: false, session: nativeSession(turn()) })).toBeNull();
    expect(buildUsageSnapshot(base)).toBeNull();

    // A cold prompt cache genuinely reads 0: once a turn was counted (input > 0) the zeros beside it are real.
    const counted = { ...emptyTotals(), inputTokens: 4_000 };
    const zeros = { costUsd: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, contextTokens: null, duration: null, apiDuration: null, linesAdded: 0, linesRemoved: 0 };
    const snap = buildUsageSnapshot({ ...base, session: nativeSession(turn(), counted), stats: zeros })!;
    expect([snap.inputTokens, snap.outputTokens, snap.cacheReadTokens, snap.cacheCreationTokens, snap.linesAdded]).toEqual([4_000, 0, 0, 0, 0]);
  });

  it('carries real totals, and shows an unpriced cost as missing and partial rather than a false zero', () => {
    const totals = { ...emptyTotals(), inputTokens: 1200, outputTokens: 340, costUsd: 1.5, anyPriced: true, specialistRuns: 2 };
    const snap = snapOf(nativeSession(turn(), totals))!;
    expect([snap.inputTokens, snap.outputTokens, snap.costUsd, snap.specialistRuns]).toEqual([1200, 340, 1.5, 2]);
    const unpriced = snapOf(nativeSession(turn(), { ...emptyTotals(), inputTokens: 10, anyPriced: false, anyUnpriced: true }))!;
    expect(unpriced.costUsd).toBeNull();
    expect(unpriced.costIsPartial).toBe(true);
  });

  it('adds in-progress usage to the durable totals once, then the completed totals replace it', () => {
    const totals = { ...emptyTotals(), inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, costUsd: 0.02, anyPriced: true, specialistRuns: 1, specialistCostUsd: 0.02 };
    const session = { ...nativeSession(turn(), totals), inProgressUsage: turn({ inputTokens: 200, outputTokens: 30, cacheReadTokens: 70, cacheCreationTokens: 5, costUsd: 0.04 }) };
    const snap = () => snapOf(session)!;
    expect([snap().inputTokens, snap().outputTokens, snap().cacheReadTokens, snap().costUsd, snap().specialistRuns]).toEqual([300, 50, 110, 0.06, 1]);
    // Progress is cumulative: a later reading replaces the earlier one, it is not added to it.
    session.inProgressUsage = turn({ inputTokens: 350, outputTokens: 55, cacheReadTokens: 120, cacheCreationTokens: 10, costUsd: 0.07 });
    expect([snap().inputTokens, snap().outputTokens, snap().cacheReadTokens]).toEqual([450, 75, 160]);
    expect(snap().costUsd).toBeCloseTo(0.09);
    const done = { ...session, inProgressUsage: null, totals: { ...totals, inputTokens: 450, outputTokens: 75, cacheReadTokens: 160, cacheCreationTokens: 10, costUsd: 0.09 } };
    expect([snapOf(done)!.inputTokens, snapOf(done)!.costUsd]).toEqual([450, 0.09]);
  });

  it('keeps free, unpriced and absent costs distinct, and never calls incomplete usage on a known-priced model unpriced', () => {
    const live = snapOf(liveOnly(turn({ inputTokens: 10, outputTokens: 0, liveProgress: true, contextLength: 100 })))!;
    expect([live.costUsd, live.costIsPartial, live.contextPercent, live.inputTokens]).toEqual([null, false, null, 10]);
    const shown = nativeDisplayTotals(emptyTotals(), turn({ inputTokens: 10, outputTokens: 0, liveProgress: true, contextLength: 100 }))!;
    expect(shown.anyUnpriced).toBe(false);
    expect(widgetUnavailableReason('session-cost', { runtime: 'native', hasPricedWork: shown.anyPriced, anyUnpriced: shown.anyUnpriced, runsLocally: shown.anyFree, chatgptWindows: false })).toBeNull();

    const first = snapOf(liveOnly(turn({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, costUsd: null, free: true })))!;
    expect([first.inputTokens, first.outputTokens, first.cacheReadTokens, first.cacheCreationTokens]).toEqual([10, 2, 0, 0]);
    expect(first.costUsd).toBeNull();
    const partial = (p: Partial<TurnUsage>) => snapOf(liveOnly(turn({ inputTokens: 10, ...p })))!;
    expect(partial({ costUsd: null, free: true }).costIsPartial).toBe(false);   // free
    expect(partial({ costUsd: null }).costIsPartial).toBe(true);                // unpriced
    expect(partial({}).costIsPartial).toBe(false);                              // absent
    expect(partial({}).costUsd).toBeNull();
    expect(partial({ costUsd: 0.004 }).costUsd).toBe(0.004);
  });
});

describe('the usage card’s context figure', () => {
  const usage = turn({ contextLength: 200_000, contextUsedTokens: 78_000 });

  it('matches the status bar, lets the Claude Code statusline win, and is absent without a reading', () => {
    const barPct = selectNativeStatusChips(usage, usage.contextLength)!.contextPct;
    expect(barPct).toBe(61);
    expect(snapOf(nativeSession(usage))!.contextPercent).toBe(barPct);
    expect(snapOf(nativeSession(usage), { contextPercent: 12 })!.contextPercent).toBe(12);
    expect(snapOf(nativeSession(turn()))!.contextPercent).toBeNull();
    // With no statusline reading, a number here could only come from the native fallback firing where it must not.
    expect(buildUsageSnapshot({ ...base, isNative: false, session: nativeSession(usage), usage: { five_hour: { utilization: 10, resets_at: 'x' } } })!.contextPercent).toBeNull();
  });

  it('reads the LATEST completed turn, not the first', () => {
    const session = {
      timeline: [{ kind: 'assistant-turn' as const, turnId: 't1' }, { kind: 'assistant-turn' as const, turnId: 't2' }],
      assistantTurns: new Map([['t1', { usage: turn({ contextLength: 200_000, contextUsedTokens: 20_000 }) }], ['t2', { usage: turn({ contextLength: 200_000, contextUsedTokens: 150_000 }) }]]),
      totals: emptyTotals(),
    };
    expect(snapOf(session)!.contextPercent).toBe(25);
  });

  it('prefers live progress, falls back after it clears, and honours a rewrite override', () => {
    const completed = turn({ contextLength: 200_000, contextUsedTokens: 40_000 });
    const progress = turn({ contextLength: 200_000, contextUsedTokens: 150_000, cacheReadTokens: 0, free: true, costUsd: null });
    const totals = { ...emptyTotals(), inputTokens: 300, costUsd: 0.5, anyPriced: true, anyUnpriced: true, anyFree: true };
    const session = { ...nativeSession(completed, totals), inProgressUsage: progress };
    const live = snapOf(session)!;
    expect([live.contextPercent, live.inputTokens, live.cacheReadTokens, live.costUsd, live.costIsPartial]).toEqual([25, 300, 0, 0.5, true]);
    expect(snapOf({ ...session, inProgressUsage: null })!.contextPercent).toBe(80);

    // No completed turn: an unknown window leaves context absent (even with an override), a known one honours it.
    const bare = liveOnly(turn({ inputTokens: 100, cacheReadTokens: 0, costUsd: null, free: true }));
    expect(snapOf(bare)!.contextPercent).toBeNull();
    expect(snapOf({ ...bare, contextUsedOverride: 0 })!.contextPercent).toBeNull();
    const withWindow = liveOnly(turn({ inputTokens: 100, contextLength: 1000, contextUsedTokens: 400 }));
    expect(snapOf({ ...withWindow, contextUsedOverride: 0 })!.contextPercent).toBe(100);
  });

  it('follows the current model’s window after a swap, not the last turn’s', () => {
    const old = turn({ contextLength: 1_000_000, contextUsedTokens: 30_000 });
    const swapped = { ...nativeSession(old), sessionContext: { contextWindowTokens: 8192 } };
    expect(nativeContextWindow(swapped)).toBe(8192);
    expect(snapOf(swapped)!.contextPercent).toBe(0);   // 30k used of an 8k window: nothing left
    expect(nativeContextWindow({ ...nativeSession(old), sessionContext: { contextWindowTokens: null } })).toBe(1_000_000);
    expect(nativeContextWindow(nativeSession(old))).toBe(1_000_000);
  });
});
