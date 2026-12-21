// The provider's own cost figure, read off a response and carried on the turn.
//
// THE RULE THIS FILE ENFORCES: an absent provider figure must never read as zero.
// Only OpenRouter-shaped providers report one.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { streamText } from 'ai';
import { NativeHome } from '../src/main/native-home';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { ProviderRegistry } from '../src/main/providers/provider-registry';
import {
  providerCostFromMetadata, servedByFromMetadata,
} from '../src/main/harness/pricing';

// A streamed OpenRouter response, byte-for-byte in the wire shape OpenRouter
// publishes for it. PROVENANCE, stated plainly so no later reader over-trusts
// it: the usage block is OpenRouter's own documented example (Usage Accounting,
// openrouter.ai/docs/use-cases/usage-accounting, fetched 2026-08-27), NOT a
// capture of a live billed request — nobody here has spent real money on a real
// model to record one. It pins that we read the shape OpenRouter documents; it
// does NOT establish that our dollar figure matches a real bill.
function openRouterSse(
  usage: Record<string, unknown> | null,
  opts: { thenASilentChunk?: boolean; provider?: unknown } = {},
): string {
  // OpenRouter puts the serving company in a top-level `provider` string on every chunk
  // (its documented streaming example shows "provider":"openai"); added only when asked.
  const P = opts.provider === undefined ? {} : { provider: opts.provider };
  const lines = [
    `data: ${JSON.stringify({ id: 'gen-1', object: 'chat.completion.chunk', ...P, model: 'openai/gpt-4o', choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: 'gen-1', object: 'chat.completion.chunk', ...P, model: 'openai/gpt-4o', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}`,
  ];
  if (usage) {
    // OpenRouter sends the usage block in its LAST SSE message, in a chunk with
    // an empty choices array — the case a naive extractor skips.
    lines.push(`data: ${JSON.stringify({ id: 'gen-1', object: 'chat.completion.chunk', ...P, model: 'openai/gpt-4o', choices: [], usage })}`);
  }
  if (opts.thenASilentChunk) {
    // SYNTHETIC, said plainly so nobody over-trusts it: nobody here has seen
    // OpenRouter send a chunk AFTER its usage block. This exists to exercise
    // the extractor's "last one wins, but only a real reading overwrites"
    // guard — a figure an earlier chunk carried must survive a later chunk
    // that carries none. Every other fixture puts the usage in the final
    // chunk, so without this the guard is never exercised at all.
    lines.push(`data: ${JSON.stringify({ id: 'gen-1', object: 'chat.completion.chunk', ...P, model: 'openai/gpt-4o', choices: [] })}`);
  }
  lines.push('data: [DONE]');
  return lines.map((l) => `${l}\n\n`).join('');
}

/** The full usage block from OpenRouter's documented example. */
const RECORDED_USAGE = {
  completion_tokens: 2,
  completion_tokens_details: { reasoning_tokens: 0 },
  cost: 0.95,
  cost_details: { upstream_inference_cost: 19 },
  prompt_tokens: 194,
  prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 100, audio_tokens: 0 },
  total_tokens: 196,
};

/** A usage block from a plain OpenAI-compatible server: token counts, no cost.
 *  This is the shape EVERY non-OpenRouter provider produces. */
const USAGE_WITHOUT_COST = { completion_tokens: 2, prompt_tokens: 194, total_tokens: 196 };

function sseResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('reading the provider’s own cost off a recorded response', () => {
  let root: string; let reg: ProviderRegistry;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-provcost-'));
    reg = new ProviderRegistry(new NativeHome(root), new SecretsStore(root, getSecretStorage()));
    await reg.init();
    await reg.setKey('openrouter', 'sk-or-test');
  });
  afterEach(() => { vi.unstubAllGlobals(); fs.rmSync(root, { recursive: true, force: true }); });

  /** Runs one real streamText turn against a stubbed HTTP response and returns
   *  what the provider metadata carried. This is the only way to express a raw
   *  `cost` field in a test: every other stub in this repo returns SDK-level
   *  doStream parts, which sit ABOVE where `usage.cost` lives on the wire. */
  async function turnAgainst(body: string): Promise<{ meta: any; sentBody: any }> {
    let sentBody: any;
    vi.stubGlobal('fetch', async (_url: any, init: any) => {
      sentBody = JSON.parse(init.body);
      return sseResponse(body);
    });
    const model = await reg.languageModel({ providerId: 'openrouter', modelId: 'openai/gpt-4o' });
    const result = streamText({ model: model as any, prompt: 'hi' });
    for await (const _ of result.textStream) { /* drain */ }
    return { meta: await result.providerMetadata, sentBody };
  }

  it('surfaces OpenRouter’s own per-request cost as provider metadata', async () => {
    const { meta } = await turnAgainst(openRouterSse(RECORDED_USAGE));
    expect(providerCostFromMetadata(meta)).toBeCloseTo(0.95, 10);
  });

  it('reports NOTHING — not zero — when the response carries no cost field', async () => {
    const { meta } = await turnAgainst(openRouterSse(USAGE_WITHOUT_COST));
    // The distinction this whole file is about: undefined, never 0.
    expect(providerCostFromMetadata(meta)).toBeUndefined();
  });

  it('reports NOTHING when the response carries no usage block at all', async () => {
    const { meta } = await turnAgainst(openRouterSse(null));
    expect(providerCostFromMetadata(meta)).toBeUndefined();
  });

  it('keeps a genuine zero — a :free model billed nothing IS a reported figure', async () => {
    const { meta } = await turnAgainst(openRouterSse({ ...RECORDED_USAGE, cost: 0 }));
    expect(providerCostFromMetadata(meta)).toBe(0);
  });

  // Plan Task 30 item 4. The extractor only overwrites its running figure with
  // a REAL reading; a later chunk with no usage block must leave the earlier
  // one standing. Deleting that guard used to turn nothing red.
  it('keeps the figure an earlier chunk carried when a later chunk carries none', async () => {
    const { meta } = await turnAgainst(openRouterSse(RECORDED_USAGE, { thenASilentChunk: true }));
    expect(providerCostFromMetadata(meta)).toBeCloseTo(0.95, 10);
  });

  // Plan Task 30 items 2 + 3. The old guard for this claim asserted only that
  // no `transformRequestBody` hook was installed — which stayed true while the
  // body itself still carried `stream_options: { include_usage: true }`, the
  // very parameter the code's own comment quotes OpenRouter calling inert.
  // The request body is the thing the claim is about, so assert on the body.
  it('asks for the cost in NO request-body parameter — the ones that would are documented no-ops', async () => {
    const { sentBody } = await turnAgainst(openRouterSse(RECORDED_USAGE));
    // OpenRouter's Usage Accounting docs (fetched 2026-08-27) call both of
    // these "deprecated and have no effect": full usage details are always
    // included now. The read side is the metadataExtractor; the body is left
    // exactly as the SDK builds it.
    expect(sentBody.usage).toBeUndefined();
    expect(sentBody.stream_options).toBeUndefined();
    // Not a body assertion by mistake: the turn really did happen and really
    // did carry a cost, so an empty/undefined body cannot pass this test.
    expect(sentBody.model).toBe('openai/gpt-4o');
  });

  // Card #69: which company OpenRouter routed to is recorded so cache misses can be matched to it.
  it('surfaces the serving company OpenRouter names on its chunks, with no extra request', async () => {
    const { meta } = await turnAgainst(openRouterSse(RECORDED_USAGE, { provider: 'DeepInfra' }));
    expect(servedByFromMetadata(meta)).toBe('DeepInfra');
    expect(providerCostFromMetadata(meta)).toBeCloseTo(0.95, 10); // cost reading unharmed
  });

  it('reports NO serving company when the response names none, and cleans odd values', async () => {
    expect(servedByFromMetadata((await turnAgainst(openRouterSse(RECORDED_USAGE))).meta)).toBeUndefined();
    expect(servedByFromMetadata((await turnAgainst(openRouterSse(RECORDED_USAGE, { provider: 42 }))).meta)).toBeUndefined();
    const long = (await turnAgainst(openRouterSse(RECORDED_USAGE, { provider: ' Ac\nme' + 'x'.repeat(200) }))).meta;
    expect(servedByFromMetadata(long)).toMatch(/^Acmexxx/);
    expect(servedByFromMetadata(long)!.length).toBe(64);
  });
});

