// The list of models a person can pick from: OpenRouter + models.dev + custom endpoints + the
// local engine + the ChatGPT plan, merged into one catalogue. Real ModelCatalog; fetch is injected,
// so there is ZERO network. Payload shapes mirror docs/provider-dependencies.md.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { ModelCatalog } from '../src/main/providers/model-catalog';
import type { ContextPreferences } from '../src/shared/context-preferences';
import type { ProviderStatus } from '../src/shared/provider-types';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-catalog-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

const P = (id: string, type: string, over: object = {}) =>
  ({ id, type, label: id, enabled: true, builtIn: false, hasKey: true, ready: true, ...over }) as any;
const OR = P('openrouter', 'openrouter', { builtIn: true });
const ANTH = P('anth1', 'anthropic');
const LOCAL = P('local', 'local-engine', { builtIn: true, hasKey: false });
const CHATGPT = P('chatgpt', 'chatgpt', { builtIn: true, hasKey: false });
const custom = (baseUrl: string, id = 'c1') => P(id, 'openai-compatible', { baseUrl });
const OR_PAYLOAD = { data: [{ id: 'meta-llama/llama-3-8b', name: 'Llama 3 8B', context_length: 8192, pricing: { prompt: '0.00000005', completion: '0.0000001' } }] };
const MD_PAYLOAD = { anthropic: { models: { 'claude-sonnet-5': { name: 'Claude Sonnet 5', limit: { context: 200000 }, tool_call: true, reasoning: true, cost: { input: 3, output: 15 } } } } };

/** A fetch that answers OpenRouter / models.dev / anything else (a custom endpoint) from the given bodies. */
function serve(or: unknown = OR_PAYLOAD, md: unknown = MD_PAYLOAD, other: (url: string, init?: any) => any = () => ({}), ok = true) {
  return vi.fn(async (url: string, init?: any) => ({
    ok, json: async () => url.includes('openrouter') ? or : url.includes('models.dev') ? md : other(url, init),
  }));
}
/** A catalogue with its own empty cache folder, so one case's cache never answers another's. */
const mk = (f: any, opts: object = {}) => new ModelCatalog(fs.mkdtempSync(path.join(dir, 'c-')), f, opts);
const calls = (f: any) => f.mock.calls.map(([u]: [string]) => String(u));
const orCalls = (f: any) => calls(f).filter((u: string) => u.includes('openrouter'));
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe('merging the sources into rows', () => {
  it('builds rows for each enabled provider from its own source, and disabled providers give none', async () => {
    const cat = mk(serve() as any);
    const rows = await cat.get([OR, ANTH]);
    expect(rows.find((m) => m.providerId === 'openrouter')).toMatchObject({ id: 'meta-llama/llama-3-8b', contextLength: 8192 });
    expect(rows.find((m) => m.providerId === 'anth1')).toMatchObject({ id: 'claude-sonnet-5', contextLength: 200000, supportsTools: true });
    expect(await mk(serve() as any).get([{ ...OR, enabled: false, ready: false }])).toHaveLength(0);
  });

  it('skips malformed upstream rows instead of crashing', async () => {
    const cat = mk(serve({ data: [{ id: 'good-model', name: 'Good' }, { name: 'no id' }, null, 'garbage'] }, { weird: 'shape' }) as any);
    expect(ids(await cat.get([OR]))).toEqual(['good-model']);
  });

  it('prices: OpenRouter per-token strings become per-1M, models.dev is passed through, and a missing rate is "unknown", never free', async () => {
    const BASE = { prompt: '0.000003', completion: '0.000015' };
    const orPricing = async (pricing: object) => (await mk(serve({ data: [{ id: 'v/m', pricing }] }) as any).get([OR]))[0].pricing;
    const mdPricing = async (cost: object) => (await mk(serve({ data: [] }, { anthropic: { models: { m: { cost } } } }) as any).get([ANTH]))[0].pricing;

    const first = (await mk(serve() as any).get([OR]))[0].pricing!;
    expect(first.in).toBeCloseTo(0.05, 10);        // '0.00000005' per token = $0.05 per 1M
    expect(first.out).toBeCloseTo(0.1, 10);
    expect(await orPricing({ ...BASE, input_cache_read: '0.0000003', input_cache_write: '0.00000375' })).toEqual({ in: 3, out: 15, cacheRead: 0.3, cacheWrite: 3.75 });
    expect(await mdPricing({ input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 })).toEqual({ in: 3, out: 15, cacheRead: 0.3, cacheWrite: 3.75 });
    // Number('  ') is 0, so an untrimmed blank would become a REAL rate of zero.
    expect(await orPricing({ ...BASE, input_cache_read: '' })).toEqual({ in: 3, out: 15 });
    expect(await orPricing({ ...BASE, input_cache_read: '  ', input_cache_write: '\t' })).toEqual({ in: 3, out: 15 });
    for (const blank of [{ prompt: null, completion: null }, { prompt: '', completion: '' }, { prompt: '  ', completion: '  ' }]) {
      expect(await orPricing(blank)).toBeUndefined();
    }
    // models.dev cache rates must be NUMBERS; anything else falls back to the input rate in the cost chip, not $0.
    for (const extra of [{}, { cache_read: null, cache_write: null }, { cache_read: '0.3', cache_write: '3.75' }]) {
      expect(await mdPricing({ input: 3, output: 15, ...extra })).toEqual({ in: 3, out: 15 });
    }
  });

  it.each([
    ['input_modalities includes image', { architecture: { input_modalities: ['text', 'image'] } }, true],
    ['input_modalities without image', { architecture: { input_modalities: ['text'] } }, false],
    ['legacy "text+image->text"', { architecture: { modality: 'text+image->text' } }, true],
    ['legacy "text->text"', { architecture: { modality: 'text->text' } }, false],
    ['input_modalities beats a conflicting legacy string', { architecture: { input_modalities: ['text'], modality: 'text+image->text' } }, false],
    ['no architecture', {}, undefined],
    ['architecture null', { architecture: null }, undefined],
    ['architecture a string', { architecture: 'image' }, undefined],
    ['architecture empty', { architecture: {} }, undefined],
    ['input_modalities not an array', { architecture: { input_modalities: 'image' } }, undefined],
    ['modality not a string', { architecture: { modality: 123 } }, undefined],
    ['modality without "->"', { architecture: { modality: 'text' } }, undefined],
  ])('knows whether a model reads images: %s', async (_l, extra, want) => {
    const rows = await mk(serve({ data: [{ id: 'm', name: 'M', ...extra }] }) as any).get([OR]);
    expect(rows.find((m) => m.id === 'm')?.supportsVision).toBe(want);
  });
});

