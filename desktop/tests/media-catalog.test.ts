// Maker catalog, prices, ceilings (card 267 task 3, design §3). No network: fetch is injected.
import { describe, it, expect, vi } from 'vitest';
import { OpenRouterImageModels, makerIds, listMakers, estimate, ceilingUsd, computeOpenAiCost, computeGoogleCost, DEFAULT_MAKER_ID, getMaker, PRICE_TABLES } from '../src/main/media/catalog';

// Shapes copied from the live public API (checked 2026-12-13): /models entries carry `pricing.image`,
// which is the price per INPUT picture (seedream-5-0-pro: 0.003); the per-OUTPUT-picture price lives in
// /api/v1/images/models/<id>/endpoints under pricing[] {billable:'output_image', cost_usd, variant?}.
const orBody = {
  data: [
    { id: 'google/gemini-nano-banana-2.1', architecture: { output_modalities: ['image', 'text'] }, pricing: { image_output: '0.00003' } },
    { id: 'black-forest-labs/flux-3-image', architecture: { output_modalities: ['image'] }, pricing: { image_token: '0.0000098' } },
    { id: 'bytedance-seed/seedream-5-0-pro', architecture: { output_modalities: ['image'] }, pricing: { image: '0.003', image_output: '0.00001' } },
    { id: 'some/text-only', architecture: { output_modalities: ['text'] }, pricing: { prompt: '0.1' } },
  ],
};
const endpointBodies: Record<string, unknown> = {
  'black-forest-labs/flux-3-image': { id: 'x', endpoints: [{ pricing: [
    { billable: 'output_image', unit: 'image', cost_usd: 0.041, variant: '768' }, { billable: 'output_image', unit: 'image', cost_usd: 0.048, variant: '1k' },
    { billable: 'output_image', unit: 'image', cost_usd: 0.607, variant: '4k' }] }] },
  'bytedance-seed/seedream-5-0-pro': { id: 'x', endpoints: [{ pricing: [
    { billable: 'output_image', unit: 'image', cost_usd: 0.045 }, { billable: 'output_image', unit: 'image', cost_usd: 0.09, variant: 'high_resolution' },
    { billable: 'input_image', unit: 'image', cost_usd: 0.003 }] }] },
};
const okFetch = (models: unknown = orBody) => vi.fn(async (url: string) => {
  const m = /\/images\/models\/(.+)\/endpoints/.exec(String(url));
  if (m) return endpointBodies[m[1]] ? new Response(JSON.stringify(endpointBodies[m[1]]), { status: 200 }) : new Response('no', { status: 404 });
  return new Response(JSON.stringify(models), { status: 200 });
});
const modelsCalls = (f: any) => f.mock.calls.filter((c: any[]) => !String(c[0]).includes('/endpoints')).length;

describe('OpenRouterImageModels', () => {
  it('keeps only models whose output includes image', async () => {
    const c = new OpenRouterImageModels({ fetch: okFetch() as any, now: () => 0 });
    const list = await c.get();
    expect(list!.map((m) => m.id).sort()).toEqual(['black-forest-labs/flux-3-image', 'bytedance-seed/seedream-5-0-pro', 'google/gemini-nano-banana-2.1']);
  });
  it('caches for 24 hours then refetches', async () => {
    const f = okFetch(); let t = 0;
    const c = new OpenRouterImageModels({ fetch: f as any, now: () => t });
    await c.get(); await c.get(); expect(modelsCalls(f)).toBe(1);
    t = 24 * 3600_000 - 1; await c.get(); expect(modelsCalls(f)).toBe(1);
    t = 24 * 3600_000 + 1; await c.get(); expect(modelsCalls(f)).toBe(2);
  });
  it('shares one in-flight request', async () => {
    const f = okFetch(); const c = new OpenRouterImageModels({ fetch: f as any, now: () => 0 });
    await Promise.all([c.get(), c.get()]); expect(modelsCalls(f)).toBe(1);
  });
  it('returns null on failure and does not cache the failure', async () => {
    let n = 0; const inner = okFetch();
    const f = vi.fn(async (u: string) => (n++ === 0 ? new Response('no', { status: 500 }) : inner(u)));
    const c = new OpenRouterImageModels({ fetch: f as any, now: () => 0 });
    expect(await c.get()).toBeNull(); expect((await c.get())!.length).toBe(3);
  });
  it('returns null on a body it cannot read', async () => {
    const c = new OpenRouterImageModels({ fetch: (async () => new Response('{}', { status: 200 })) as any, now: () => 0 });
    expect(await c.get()).toBeNull();
  });
});