describe('providerCostFromMetadata', () => {
  it('returns undefined for absent, empty, or non-numeric metadata', () => {
    expect(providerCostFromMetadata(undefined)).toBeUndefined();
    expect(providerCostFromMetadata({})).toBeUndefined();
    expect(providerCostFromMetadata({ openrouter: {} })).toBeUndefined();
    expect(providerCostFromMetadata({ openrouter: { costUsd: 'lots' } } as any)).toBeUndefined();
    expect(providerCostFromMetadata({ openrouter: { costUsd: NaN } })).toBeUndefined();
    // Another provider's metadata is not a cost report.
    expect(providerCostFromMetadata({ anthropic: { costUsd: 3 } } as any)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Threading the provider's figure through a turn.
//
// The provider reports per REQUEST, while a turn has N steps: a turn where only some
// steps reported a cost must publish NO provider figure, never a partial sum.
// ---------------------------------------------------------------------------
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { HarnessSession } from '../src/main/harness/harness-session';
import { makeOpts, fakeTool } from './helpers/harness-fakes';
import { textChunks, stream } from './helpers/scripted-model';

vi.mock('../src/main/logger', () => ({ log: vi.fn(), rotateLog: vi.fn() }));

/** One step's finish part, optionally carrying an OpenRouter cost the way the
 *  metadataExtractor above delivers it. `cost: undefined` stages a provider
 *  that reported nothing — the common case. */
function finishWithCost(reason: string, inTok: number, outTok: number, cost?: number) {
  return {
    type: 'finish',
    finishReason: { unified: reason, raw: reason },
    usage: { inputTokens: { total: inTok }, outputTokens: { total: outTok } },
    ...(cost === undefined ? {} : { providerMetadata: { openrouter: { costUsd: cost } } }),
  };
}

/** A model that replays one scripted step per doStream call. Each step names
 *  its own token counts and (optionally) the provider's own cost figure. */
function costScriptedModel(steps: { inTok: number; outTok: number; cost?: number; tool?: boolean }[]) {
  let call = 0;
  const scripts = steps.map((s, i) => stream(
    ...textChunks(`t${i}`, 'ok'),
    ...(s.tool ? [{ type: 'tool-call', toolCallId: `c${i}`, toolName: 'Noop', input: JSON.stringify({ file_path: 'f' }) }] : []),
    finishWithCost(s.tool ? 'tool-calls' : 'stop', s.inTok, s.outTok, s.cost),
  ));
  return new MockLanguageModelV4({
    doStream: async () => {
      const chunks = scripts[Math.min(call, scripts.length - 1)];
      call++;
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
}

/** Runs ONE turn and returns the turn-complete usage payload. */
async function turnUsage(
  steps: { inTok: number; outTok: number; cost?: number; tool?: boolean }[],
  over: Record<string, unknown> = {},
) {
  const model = costScriptedModel(steps);
  const session = new HarnessSession(
    makeOpts({
      tools: [fakeTool('Noop')],
      decide: async () => ({ action: 'allow' }) as any,
      pricing: { in: 1_000_000, out: 2_000_000 },   // $1/token in, $2/token out
      ...over,
    }),
    async () => model as any,
  );
  const seen: any[] = [];
  session.on('transcript-event', (e: any) => seen.push(e));
  await session.send('hello');
  return seen.find((e) => e.type === 'turn-complete')!.data.usage;
}

describe('the provider’s figure rides the turn beside ours', () => {
  it('sums the provider’s per-request figures across the turn’s steps', async () => {
    // Two steps, each billed by the provider. Ours: (1+1) in + (1+1) out = $2 + $4 = $6.
    const usage = await turnUsage([
      { inTok: 1, outTok: 1, cost: 3, tool: true },
      { inTok: 1, outTok: 1, cost: 3 },
    ]);
    expect(usage.costUsd).toBeCloseTo(6, 10);
    expect(usage.providerCostUsd).toBeCloseTo(6, 10);
  });

  it('omits the provider figure entirely when the provider reported nothing', async () => {
    const usage = await turnUsage([{ inTok: 1, outTok: 1 }]);
    expect(usage.costUsd).toBeCloseTo(3, 10);
    // Absent, NOT 0 — a provider that said nothing did not say "free".
    expect('providerCostUsd' in usage).toBe(false);
  });

  it('omits it when only SOME steps reported one — never compares a step to a turn', async () => {
    const usage = await turnUsage([
      { inTok: 1, outTok: 1, cost: 3, tool: true },
      { inTok: 1, outTok: 1 },                       // this one reported nothing
    ]);
    expect(usage.costUsd).toBeCloseTo(6, 10);
    // A $3 figure covering one of two steps must not be published beside a
    // $6 figure covering both. Absent is the only honest answer.
    expect('providerCostUsd' in usage).toBe(false);
  });

  it('keeps a reported zero — a free model that billed nothing DID report', async () => {
    // `free` is resolved by the HOST from the provider type, not derived here
    // from the rate card, so the fixture states both the way the host would.
    const usage = await turnUsage([{ inTok: 1, outTok: 1, cost: 0 }], { pricing: { in: 0, out: 0 }, free: true });
    expect(usage.free).toBe(true);
    expect(usage.costUsd).toBeNull();
    expect(usage.providerCostUsd).toBe(0);
  });
});