describe('when the network is touched', () => {
  it('a local-only provider list costs no fetch at all, and its rows still come back', async () => {
    const f = serve();
    const cat = mk(f as any, { localModels: async () => [{ id: 'tiny-Q4_K_M', providerId: 'local', label: 'tiny-Q4_K_M' }] });
    expect(ids(await cat.get([LOCAL]))).toEqual(['tiny-Q4_K_M']);
    // A disabled OpenRouter beside a local provider is just as free.
    await cat.get([LOCAL, { ...OR, enabled: false, ready: false }]);
    expect(f).not.toHaveBeenCalled();
  });

  it('an enabled catalogue provider beside the local one DOES fetch — the gate is not over-broad', async () => {
    for (const p of [OR, ANTH]) {
      const f = serve();
      const rows = await mk(f as any).get([LOCAL, p]);
      expect(f).toHaveBeenCalled();
      expect(rows.some((m) => m.providerId === p.id)).toBe(true);
    }
  });

  it('an endpoint on this computer is asked for its own /models only; a cloud one also gets matched against the internet catalogue', async () => {
    const f = serve();
    expect(await mk(f as any).get([custom('http://localhost:11434/v1')])).toEqual([]);
    expect(calls(f)).toEqual(['http://localhost:11434/v1/models']);
    const g = serve();
    await mk(g as any).get([custom('https://api.example.com/v1')]);
    expect(orCalls(g).length + calls(g).filter((u: string) => u.includes('models.dev')).length).toBeGreaterThan(0);
  });

  it('cacheOnly never fetches and never reads the disk, even with nothing cached', async () => {
    const f = serve({}, {});
    // A cache file must be ignored too: reading it is a blocking read on a session-start path.
    fs.writeFileSync(path.join(dir, 'provider-catalog-cache.json'), JSON.stringify({ fetchedAt: Date.now(), openrouter: null,
      modelsdev: { x: { npm: '@ai-sdk/openai-compatible', api: 'https://api.example.com', models: { m: { name: 'M' } } } } }));
    expect(await new ModelCatalog(dir, f as any).get([custom('https://api.example.com/v1')], { cacheOnly: true })).toEqual([]);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('caching and going offline', () => {
  it('serves repeats from memory or disk without a new fetch, even after the cache file is deleted', async () => {
    const f = serve();
    const cat = new ModelCatalog(dir, f as any);
    await cat.get([OR]);
    const primed = f.mock.calls.length;
    await new ModelCatalog(dir, f as any).get([OR]);                         // a new instance: from disk, within the TTL
    fs.rmSync(path.join(dir, 'provider-catalog-cache.json'));
    expect((await cat.get([OR])).length).toBeGreaterThan(0);                 // the first instance: from its memo
    expect(f.mock.calls.length).toBe(primed);
  });

  it('a failed fetch falls back to the stale cache, and with no cache gives an empty list — never a throw', async () => {
    const f = serve();
    await new ModelCatalog(dir, f as any).get([OR]);
    f.mockRejectedValue(new Error('offline'));
    expect((await new ModelCatalog(dir, f as any, { ttlMs: -1 }).get([OR])).length).toBeGreaterThan(0);
    expect(await mk(f as any).get([OR])).toEqual([]);                        // nothing cached anywhere
  });

  it('a half-working refresh serves the good source now and retries BOTH on the next read', async () => {
    let mdUp = false;
    const f = vi.fn(async (url: string) => {
      if (url.includes('models.dev') && !mdUp) throw new Error('models.dev offline');
      return { ok: true, json: async () => url.includes('openrouter') ? OR_PAYLOAD : MD_PAYLOAD };
    });
    const cat = mk(f as any);
    const first = await cat.get([OR, ANTH]);
    expect(first.some((m) => m.providerId === 'openrouter')).toBe(true);
    expect(first.some((m) => m.providerId === 'anth1')).toBe(false);
    mdUp = true;
    const before = f.mock.calls.length;
    const second = await cat.get([OR, ANTH]);
    expect(f.mock.calls.length).toBe(before + 2);                            // the partial cache did not count as fresh
    expect(second.some((m) => m.providerId === 'anth1')).toBe(true);
  });
});

describe('context windows', () => {
  it('answers from the merged catalogue, and uses the current cloud preference without re-fetching', async () => {
    const f = serve({ data: [{ id: 'large', name: 'Large', context_length: 1048576 }] }, {});
    let preferences: ContextPreferences = { openrouter: 'standard', chatgpt: 'standard' };
    const providers: ProviderStatus[] = [P('my-router', 'openrouter'), CHATGPT];
    const planRow = { id: 'plan-model', providerId: 'chatgpt', label: 'Plan model', contextLength: 272000, maxContextLength: 872000 };
    const cat = mk(f as any, { chatgptModels: async () => [planRow], contextPreferences: () => preferences });
    const router = { providerId: 'my-router', modelId: 'large' };
    const plan = { providerId: 'chatgpt', modelId: 'plan-model' };
    const ask = async () => [await cat.contextLengthFor(router, providers), await cat.contextLengthFor(plan, providers)];
    expect(await ask()).toEqual([272000, 272000]);
    preferences = { openrouter: 'long', chatgpt: 'standard' };
    expect(await ask()).toEqual([1048576, 272000]);
    preferences = { openrouter: 'standard', chatgpt: 'long' };
    expect(await ask()).toEqual([272000, 872000]);
    expect(await cat.contextLengthFor({ providerId: 'my-router', modelId: 'unknown' }, providers)).toBeNull();
    expect(await cat.get(providers)).toEqual([{ id: 'large', providerId: 'my-router', label: 'Large', contextLength: 1048576 }, planRow]);
    expect(f).toHaveBeenCalledTimes(2);                                      // only the first discovery (OpenRouter + models.dev)
    expect(planRow.contextLength).toBe(272000);                              // the source's own row was never rewritten
  });

  it('caps cloud windows at 500k with no preference getter, but leaves a local model its real window', async () => {
    const cat = mk(serve({ data: [{ id: 'large', context_length: 2000000 }] }) as any, {
      localModels: async () => [{ id: 'local-model', label: 'Local model', providerId: 'local', contextLength: 2000000 }],
    });
    expect(await cat.contextLengthFor({ providerId: 'openrouter', modelId: 'large' }, [OR])).toBe(500000);
    expect(await cat.contextLengthFor({ providerId: 'local', modelId: 'local-model' }, [LOCAL])).toBe(2000000);
  });
});

describe('the local engine and ChatGPT plan sources', () => {
  const planRows = [
    { id: 'gpt-5.5', providerId: 'chatgpt', label: 'GPT-5.5', contextLength: 272000, supportsTools: true, supportsReasoning: true },
    { id: 'gpt-5.4-mini', providerId: 'chatgpt', label: 'GPT-5.4 Mini', contextLength: 272000, supportsTools: true },
  ];
  it('merges local rows for an enabled local provider, and a throwing source degrades to none', async () => {
    const rows = [{ id: 'tiny-Q4_K_M', providerId: 'local', label: 'tiny-Q4_K_M', contextLength: 8192 }];
    expect(await mk(serve() as any, { localModels: async () => rows }).get([LOCAL])).toEqual(rows);
    expect(await mk(serve() as any, { localModels: async () => { throw new Error('boom'); } }).get([LOCAL])).toEqual([]);
  });

  it('merges plan rows without prices, and a throwing, absent, disabled or BLOCKED plan contributes none', async () => {
    const cat = mk(serve() as any, { chatgptModels: async () => planRows });
    const rows = await cat.get([CHATGPT]);
    expect(rows).toEqual(planRows);
    expect(rows.every((m) => m.pricing === undefined)).toBe(true);           // not per-token: absent means absent, never $0
    expect(await cat.contextLengthFor({ providerId: 'chatgpt', modelId: 'gpt-5.5' }, [CHATGPT])).toBe(272000);
    // A blocked account keeps its cached list, but the picker must not offer unusable plan models.
    expect(await cat.get([{ ...CHATGPT, ready: false }])).toEqual([]);
    expect(await cat.get([{ ...CHATGPT, enabled: false }])).toEqual([]);
    expect(await mk(serve() as any).get([CHATGPT])).toEqual([]);
    expect(await mk(serve() as any, { chatgptModels: async () => { throw new Error('boom'); } }).get([CHATGPT])).toEqual([]);
  });
});

describe('custom endpoints', () => {
  it('are matched to a models.dev service by ADDRESS (case, slash and path ignored): models, prices and window come with it', async () => {
    const md = {
      inception: { npm: '@ai-sdk/openai-compatible', api: 'https://api.inceptionlabs.ai/v1/', models: { 'mercury-3': { name: 'Mercury 3', limit: { context: 1000000 }, tool_call: true, cost: { input: 0.1, output: 0.35, cache_read: 0.01 } } } },
      'gw-small': { npm: '@ai-sdk/openai-compatible', api: 'https://gw.example.com', models: { a: { name: 'A' } } },
      'gw-big': { npm: '@ai-sdk/openai-compatible', api: 'https://gw.example.com/v1', models: { a: { name: 'A' }, b: { name: 'B' } } },
      vendor: { npm: '@ai-sdk/anthropic', api: 'https://vendor.example.com', models: { x: { name: 'X' } } },
    };
    const get = (url: string) => mk(serve({ data: [] }, md) as any).get([custom(url)]);
    expect(await get('https://API.inceptionlabs.ai')).toEqual([expect.objectContaining({
      id: 'mercury-3', providerId: 'c1', contextLength: 1000000, supportsTools: true, pricing: { in: 0.1, out: 0.35, cacheRead: 0.01 } })]);
    expect(ids(await get('https://gw.example.com/')).sort()).toEqual(['a', 'b']);    // two entries on one address: more models wins
    expect(await get('https://vendor.example.com')).toEqual([]);                      // not OpenAI-compatible: never matched
    expect(await get('https://nobody.example.com/v1')).toEqual([]);
  });

  describe('that no service matches are asked for their own /models', () => {
    function rig(body: unknown, opts: { ok?: boolean; key?: string } = {}) {
      const seen: { url: string; auth?: string }[] = [];
      const f = vi.fn(async (url: string, init?: any) => {
        seen.push({ url, auth: init?.headers?.Authorization });
        if (url.includes('openrouter') || url.includes('models.dev')) return { ok: true, json: async () => ({}) };
        return { ok: opts.ok ?? true, json: async () => body };
      });
      return { f, seen, cat: mk(f as any, { endpointKey: async () => opts.key }) };
    }

    it('reads an OpenRouter-shaped list (with the saved key) or an id-only list, and sends no key when none is saved', async () => {
      const a = rig({ data: [{ id: 'm3', name: 'Mercury 3', context_length: 1000000, pricing: { prompt: '0.0000001', completion: '0.00000035' }, supported_parameters: ['tools'] }] }, { key: 'sk-' + '1' });
      expect(await a.cat.get([custom('https://unknown.example.com/v1/')])).toEqual([{ id: 'm3', providerId: 'c1', label: 'Mercury 3', contextLength: 1000000, supportsTools: true,
        pricing: { in: expect.closeTo(0.1, 10), out: expect.closeTo(0.35, 10) } }]);
      expect(a.seen.find((c) => c.url === 'https://unknown.example.com/v1/models')?.auth).toBe('Bearer sk-' + '1');
      const b = rig({ object: 'list', data: [{ id: 'kimi-k2.6', object: 'model' }] });
      expect(await b.cat.get([custom('https://ollama.example.com/v1')])).toEqual([{ id: 'kimi-k2.6', providerId: 'c1', label: 'kimi-k2.6' }]);
      expect(b.seen.find((c) => c.url.endsWith('/models'))?.auth).toBeUndefined();
    });

    it('a failing endpoint gives no rows and never throws; two callers at once ask once', async () => {
      expect(await rig(null, { ok: false }).cat.get([custom('https://down.example.com')])).toEqual([]);
      const { cat, seen } = rig({ data: [{ id: 'a' }] });
      await Promise.all([cat.get([custom('https://one.example.com')]), cat.get([custom('https://one.example.com')])]);
      expect(seen.filter((c) => c.url === 'https://one.example.com/models')).toHaveLength(1);
    });

    it('a failed re-ask keeps the previous list, but a new key is never served the old key\'s list', async () => {
      let up = true;
      const f = vi.fn(async (url: string) => url.endsWith('/models') ? { ok: up, json: async () => ({ data: [{ id: 'kept' }] }) } : { ok: true, json: async () => ({}) });
      const flaky = mk(f as any, { ttlMs: -1, endpointKey: async () => 'sk-' + '1' });
      await flaky.get([custom('https://flaky.example.com')]);
      up = false;
      expect(ids(await flaky.get([custom('https://flaky.example.com')]))).toEqual(['kept']);
      expect(f.mock.calls.filter(([u]) => u === 'https://flaky.example.com/models')).toHaveLength(2);

      let key = 'sk-' + 'old';
      const seen: string[] = [];
      const g = vi.fn(async (url: string, init?: any) => {
        if (!url.startsWith('https://k.example.com')) return { ok: true, json: async () => ({}) };
        seen.push(init?.headers?.Authorization);
        return { ok: true, json: async () => ({ data: [{ id: key }] }) };
      });
      const cat = mk(g as any, { endpointKey: async () => key });
      await cat.get([custom('https://k.example.com')]);
      key = 'sk-' + 'new';
      expect(ids(await cat.get([custom('https://k.example.com')]))).toEqual(['sk-' + 'new']);
      expect(seen).toEqual(['Bearer sk-' + 'old', 'Bearer sk-' + 'new']);
    });

    it('a session-start (cacheOnly) lookup never asks the endpoint, and sees its list once it has been asked', async () => {
      const { cat, seen } = rig({ data: [{ id: 'a' }] });
      expect(await cat.get([custom('https://quiet.example.com')], { cacheOnly: true })).toEqual([]);
      expect(seen).toHaveLength(0);
      await cat.get([custom('https://quiet.example.com')]);
      expect(ids(await cat.get([custom('https://quiet.example.com')], { cacheOnly: true }))).toEqual(['a']);
    });
  });
});

describe('Add provider search and "Check for new models"', () => {
  it('services() lists OpenAI-compatible, non-local services with models, sorted by name, largest window first, inventing nothing', async () => {
    const compat = (name: string, api: string, models: object) => ({ name, npm: '@ai-sdk/openai-compatible', api, models });
    const md = {
      zeta: compat('Zeta', 'https://zeta.example.com/v1/', { small: { name: 'Small', limit: { context: 8000 } }, big: { name: 'Big', limit: { context: 1000000 }, tool_call: false, cost: { input: 1, output: 2 } } }),
      alpha: compat('alpha', 'https://alpha.example.com', { a: { name: 'A' } }),
      lmstudio: compat('LMStudio', 'http://127.0.0.1:1234/v1', { l: { name: 'L' } }),
      empty: compat('Empty', 'https://empty.example.com', {}),
      other: { name: 'Other', npm: '@ai-sdk/anthropic', api: 'https://other.example.com', models: { o: { name: 'O' } } },
      'gw-small': compat('GW small', 'https://gw.example.com', { a: {} }),
      'gw-big': compat('GW big', 'https://gw.example.com/v1', { a: {}, b: {} }),
    };
    const services = await mk(serve({ data: [] }, md) as any).services();
    expect(services.map((s) => s.label)).toEqual(['alpha', 'GW big', 'Zeta']);
    const zeta = services.find((s) => s.id === 'zeta')!;
    expect(zeta).toMatchObject({ baseUrl: 'https://zeta.example.com/v1', modelCount: 2 });
    expect(zeta.models).toEqual([
      { id: 'big', label: 'Big', contextLength: 1000000, priceIn: 1, priceOut: 2, tools: false },
      { id: 'small', label: 'Small', contextLength: 8000 },
    ]);
    expect(await mk(vi.fn(async () => { throw new Error('offline'); }) as any).services()).toEqual([]);
  });

  it('refresh skips the 24-hour cache and reports what is new; an unreachable source is named and keeps its old list', async () => {
    let rows = [{ id: 'old' }];
    let down = false;
    const f = vi.fn(async (url: string) => {
      if (down && url.includes('openrouter')) throw new Error('offline');
      return { ok: true, json: async () => url.includes('openrouter') ? { data: rows } : {} };
    });
    const cat = mk(f as any);
    await cat.get([OR]);
    rows = [{ id: 'old' }, { id: 'inception/mercury-3' }];
    expect(await cat.refresh([OR])).toEqual({ added: 1, failed: [] });
    expect(ids(await cat.get([OR]))).toContain('inception/mercury-3');
    down = true;
    expect(await cat.refresh([OR])).toEqual({ added: 0, failed: [expect.stringMatching(/openrouter/i)] });
    expect(ids(await cat.get([OR]))).toContain('old');
  });

  it('two presses, or a read during a refresh, share one fetch', async () => {
    const f = serve({ data: [{ id: 'x' }] }, {});
    const cat = mk(f as any);
    await Promise.all([cat.refresh([OR]), cat.refresh([OR]), cat.get([OR])]);
    expect(orCalls(f)).toHaveLength(1);
  });

  it('names a custom endpoint that could not be reached, and asks the ChatGPT plan to refresh even if that throws', async () => {
    const f = vi.fn(async (url: string) => ({ ok: !url.startsWith('https://home.example.com'), json: async () => ({}) }));
    expect(await mk(f as any).refresh([custom('https://home.example.com/v1')]))
      .toEqual({ added: 0, failed: ['c1'] });
    const refreshChatgpt = vi.fn(async () => { throw new Error('nope'); });
    await expect(mk(serve() as any, { refreshChatgpt }).refresh([OR])).resolves.toMatchObject({ failed: [] });
    expect(refreshChatgpt).toHaveBeenCalled();
  });

  it('cachedCounts reads only memory: counts what was fetched, knows nothing before, and never touches disk or network', async () => {
    fs.writeFileSync(path.join(dir, 'provider-catalog-cache.json'), JSON.stringify({ fetchedAt: Date.now(), openrouter: null, modelsdev: { anthropic: { models: { c: {} } } } }));
    const f = serve({ data: [{ id: 'x' }, { id: 'y' }] }, { anthropic: { models: { c: { name: 'C' } } } }, () => ({ data: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }));
    const cat = mk(f as any);
    const local = custom('http://localhost:11434/v1');
    // Nothing in memory: unknown — even though a cache file sits on disk in this same folder.
    expect(new ModelCatalog(dir, f as any).cachedCounts([ANTH]).size).toBe(0);
    expect(cat.cachedCounts([ANTH]).size).toBe(0);
    await cat.get([OR, ANTH, local]);
    f.mockClear();
    const counts = cat.cachedCounts([OR, ANTH, local]);
    expect(counts.get('openrouter')).toEqual({ count: 2, source: 'catalog' });
    expect(counts.get('anth1')).toEqual({ count: 1, source: 'catalog' });
    expect(counts.get('c1')).toEqual({ count: 3, source: 'endpoint' });
    expect(f).not.toHaveBeenCalled();
  });
});

describe('rows that cannot hold a chat, and pictures', () => {
  it('leaves embedding, speech, picture, music and live models out of the menu', () => {
    const row = (input: string[], output: string[]) => ({ modalities: { input, output } });
    const rows = (ModelCatalog as any).prototype.modelsdevModels.call({}, { openai: { models: {
      'gpt-5.6': row(['text', 'image', 'pdf'], ['text']),
      'no-modalities-listed': {},
      'text-embedding-3-small': row(['text'], ['text']),
      'tts-pro': row(['text'], ['audio']),
      'gpt-image-2': row(['text', 'image'], ['image']),
      'nano-banana': row(['text', 'image'], ['text', 'image']),
      'lyria-3': row(['text'], ['audio', 'text']),
      'veo-4': row(['text'], ['video']),
      'whisper-9': row(['audio'], ['text']),
      'old-model': { status: 'deprecated', ...row(['text'], ['text']) },
    } } }, 'openai', 'openai');
    expect(ids(rows)).toEqual(['gpt-5.6', 'no-modalities-listed', 'old-model']);
  });

  it("says which of a matched service's models can see pictures, so a session start (cacheOnly) can attach one", async () => {
    const md = { m: { npm: '@ai-sdk/openai-compatible', api: 'https://api.moonshot.example/v1', models: {
      eyes: { modalities: { input: ['text', 'image'], output: ['text'] } },
      blind: { modalities: { input: ['text'], output: ['text'] } },
      silent: {},
    } } };
    const cat = mk(serve({ data: [] }, md));
    const providers = [custom('https://api.moonshot.example/v1')];
    await cat.get(providers); // the model menu read it before any chat started
    const rows = await cat.get(providers, { cacheOnly: true });
    expect(rows.map((r) => [r.id, r.supportsVision])).toEqual([['eyes', true], ['blind', false], ['silent', undefined]]);
  });

  it('after a failed ask, a passing Test or re-save asks a custom endpoint again without sitting out the wait', async () => {
    let up = false;
    const fetchImpl = vi.fn(async (url: string) => ({ ok: url.endsWith('/models') ? up : true, json: async () => (url.endsWith('/models') ? { data: [{ id: 'now-up' }] } : {}) }));
    const cat = mk(fetchImpl);
    const p = [custom('http://localhost:11434/v1')];
    expect(await cat.get(p)).toEqual([]);
    up = true;
    expect(await cat.get(p)).toEqual([]); // still waiting
    cat.retryEndpoint('c1');
    expect(ids(await cat.get(p))).toEqual(['now-up']);
  });
});

describe('the model picker does not wait for the network when it has a saved list', () => {
  const ok = (body: unknown) => ({ ok: true, json: async () => body });
  const hang = () => new Promise<never>(() => {});
  const at = (id: string) => custom(`https://${id}.example.com/v1`, id);

  it('serves an expired list at once and replaces it in the background', async () => {
    const cache = fs.mkdtempSync(path.join(dir, 'swr-'));
    await new ModelCatalog(cache, serve() as any).get([OR]);
    const f = vi.fn(hang);
    const rows = await new ModelCatalog(cache, f as any, { ttlMs: -1 }).get([OR]);
    expect(rows).toHaveLength(1);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("serves a custom service's last list at once while asking again", async () => {
    let answer = true;
    const f = vi.fn((url: string) => !url.includes('example.com') ? Promise.resolve(ok({})) : answer ? Promise.resolve(ok({ data: [{ id: 'a' }] })) : hang());
    const cat = mk(f, { ttlMs: -1 });
    await cat.get([at('one')]);
    answer = false;
    expect(ids(await cat.get([at('one')]))).toEqual(['a']);
  });

  it('does not ask a service that just failed again on the next open, but a refresh does', async () => {
    const f = vi.fn(async (url: string) => url.includes('example.com') ? { ok: false, json: async () => ({}) } : ok({}));
    const asks = () => calls(f).filter((u: string) => u.includes('example.com')).length;
    const cat = mk(f);
    await cat.get([at('down')]);
    await cat.get([at('down')]);
    expect(asks()).toBe(1);
    await cat.refresh([at('down')]);
    expect(asks()).toBe(2);
  });

  it('asks several services at the same time', async () => {
    const f = vi.fn((url: string) => url.includes('example.com') ? hang() : Promise.resolve(ok({})));
    void mk(f).get([at('one'), at('two')]);
    await vi.waitFor(() => expect(calls(f).filter((u: string) => u.includes('example.com'))).toHaveLength(2));
  });
});