describe('OpenRouterImageModels resilience', () => {
  it('asks /models with a 10 s timeout signal', async () => {
    const f = okFetch(); await new OpenRouterImageModels({ fetch: f as any, now: () => 0 }).get();
    const init = (f.mock.calls.find((c: any[]) => !String(c[0]).includes('/endpoints')) as any)[1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
  it('on refresh failure returns the stale list', async () => {
    let t = 0; let fail = false; const inner = okFetch();
    const f = vi.fn(async (u: string) => (fail && !String(u).includes('/endpoints') ? new Response('no', { status: 500 }) : inner(u)));
    const c = new OpenRouterImageModels({ fetch: f as any, now: () => t });
    const first = await c.get(); fail = true; t = 25 * 3600_000;
    expect(await c.get()).toEqual(first);
  });
  it('never caches an empty data array', async () => {
    let n = 0; const inner = okFetch();
    const f = vi.fn(async (u: string) => (n++ === 0 ? new Response(JSON.stringify({ data: [] }), { status: 200 }) : inner(u)));
    const c = new OpenRouterImageModels({ fetch: f as any, now: () => 0 });
    expect(await c.get()).toBeNull(); expect((await c.get())!.length).toBe(3);
  });
});

describe('makers', () => {
  it('defaults to Google Nano Banana 2.1', () => {
    expect(DEFAULT_MAKER_ID).toBe('nano-banana');
    expect(getMaker('nano-banana')).toMatchObject({ service: 'google', model: 'gemini-nano-banana-2.1' });
  });
  it('lists OpenRouter makers only when /models advertises image output', async () => {
    const c = new OpenRouterImageModels({ fetch: okFetch() as any, now: () => 0 });
    const ids = listMakers(await c.get()).map((m) => m.id);
    expect(ids).toContain('nano-banana'); expect(ids).toContain('gpt-image');
    expect(ids).toContain('flux'); expect(ids).toContain('seedream');
    const none = listMakers([{ id: 'x/y', pricing: {} }]).map((m) => m.id);
    expect(none).not.toContain('flux'); expect(none).not.toContain('seedream');
    expect(none).toContain('nano-banana');
  });
  it('without a model list drops the OpenRouter-only makers', () => {
    const ids = listMakers(null).map((m) => m.id);
    expect(ids).not.toContain('flux'); expect(ids).toContain('gpt-image');
  });
  it('exports every maker id for an enum', () => expect(makerIds()).toEqual(expect.arrayContaining(['nano-banana', 'gpt-image', 'flux', 'seedream'])));
});

describe('estimate', () => {
  it('uses the pinned Google table (known)', () => {
    expect(estimate(getMaker('nano-banana')!, '1:1', null)).toMatchObject({ usd: 0.0336, known: true });
  });
  it('uses the pinned OpenAI table (known, positive)', () => {
    const e = estimate(getMaker('gpt-image')!, '1:1', null); expect(e.known).toBe(true); expect(e.usd).toBeGreaterThan(0.01); expect(e.usd).toBeLessThan(0.25);
  });
  it('Google estimate is exact without an input picture and approximate with one', () => {
    expect(estimate(getMaker('nano-banana')!, '1:1', null)).toMatchObject({ known: true, approximate: false });
    const e = estimate(getMaker('nano-banana')!, '1:1', null, true);
    expect(e.approximate).toBe(true); expect(e.usd).toBeGreaterThan(0.0336);
  });
  it('OpenAI estimate is approximate, and higher with an input picture', () => {
    const a = estimate(getMaker('gpt-image')!, '1:1', null); const b = estimate(getMaker('gpt-image')!, '1:1', null, true);
    expect(a.approximate).toBe(true); expect(b.usd).toBeGreaterThan(a.usd);
  });
  it('uses the OUTPUT picture price from the endpoints list, not the input-picture price in /models', async () => {
    const list = await new OpenRouterImageModels({ fetch: okFetch() as any, now: () => 0 }).get();
    expect(estimate(getMaker('seedream')!, '1:1', list)).toMatchObject({ usd: 0.045, known: true });
    expect(estimate(getMaker('flux')!, '1:1', list)).toMatchObject({ usd: 0.048, known: true });
    expect(estimate(getMaker('flux')!, '1:1', list, true).approximate).toBe(true);
  });
  it('is unknown (picture ceiling) when the endpoint price cannot be fetched', async () => {
    const f = vi.fn(async (u: string) => (String(u).includes('/endpoints') ? new Response('no', { status: 500 }) : new Response(JSON.stringify(orBody), { status: 200 })));
    const list = await new OpenRouterImageModels({ fetch: f as any, now: () => 0 }).get();
    expect(estimate(getMaker('flux')!, '1:1', list)).toMatchObject({ usd: 0.25, known: false });
  });
  it('is unknown when the list is missing', () => expect(estimate(getMaker('flux')!, '1:1', null)).toMatchObject({ usd: 0.25, known: false }));
  it('pinned tables carry verifiedAt dates', () => {
    expect(PRICE_TABLES.google.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/); expect(PRICE_TABLES.openai.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('ceilings and computed cost', () => {
  it('has the per-kind ceilings', () => { expect(ceilingUsd('picture')).toBe(0.25); expect(ceilingUsd('sound')).toBe(0.10); expect(ceilingUsd('video')).toBe(2.0); });
  it('computes OpenAI cost from usage tokens', () => {
    // 100 text in @5/M + 50 image in @8/M + 1000 out @30/M
    const c = computeOpenAiCost({ input_tokens: 150, input_tokens_details: { text_tokens: 100, image_tokens: 50 }, output_tokens: 1000 });
    expect(c).toBeCloseTo((100 * 5 + 50 * 8 + 1000 * 30) / 1e6, 10);
  });
  it('returns undefined when OpenAI usage is missing', () => expect(computeOpenAiCost(undefined)).toBeUndefined());
  it('computes Google cost splitting image and text output tokens', () => {
    const c = computeGoogleCost({ promptTokenCount: 10, candidatesTokenCount: 1120, thoughtsTokenCount: 20, candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1120 }] });
    expect(c).toBeCloseTo((10 * 1.5 + 1120 * 30 + 20 * 7.5) / 1e6, 10);
  });
  it('treats Google candidate tokens as image tokens when no breakdown is given', () => {
    expect(computeGoogleCost({ promptTokenCount: 0, candidatesTokenCount: 1120 })).toBeCloseTo(1120 * 30 / 1e6, 10);
  });
  it('returns undefined when Google usage is missing', () => expect(computeGoogleCost(undefined)).toBeUndefined());
});
