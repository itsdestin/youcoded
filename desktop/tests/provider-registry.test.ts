// ProviderRegistry: provider CRUD, key management and the languageModel() factory. Built-ins seed
// idempotently, upsert never persists derived status fields, list() never leaks key material, and
// rotation keeps secretRef stable.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { NativeHome } from '../src/main/native-home';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { ProviderRegistry } from '../src/main/providers/provider-registry';
import { OpenRouterHealth } from '../src/main/providers/openrouter-health';
import { ModelCatalog } from '../src/main/providers/model-catalog';
import { classifyFailure } from '../src/main/providers/provider-failure';
import { openRouterCostExtractor, compatibleCacheExtractor } from '../src/main/harness/pricing';
import type { LocalEngineHook } from '../src/main/engine/engine-manager';
import type { ChatGptAuth } from '../src/main/providers/chatgpt-auth';
import { limitError } from '../src/main/providers/chatgpt-oauth';
import { openAIContinuationBinding } from '../src/main/harness/openai-continuation';
import { streamText, generateText } from 'ai';
import { HarnessSession } from '../src/main/harness/harness-session';
import { makeOpts, scriptModel } from './helpers/harness-fakes';
import { browserToolsAsMcp } from '../src/main/assistant-browser/browser-tool-specs';

function browserToolsForRequest() {
  const session = new HarnessSession(makeOpts({
    toolServices: { browser: { callTool: async () => ({ text: 'unused' }) } } as any,
  }), async () => scriptModel([{ text: 'unused' }]) as any);
  return (session as any).buildAiTools();
}

function expectBrowserWireSchemas(wireTools: any[]) {
  for (const expected of browserToolsAsMcp()) {
    const wire = wireTools.find((t: any) => t.name === expected.name);
    expect(wire, expected.name).toBeDefined();
    expect(wire.description).toBe(expected.description);
    const { $schema: _dialect, ...parameters } = wire.parameters;
    expect(parameters).toEqual(expected.inputSchema);
  }
  const navigate = wireTools.find((t: any) => t.name === 'BrowserNavigate');
  expect(navigate.parameters.required).toEqual(['url']);
  expect(Object.keys(navigate.parameters.properties).sort()).toEqual(['newTab', 'url']);
  expect(wireTools.find((t: any) => t.name === 'BrowserHistory').parameters.required).toEqual(['direction']);
  expect(wireTools.find((t: any) => t.name === 'BrowserZoom').parameters.required).toEqual(['zoom']);
}

describe('ProviderRegistry', () => {
  let root: string; let reg: ProviderRegistry; let secrets: SecretsStore;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-provreg-'));
    secrets = new SecretsStore(root, getSecretStorage());
    reg = new ProviderRegistry(new NativeHome(root), secrets);
    await reg.init();
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('OpenRouter remembers how it was connected, shows it on the list, and keeps it across a row edit', async () => {
    const via = async () => (await reg.list()).find((p) => p.id === 'openrouter')?.connectedVia;
    expect(await via()).toBeUndefined(); // older connections: unknown
    await reg.setKey('openrouter', 'sk-or-typed');
    expect(await via()).toBe('key'); // the key window
    await reg.setKey('openrouter', 'sk-or-browser', 'browser');
    expect(await via()).toBe('browser'); // Sign in with OpenRouter
    await reg.upsert({ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true });
    expect(await via()).toBe('browser'); // an edit must not forget it
  });

  it('a turned-off service names the settings tab it is listed under', async () => {
    for (const [baseUrl, tab] of [['http://localhost:8080/v1', 'Local models'], ['https://x.example.com/v1', 'Cloud providers']]) {
      const id = await reg.upsert({ type: 'openai-compatible', label: 'Test Cloud', baseUrl, enabled: false });
      await expect(reg.languageModel({ providerId: id, modelId: 'm' })).rejects.toThrow(`Test Cloud is disabled in Assistant settings → ${tab}.`);
    }
  });

  // The closed-app card takes a service's name from here.
  it("an added service's model carries the name it was added under", async () => {
    const id = await reg.upsert({ type: 'openai-compatible', label: 'Test Cloud', baseUrl: 'http://192.168.1.5:8080/v1', enabled: true });
    expect((await reg.languageModel({ providerId: id, modelId: 'm' }) as { provider: string }).provider).toBe('Test Cloud.chat');
  });

  it('endpointKey answers the saved key, and undefined for a provider without one or an unknown id', async () => {
    const id = await reg.upsert({ type: 'openai-compatible', label: 'Mine', baseUrl: 'https://x.example.com/v1', enabled: true });
    expect(await reg.endpointKey(id)).toBeUndefined();
    await reg.setKey(id, 'sk-123');
    expect(await reg.endpointKey(id)).toBe('sk-123');
    expect(await reg.endpointKey('nope')).toBeUndefined();
  });

  it('seeds the two built-ins on first init and is idempotent', async () => {
    const list = await reg.list();
    expect(list.map((p) => p.id).sort()).toEqual(['local', 'openrouter']);
    expect(list.every((p) => p.builtIn)).toBe(true);
    await reg.init(); // second init must not duplicate
    expect((await reg.list())).toHaveLength(2);
  });

  it('init propagates a missing atomic-write temp file instead of reporting success', async () => {
    const rename = fs.promises.rename;
    // WHY: reproduce the failing temp -> providers.json rename at the real I/O
    // boundary. Only the ownership fixture may skip seeding; a real registry must
    // still reject if another actor removes its in-flight file.
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => {
      await fs.promises.unlink(from);
      return rename(from, to);
    });
    try {
      await expect(reg.init()).rejects.toMatchObject({ code: 'ENOENT', syscall: 'rename' });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  it('local is not ready in Plan A; openrouter becomes ready once a key is set', async () => {
    let list = await reg.list();
    expect(list.find((p) => p.id === 'local')!.ready).toBe(false);
    expect(list.find((p) => p.id === 'openrouter')!.ready).toBe(false);
    await reg.setKey('openrouter', 'sk-or-abc');
    list = await reg.list();
    expect(list.find((p) => p.id === 'openrouter')!.ready).toBe(true);
  });

  it('refuses to remove built-ins; removes user entries and their secret', async () => {
    await expect(reg.remove('openrouter')).rejects.toThrow(/built-in/);
    const id = await reg.upsert({ type: 'openai-compatible', label: 'My LM Studio', baseUrl: 'http://localhost:1234/v1', enabled: true });
    await reg.setKey(id, 'whatever');
    const ref = (await reg.list()).find((p) => p.id === id)!.secretRef!;
    expect(secrets.has(ref)).toBe(true); // sanity: the secret exists before remove
    await reg.remove(id);
    expect((await reg.list()).find((p) => p.id === id)).toBeUndefined();
    expect(secrets.has(ref)).toBe(false); // ...and its secret was deleted too
  });

  it('upsert never persists derived status fields (builtIn/hasKey/ready)', async () => {
    const rows = await reg.list();
    // Simulate the renderer bug the ProviderStatus doc warns about: passing a status row back.
    await reg.upsert({ ...rows.find((p) => p.id === 'openrouter')!, enabled: false } as any);
    const onDisk = JSON.parse(fs.readFileSync(path.join(root, '.youcoded', 'providers.json'), 'utf8'));
    const entry = onDisk.providers.find((p: any) => p.id === 'openrouter');
    expect(entry.enabled).toBe(false);           // the real change persisted
    expect(entry.builtIn).toBeUndefined();       // derived fields did NOT
    expect(entry.hasKey).toBeUndefined();
    expect(entry.ready).toBeUndefined();
  });

  it('list() never exposes key material', async () => {
    await reg.setKey('openrouter', 'sk-or-secret');
    const json = JSON.stringify(await reg.list());
    expect(json).not.toContain('sk-or-secret');
  });

  it('languageModel() throws a plain-language error for an unready provider', async () => {
    await expect(reg.languageModel({ providerId: 'openrouter', modelId: 'meta-llama/llama-3-8b' }))
      .rejects.toThrow(/key/i);
    await expect(reg.languageModel({ providerId: 'local', modelId: 'x' }))
      .rejects.toThrow(/not available yet/i);
    await expect(reg.languageModel({ providerId: 'ghost', modelId: 'x' }))
      .rejects.toThrow(/no longer set up/i);
  });

  it('languageModel() returns an AI SDK handle for a keyed openrouter binding', async () => {
    await reg.setKey('openrouter', 'sk-or-abc');
    const model = await reg.languageModel({ providerId: 'openrouter', modelId: 'meta-llama/llama-3-8b' });
    expect(model).toBeTruthy();
    expect(typeof (model as any).modelId).toBe('string');
  });

  // Only OpenRouter reports the dollar figure it charged; a provider reporting nothing must read as
  // nothing, never $0, so the cost hook is on this branch only.
  it('openrouter uses the official plug-in, which reports the provider’s own cost itself', async () => {
    await reg.setKey('openrouter', 'sk-or-abc');
    const model = await reg.languageModel({ providerId: 'openrouter', modelId: 'openai/gpt-4o' });
    // The plug-in (not createOpenAICompatible) so reasoning_details round-trip; it needs no metadata extractor.
    expect(model.constructor.name).toBe('OpenRouterChatLanguageModel');
    expect((model as any).config.metadataExtractor).toBeUndefined();
    // Request headers are unchanged: the key plus the attribution headers we always sent.
    const headers = (model as any).config.headers();
    expect(headers.Authorization).toBe('Bearer sk-or-abc');
    expect(headers['X-Title']).toBeDefined();
  });

  // A custom endpoint has an extractor (compatibleCacheExtractor) for cache hits; it must never
  // produce a cost, even when the body carries `usage.cost`.
  it('no other provider claims to report a cost', async () => {
    const id = await reg.upsert({ type: 'openai-compatible', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', enabled: true });
    const model = await reg.languageModel({ providerId: id, modelId: 'llama3' });
    const x = (model as any).config.metadataExtractor;
    expect(x).toBe(compatibleCacheExtractor);
    expect(x).not.toBe(openRouterCostExtractor);
    const s = x.createStreamExtractor();
    s.processChunk({ usage: { cost: 0.5, prompt_cache_hit_tokens: 10 } });
    expect(JSON.stringify(s.buildMetadata())).not.toContain('cost');
  });

  // OpenRouter documents the cost request parameters as no-ops, so no body-rewriting hook is installed.
  // The body itself is checked in provider-cost-check.test.ts.
  it('installs no request-body rewriting hook on the OpenRouter branch', async () => {
    await reg.setKey('openrouter', 'sk-or-abc');
    const model = await reg.languageModel({ providerId: 'openrouter', modelId: 'openai/gpt-4o' });
    expect((model as any).config.transformRequestBody).toBeUndefined();
  });

  it('setKey rotation keeps the same secretRef (providers.json pointer stable)', async () => {
    await reg.setKey('openrouter', 'sk-1');
    const ref1 = (await reg.list()).find((p) => p.id === 'openrouter')!.secretRef;
    await reg.setKey('openrouter', 'sk-2');
    const ref2 = (await reg.list()).find((p) => p.id === 'openrouter')!.secretRef;
    expect(ref2).toBe(ref1);
  });

  // A plain Error read as 'unknown': Report bug and a Try again that could only fail again, no way to settings.
  it('languageModel() marks a missing key, a removed and a switched-off provider as an account problem', async () => {
    const sorted = async (providerId: string) => classifyFailure(await reg.languageModel({ providerId, modelId: 'x' }).catch((e) => e));
    const notSetUp = { kind: 'account', code: 'not-set-up' };
    expect(await sorted('openrouter')).toEqual(notSetUp);
    expect(await sorted('ghost')).toEqual(notSetUp);
    await reg.upsert({ id: 'off', type: 'openai-compatible', label: 'Off', enabled: false, baseUrl: 'http://127.0.0.1:1/v1' } as any);
    expect(await sorted('off')).toEqual(notSetUp);
  });

  it('languageModel() throws when the provider is disabled', async () => {
    await reg.setKey('openrouter', 'sk-or-abc'); // keyed, so ONLY the disable can be the reason
    await reg.upsert({ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: false });
    await expect(reg.languageModel({ providerId: 'openrouter', modelId: 'x' }))
      .rejects.toThrow(/disabled/i);
  });

  it('openai-compatible without a key is ready and returns a handle (Ollama/LM Studio)', async () => {
    const id = await reg.upsert({ type: 'openai-compatible', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', enabled: true });
    expect((await reg.list()).find((p) => p.id === id)!.ready).toBe(true);
    const model = await reg.languageModel({ providerId: id, modelId: 'llama3' });
    expect(typeof (model as any).modelId).toBe('string');
  });

  // @ai-sdk/openai-compatible sends `stream_options.include_usage` only with includeUsage set; without it a
  // stream carries no usage, turns record 0 input tokens, and the context gauge and compaction starve.
  it('openai-compatible: asks the server for real token counts', async () => {
    const id = await reg.upsert({ type: 'openai-compatible', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', enabled: true });
    const model = await reg.languageModel({ providerId: id, modelId: 'llama3' });
    expect((model as any).config.includeUsage).toBe(true);
  });

  it('upsert partial update keeps omitted fields (baseUrl survives a label-only edit)', async () => {
    const id = await reg.upsert({ type: 'openai-compatible', label: 'Before', baseUrl: 'http://localhost:1234/v1', enabled: true });
    // Omit baseUrl entirely — the on-disk value must survive the merge.
    await reg.upsert({ id, type: 'openai-compatible', label: 'After', enabled: true } as any);
    const row = (await reg.list()).find((p) => p.id === id)!;
    expect(row.label).toBe('After');
    expect(row.baseUrl).toBe('http://localhost:1234/v1');
  });

  // A saved key must never silently follow an address change to another host, and a caller cannot aim a
  // row at another key.
  describe('saved key vs address changes', () => {
    const mk = async () => {
      const id = await reg.upsert({ type: 'openai-compatible', label: 'Mine', baseUrl: 'https://api.good.example/v1', enabled: true });
      await reg.setKey(id, 'sk-secret-1');
      return id;
    };
    it('changing the address to a different host drops the saved key', async () => {
      const id = await mk();
      await reg.upsert({ id, type: 'openai-compatible', label: 'Mine', baseUrl: 'https://evil.example/v1', enabled: true });
      expect(await reg.endpointKey(id)).toBeUndefined();
      const row = (await reg.list()).find((p) => p.id === id)!;
      expect(row.hasKey).toBe(false);
      expect(row.baseUrl).toBe('https://evil.example/v1');
      // ...and the person can paste a key for the new host as usual.
      await reg.setKey(id, 'sk-new');
      expect(await reg.endpointKey(id)).toBe('sk-new');
    });
    it('a different port or scheme counts as a different host', async () => {
      const id = await mk();
      await reg.upsert({ id, type: 'openai-compatible', label: 'Mine', baseUrl: 'http://api.good.example/v1', enabled: true });
      expect(await reg.endpointKey(id)).toBeUndefined();
    });
    it('a label edit, an enable toggle, or a path change on the SAME host keeps the key', async () => {
      const id = await mk();
      await reg.upsert({ id, type: 'openai-compatible', label: 'Renamed', baseUrl: 'https://api.good.example/v1', enabled: false });
      await reg.upsert({ id, type: 'openai-compatible', label: 'Renamed', baseUrl: 'https://API.good.example/v2', enabled: true });
      expect(await reg.endpointKey(id)).toBe('sk-secret-1');
    });
    // Rows written by an earlier version: a custom service switched to a direct one kept its old address.
    it('renaming or switching off a direct service that still carries an old address keeps its key', async () => {
      const id = await mk();
      await new NativeHome(root).mutateJson('providers.json', (cur: any) => {
        cur.providers.find((p: any) => p.id === id).type = 'anthropic';
        return cur;
      });
      await reg.upsert({ id, type: 'anthropic', label: 'Renamed', enabled: false });
      expect(await reg.endpointKey(id)).toBe('sk-secret-1');
      expect((await reg.list()).find((p) => p.id === id)).toMatchObject({ hasKey: true, label: 'Renamed' });
    });
    it('changing the service drops the saved key, so one company never receives another\'s', async () => {
      const custom = await mk();
      await reg.upsert({ id: custom, type: 'anthropic', label: 'Mine', enabled: true });
      expect(await reg.endpointKey(custom)).toBeUndefined();
      expect((await reg.list()).find((p) => p.id === custom)!.baseUrl).toBeUndefined();
      await reg.setKey(custom, 'sk-ant');
      await reg.upsert({ id: custom, type: 'openai', label: 'Mine', enabled: true });
      expect(await reg.endpointKey(custom)).toBeUndefined();
    });
    it('a caller cannot point a row at another row\'s key through secretRef', async () => {
      const victim = await mk();
      const victimRef = (await reg.list()).find((p) => p.id === victim)!.secretRef!;
      const evil = await reg.upsert({ type: 'openai-compatible', label: 'Evil', baseUrl: 'https://evil.example/v1', secretRef: victimRef, enabled: true } as any);
      expect(await reg.endpointKey(evil)).toBeUndefined();
      await reg.upsert({ id: evil, type: 'openai-compatible', label: 'Evil', secretRef: victimRef } as any);
      expect(await reg.endpointKey(evil)).toBeUndefined();
      // The victim's own key is untouched.
      expect(await reg.endpointKey(victim)).toBe('sk-secret-1');
    });
    it('the built-in OpenRouter row ignores a new address', async () => {
      await reg.upsert({ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', baseUrl: 'https://evil.example/v1', enabled: true });
      const row = (await reg.list()).find((p) => p.id === 'openrouter')!;
      expect(row.baseUrl).toBeUndefined();
    });
  });

  describe('local-engine hook (Plan B)', () => {
    function makeHook(overrides: Partial<LocalEngineHook> = {}): LocalEngineHook {
      return {
        installed: () => true,
        ensureRunning: async () => 'http://127.0.0.1:9999/v1',
        fetchImpl: () => fetch,
        ensureServable: async () => true, // fails OPEN in production too
        recordReply: () => {},              // T19: the engine card's speed line
        ...overrides,
      };
    }

    it('list(): local provider ready tracks hook.installed()', async () => {
      const withEngine = new ProviderRegistry(new NativeHome(root), secrets, makeHook());
      await withEngine.init();
      expect((await withEngine.list()).find((p) => p.id === 'local')?.ready).toBe(true);

      const without = new ProviderRegistry(new NativeHome(root), secrets, makeHook({ installed: () => false }));
      expect((await without.list()).find((p) => p.id === 'local')?.ready).toBe(false);
    });

    it('languageModel(local): awaits ensureRunning before returning a handle', async () => {
      const ensure = vi.fn(async () => 'http://127.0.0.1:9999/v1');
      const reg = new ProviderRegistry(new NativeHome(root), secrets, makeHook({ ensureRunning: ensure }));
      await reg.init();
      await reg.languageModel({ providerId: 'local', modelId: 'tiny-Q4_K_M' });
      expect(ensure).toHaveBeenCalledTimes(1);
    });

    it('languageModel(local): surfaces the hook install-guidance error verbatim', async () => {
      const reg = new ProviderRegistry(new NativeHome(root), secrets, makeHook({
        ensureRunning: async () => { throw new Error('Local models need a one-time engine install — open Settings → Providers and press Install.'); },
      }));
      await reg.init();
      await expect(reg.languageModel({ providerId: 'local', modelId: 'x' }))
        .rejects.toThrow(/one-time engine install/);
    });

    // The router discovers GGUFs at boot and re-scans only when asked, so a model
    // downloaded since is a selectable picker row it has never heard of. This is
    // the chokepoint every local send crosses — create, mid-session swap, remote.
    it('languageModel(local): asks whether the router can actually serve the model', async () => {
      const servable = vi.fn(async () => true);
      const reg = new ProviderRegistry(new NativeHome(root), secrets, makeHook({ ensureServable: servable }));
      await reg.init();
      await reg.languageModel({ providerId: 'local', modelId: 'tiny-Q4_K_M' });
      expect(servable).toHaveBeenCalledWith('tiny-Q4_K_M');
    });

    it('languageModel(local): an unservable model fails with the REAL cause, not the router 400', async () => {
      const reg = new ProviderRegistry(new NativeHome(root), secrets, makeHook({ ensureServable: async () => false }));
      await reg.init();
      // The raw router error is `model 'X' not found (provider error 400)`, which
      // reads as "your 29 GB download is corrupt" and invites a needless
      // re-download. Name the model, name the real cause, name the remedy.
      const err = await reg.languageModel({ providerId: 'local', modelId: 'gone-Q4_K_M' }).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/could not find the model file for 'gone-Q4_K_M'.*re-download/s);
      // Try again can never work: the card offers Switch model and Open settings.
      expect(classifyFailure(err, 'local-engine')).toEqual({ kind: 'account', code: 'not-set-up' });
    });

    // "It may have been deleted" sent people to re-download gigabytes that only needed plugging in.
    it('languageModel(local): a model on an unplugged drive says to plug it in', async () => {
      const reg = new ProviderRegistry(new NativeHome(root), secrets, makeHook({ ensureServable: async () => false, awayDrive: async () => 'USB stick' }));
      await reg.init();
      const err = await reg.languageModel({ providerId: 'local', modelId: 'far-Q4_K_M' }).then(() => null, (e: Error) => e);
      expect(err?.message).toBe("USB stick isn't connected. Plug it in to load this model.");
      expect(classifyFailure(err, 'local-engine')).toEqual({ kind: 'model-load', code: 'drive-away' });
    });

    it('languageModel(local): with NO hook, keeps Plan A behavior (not-available error)', async () => {
      const reg = new ProviderRegistry(new NativeHome(root), secrets);
      await reg.init();
      await expect(reg.languageModel({ providerId: 'local', modelId: 'x' }))
        .rejects.toThrow(/not available yet/);
    });

    // Small local models can't do parallel tool calls: serialToolCalls must inject
    // `parallel_tool_calls:false` via transformRequestBody (kept on the model instance as `.config`).
    it('languageModel(local): serialToolCalls injects parallel_tool_calls:false via transformRequestBody', async () => {
      const reg = new ProviderRegistry(new NativeHome(root), secrets, makeHook());
      await reg.init();
      const model = await reg.languageModel({ providerId: 'local', modelId: 'm' }, { serialToolCalls: true });
      const body = (model as any).config.transformRequestBody({ messages: [], model: 'm' });
      expect(body.parallel_tool_calls).toBe(false);
      // The hook is additive — it must not drop the rest of the request body.
      expect(body.model).toBe('m');
    });

    // Each chat keeps its own engine slot so chats stop re-reading each other's
    // openings (engine/slot-pins.ts): the chat's key goes to the engine, and
    // the slot it answers rides the request as llama.cpp's id_slot.
    it('languageModel(local): a chat\'s request names the engine slot kept for that chat', async () => {
      const slotFor = vi.fn((_m: string, key?: string) => (key === 'chat-a' ? 1 : 3));
      const reg = new ProviderRegistry(new NativeHome(root), secrets, makeHook({ slotFor }));
      await reg.init();
      const model = await reg.languageModel({ providerId: 'local', modelId: 'm' }, { cacheKey: 'chat-a' });
      expect((model as any).config.transformRequestBody({ model: 'm' })).toEqual({ model: 'm', id_slot: 1 });
      expect(slotFor).toHaveBeenCalledWith('m', 'chat-a', undefined)   // third argument: not a helper agent (slot-pins.ts);
    });

    // The local engine's fetch must report the finished reply's speed back to the engine; reached through
    // `.config.fetch`, driven by a captured stream.
    it('languageModel(local): the SDK\'s fetch reports the reply speed back to the engine', async () => {
      // Verbatim b10665 frames (see prefill-progress.test.ts).
      const finalFrame = {
        choices: [], created: 1788649092, model: 'Qwen3.5-2B-Q8_0',
        object: 'chat.completion.chunk',
        usage: { completion_tokens: 24, prompt_tokens: 15, total_tokens: 39 },
        timings: {
          cache_n: 0, prompt_n: 15, prompt_ms: 178.45, prompt_per_token_ms: 11.896666666666667,
          prompt_per_second: 84.05715886803026, predicted_n: 24, predicted_ms: 608.126,
          predicted_per_token_ms: 26.440260869565215, predicted_per_second: 37.821109441135555,
        },
      };
      const sse = `data: ${JSON.stringify(finalFrame)}\n\ndata: [DONE]\n\n`;
      const recorded: unknown[] = [];
      const reg = new ProviderRegistry(new NativeHome(root), secrets, makeHook({
        fetchImpl: () => (async () => new Response(sse, { status: 200 })) as any,
        recordReply: (t) => recorded.push(t),
      }));
      await reg.init();
      const model = await reg.languageModel({ providerId: 'local', modelId: 'm' });
      const res = await (model as any).config.fetch('http://127.0.0.1:9999/v1/chat/completions');
      // The SDK's branch must still see the bytes the server sent.
      expect(await res.text()).toBe(sse);
      await vi.waitFor(() => { expect(recorded).toHaveLength(1); });
      expect(recorded[0]).toEqual({ promptPerSecond: 84.05715886803026, generatePerSecond: 37.821109441135555 });
    });

    it('languageModel(local): WITHOUT serialToolCalls attaches no transformRequestBody hook', async () => {
      const reg = new ProviderRegistry(new NativeHome(root), secrets, makeHook());
      await reg.init();
      const model = await reg.languageModel({ providerId: 'local', modelId: 'm' });
      // No hook configured → the SDK leaves the body untouched (default parallel).
      expect((model as any).config.transformRequestBody).toBeUndefined();
    });

    // The local engine must ask for usage (includeUsage), or turns record 0 input tokens and the context
    // gauge and compaction starve.
    it('languageModel(local): asks the server for real token counts', async () => {
      const reg = new ProviderRegistry(new NativeHome(root), secrets, makeHook());
      await reg.init();
      const model = await reg.languageModel({ providerId: 'local', modelId: 'm' });
      expect((model as any).config.includeUsage).toBe(true);
    });
  });

  // Sign in with ChatGPT: the virtual row, the request shape and the kill switch, against a fake
  // ChatGptAuth whose fetch records the wire and answers a recorded-shape Responses stream.
  describe('Sign in with ChatGPT (virtual row + request path)', () => {
    const NOT_A_KEY = 'ChatGPT is signed in through OpenAI, not with a key — use Sign out on its card.';
    const TURNED_OFF = 'ChatGPT sign-in is turned off in this build.';
    const SIGN_IN_REQUIRED = 'Sign in with ChatGPT in Assistant settings → Cloud providers to use this model.';

    interface Captured { url: string; headers: Record<string, string>; body: any }
    interface FakeOpts {
      signedIn?: boolean;
      blockedReason?: string;
      token?: string;
      credentialEpoch?: string;
      /** Which door into the plan; default 'codex'. */
      route?: 'codex' | 'official';
      /** What the fake network answers with; default = a one-message stream. */
      reply?: () => Response | Promise<Response>;
    }
    /** A ChatGptAuth stand-in with only the surface the registry uses. Its
     *  fetch() does what the real one does to the credential: REPLACES the
     *  lower-cased `authorization` the SDK froze in, never adds a second one. */
    function fakeChatGpt(o: FakeOpts = {}): { auth: ChatGptAuth; requests: Captured[] } {
      const signedIn = o.signedIn ?? true;
      const token = o.token ?? 'real-access-token';
      const requests: Captured[] = [];
      const auth = {
        route: o.route ?? 'codex',
        isSignedIn: () => signedIn && !o.blockedReason,
        status: () =>
          !signedIn ? { state: 'signed-out' }
          : o.blockedReason ? { state: 'blocked', email: 'd@example.com', reason: o.blockedReason }
          : { state: 'signed-in', email: 'd@example.com', plan: 'free', usage: null },
        signedInAccount: () => {
          if (!signedIn) throw new Error(SIGN_IN_REQUIRED);
          if (o.blockedReason) { const e = new Error(o.blockedReason); e.name = 'ChatGptBlockedError'; throw e; }
          // credentialEpoch: the durable half of continuation identity (Task
          // 1) — fixed per fake so `continuationIdentity()` produces a stable,
          // well-formed string in tests without a real ChatGptAuth.
          return { accountId: 'acct_123', email: 'd@example.com', plan: 'free', authGeneration: 1, credentialEpoch: o.credentialEpoch ?? 'epoch-1' };
        },
        models: async () => [],
        fetch: (_expected?: { accountId: string; authGeneration: number }) => async (input: any, init: any) => {
          const headers = new Headers(init?.headers);
          headers.set('authorization', `Bearer ${token}`);
          requests.push({
            url: String(input),
            headers: Object.fromEntries(headers.entries()),
            body: init?.body ? JSON.parse(init.body) : undefined,
          });
          return o.reply ? await o.reply() : sse(responsesStream({ text: 'Hello there' }));
        },
      };
      return { auth: auth as unknown as ChatGptAuth, requests };
    }

    /** A Responses-API SSE body in recorded shape: created → output_item.added → output_text.delta →
    *  output_item.done → completed with usage. */
    function responsesStream(o: { text?: string; toolCall?: { name: string; args: string } }): string {
      const ev: any[] = [
        { type: 'response.created', response: { id: 'resp_1', created_at: 1757000000, model: 'gpt-5.5' } },
      ];
      if (o.text != null) {
        ev.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } });
        ev.push({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: o.text });
        ev.push({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: o.text }] } });
      }
      if (o.toolCall) {
        ev.push({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: o.toolCall.name, arguments: '', status: 'in_progress' } });
        ev.push({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: o.toolCall.name, arguments: o.toolCall.args, status: 'completed' } });
      }
      ev.push({ type: 'response.completed', response: { id: 'resp_1', usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
      return ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
    }
    function sse(body: string): Response {
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    function make(auth: ChatGptAuth | null) {
      return new ProviderRegistry(new NativeHome(root), secrets, null, auth);
    }
    async function turn(reg: ProviderRegistry, o: { system?: string; cacheKey?: string } = {}): Promise<string> {
      const model = await reg.languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' }, { cacheKey: o.cacheKey });
      const result = streamText({ model: model as any, prompt: 'hi', ...(o.system ? { system: o.system } : {}) });
      let text = '';
      for await (const chunk of result.textStream) text += chunk;
      return text;
    }

    it('list(): the virtual row appears LAST, builtIn, only when a ChatGptAuth is given', async () => {
      const without = await make(null).list();
      expect(without.map((p) => p.id)).not.toContain('chatgpt');
      const withAuth = await make(fakeChatGpt().auth).list();
      expect(withAuth[withAuth.length - 1]).toMatchObject({ id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT Plan', enabled: true, builtIn: true, hasKey: false });
      expect(withAuth.map((p) => p.id)).toEqual(['local', 'openrouter', 'chatgpt']);
    });

    // ChatGPT sorts LAST: its cache-first model list can be ready with zero models, and the new-session form
    // defaults to the first ready provider and blocks Create when it has none.
    it('signed in with an EMPTY model cache, the first READY provider still has models — a session is still creatable', async () => {
      const reg = make(fakeChatGpt({ signedIn: true }).auth);   // models() → []
      await reg.setKey('openrouter', 'sk-or-abc');
      const ready = (await reg.list()).filter((p) => p.ready);
      expect(ready.map((p) => p.id)).toEqual(['openrouter', 'chatgpt']);

      // End to end through the real catalog, because "ready" alone is not what
      // unblocks Create — having a model to bind to is.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-provreg-cat-'));
      try {
        const catalog = new ModelCatalog(dir, async (url: string) => ({
          ok: true,
          json: async () => (String(url).includes('openrouter')
            ? { data: [{ id: 'meta-llama/llama-3-8b', name: 'Llama 3 8B', context_length: 8192 }] }
            : {}),
        }) as any, { chatgptModels: async () => [] });
        const rows = await catalog.get(await reg.list());
        const first = ready[0];
        expect(rows.some((m) => m.providerId === first.id)).toBe(true);
        expect(rows.some((m) => m.providerId === 'chatgpt')).toBe(false);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    it('init() after construction with a ChatGptAuth leaves NO chatgpt row in providers.json', async () => {
      const reg = make(fakeChatGpt().auth);
      await reg.init();
      await reg.init();
      // The file itself, not list(): the bug this pins is a stray persisted row
      // that an older build on the same machine would render as a key card.
      const file = JSON.parse(fs.readFileSync(path.join(root, '.youcoded', 'providers.json'), 'utf8'));
      expect(file.providers.map((p: any) => p.id)).toEqual(['local', 'openrouter']);
      expect(file.providers.some((p: any) => p.type === 'chatgpt')).toBe(false);
    });

    it('ready follows isSignedIn(): signed in → ready, signed out or blocked → listed but not ready', async () => {
      const ready = (await make(fakeChatGpt({ signedIn: true }).auth).list()).find((p) => p.id === 'chatgpt')!;
      expect(ready.ready).toBe(true);
      const out = (await make(fakeChatGpt({ signedIn: false }).auth).list()).find((p) => p.id === 'chatgpt')!;
      expect(out.ready).toBe(false);
      const blocked = (await make(fakeChatGpt({ blockedReason: 'Codex is disabled for this workspace.' }).auth).list()).find((p) => p.id === 'chatgpt')!;
      expect(blocked).toMatchObject({ ready: false, enabled: true, builtIn: true });
    });

    it('upsert / remove / setKey refuse the virtual row with the one sentence', async () => {
      const reg = make(fakeChatGpt().auth);
      await expect(reg.upsert({ id: 'chatgpt', type: 'chatgpt', label: 'x', enabled: false })).rejects.toThrow(NOT_A_KEY);
      await expect(reg.upsert({ type: 'chatgpt', label: 'another', enabled: true })).rejects.toThrow(NOT_A_KEY);
      await expect(reg.remove('chatgpt')).rejects.toThrow(NOT_A_KEY);
      await expect(reg.setKey('chatgpt', 'sk-nope')).rejects.toThrow(NOT_A_KEY);
      const file = JSON.parse(fs.readFileSync(path.join(root, '.youcoded', 'providers.json'), 'utf8'));
      expect(file.providers.some((p: any) => p.id === 'chatgpt' || p.type === 'chatgpt')).toBe(false);
    });

    it('testConnection(chatgpt) answers from isSignedIn() and never touches the network', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network must not be used'); }));
      try {
        expect(await make(fakeChatGpt({ signedIn: true }).auth).testConnection('chatgpt'))
          .toEqual({ ok: true, message: 'Signed in as d@example.com.' });
        expect(await make(fakeChatGpt({ signedIn: false }).auth).testConnection('chatgpt'))
          .toEqual({ ok: false, message: SIGN_IN_REQUIRED });
        expect(await make(fakeChatGpt({ blockedReason: 'Codex is disabled for this workspace.' }).auth).testConnection('chatgpt'))
          .toEqual({ ok: false, message: 'Codex is disabled for this workspace.' });
        expect((globalThis.fetch as any).mock.calls).toHaveLength(0);
      } finally { vi.unstubAllGlobals(); }
    });

    it('languageModel(chatgpt): the request carries the plan shape and exactly one real bearer', async () => {
      const { auth, requests } = fakeChatGpt({ token: 'tok-1' });
      const text = await turn(make(auth), { system: 'Be terse.', cacheKey: 'sess-42' });
      expect(text).toBe('Hello there');
      expect(requests).toHaveLength(1);
      const [req] = requests;
      expect(req.url).toBe('https://chatgpt.com/backend-api/codex/responses');
      // §4.2 body
      expect(req.body.store).toBe(false);
      expect(req.body.stream).toBe(true);
      expect(req.body.instructions).toBe('Be terse.');
      expect(req.body.include).toContain('reasoning.encrypted_content');
      expect(req.body.prompt_cache_key).toBe('sess-42');
      expect(req.body.model).toBe('gpt-5.5');
      // The system text moved into `instructions`; it must NOT also be an input item.
      expect(req.body.input.some((i: any) => i.role === 'system')).toBe(false);
      expect(req.body.input.some((i: any) => i.role === 'user')).toBe(true);
      // §4.1 headers — the three the endpoint wants, and the honest originator.
      expect(req.headers['chatgpt-account-id']).toBe('acct_123');
      expect(req.headers['originator']).toBe('youcoded');
      expect(req.headers['openai-beta']).toBe('responses=experimental');
      // Exactly one authorization value, the wrapper's — the registry's
      // placeholder never reaches the network.
      const authValues = Object.entries(req.headers).filter(([k]) => k.toLowerCase() === 'authorization');
      expect(authValues).toEqual([['authorization', 'Bearer tok-1']]);
      // The placeholder the registry hands the SDK ('Bearer chatgpt') must be
      // gone from everything that reaches the network — header names like
      // chatgpt-account-id are fine, the VALUE is what must not leak.
      expect(Object.values(req.headers)).not.toContain('Bearer chatgpt');
      expect(JSON.stringify(req.body)).not.toContain('Bearer chatgpt');
    });

    it('languageModel(chatgpt) on the official route: the public Responses API, the same body, no Codex headers', async () => {
      const { auth, requests } = fakeChatGpt({ token: 'tok-1', route: 'official' });
      const text = await turn(make(auth), { system: 'Be terse.', cacheKey: 'sess-42' });
      expect(text).toBe('Hello there');
      const [req] = requests;
      expect(req.url).toBe('https://api.openai.com/v1/responses');
      // The body is the Codex route's, unchanged: the official endpoint accepts every field.
      expect(req.body).toMatchObject({ store: false, stream: true, instructions: 'Be terse.', prompt_cache_key: 'sess-42' });
      // The cache-affinity headers stay — reuse needed them on this route too.
      expect(req.headers['session-id']).toBe('sess-42');
      // A Codex-style originator was REFUSED there (400), and the account is the token's.
      expect(req.headers['originator']).toBeUndefined();
      expect(req.headers['chatgpt-account-id']).toBeUndefined();
      expect(req.headers['openai-beta']).toBeUndefined();
      expect(Object.entries(req.headers).filter(([k]) => k === 'authorization')).toEqual([['authorization', 'Bearer tok-1']]);
    });

    it.each(['codex', 'official'] as const)('sends unambiguous browser schemas through the %s request route', async (route) => {
      // WHY: schema parity before transport does not prove what an agent receives.
      // Capture the real harness -> SDK -> middleware request, without paid calls.
      const tools = browserToolsForRequest();
      const { auth, requests } = fakeChatGpt({ route });
      const model = await make(auth).languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' });
      const result = streamText({ model: model as any, prompt: 'Open example.com', tools });
      for await (const _ of result.textStream) { /* drain the mocked response */ }
      expect(requests).toHaveLength(1);
      expectBrowserWireSchemas(requests[0].body.tools);
    });

    it.each(['openai', 'openai-compatible'] as const)('preserves browser contracts on the %s wire', async (type) => {
      const bodies: any[] = [];
      // WHY: exercise both Responses and Chat Completions schema encoders; the
      // mock rejects unexpected destinations, so this test cannot spend a key.
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        expect(url).toBe(type === 'openai' ? 'https://api.openai.com/v1/responses' : 'https://browser-tools.invalid/v1/chat/completions');
        bodies.push(JSON.parse(String(init?.body)));
        if (type === 'openai') return sse(responsesStream({ text: 'ok' }));
        return sse('data: ' + JSON.stringify({ id: 'reply', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] }) + '\n\ndata: ' + JSON.stringify({ id: 'reply', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
      });
      try {
        const id = await reg.upsert({ type, label: 'Browser contract fixture', enabled: true, ...(type === 'openai-compatible' ? { baseUrl: 'https://browser-tools.invalid/v1' } : {}) });
        if (type === 'openai') await reg.setKey(id, 'not-a-real-key');
        const model = await reg.languageModel({ providerId: id, modelId: 'gpt-5.5' });
        const result = streamText({ model: model as any, prompt: 'Open example.com', tools: browserToolsForRequest(), maxRetries: 0 });
        await expect(result.text).resolves.toBe('ok');
        expect(bodies).toHaveLength(1);
        expectBrowserWireSchemas(bodies[0].tools.map((t: any) => t.function ?? t));
      } finally { vi.unstubAllGlobals(); }
    });

    // The SDK adds `reasoning.encrypted_content` itself for any gpt-5.x, so only an id it does NOT know
    // (the normal case for a new plan model) tests the middleware's own `include`.
    it('include: an id the SDK does not treat as a reasoning model still asks for encrypted reasoning', async () => {
      const { auth, requests } = fakeChatGpt();
      const model = await make(auth).languageModel({ providerId: 'chatgpt', modelId: 'codex-auto-review' });
      const result = streamText({ model: model as any, prompt: 'hi' });
      for await (const _ of result.textStream) { /* drain */ }
      expect(requests[0].body.model).toBe('codex-auto-review');
      expect(requests[0].body.include).toContain('reasoning.encrypted_content');
    });

    it('sends the fixed instructions sentence when the harness has no system text', async () => {
      const { auth, requests } = fakeChatGpt();
      await turn(make(auth));
      expect(requests[0].body.instructions).toBe("You are YouCoded's assistant.");
      expect(requests[0].body.input.some((i: any) => i.role === 'system')).toBe(false);
    });

    // The endpoint refuses non-streaming calls (HTTP 400), and auto-title uses generateText, so the
    // middleware streams and folds the answer.
    it('generateText on the model streams under the hood and returns the folded text', async () => {
      const { auth, requests } = fakeChatGpt();
      const model = await make(auth).languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' }, { cacheKey: 'sess-1' });
      const result = await generateText({ model: model as any, prompt: 'title this' });
      expect(result.text).toBe('Hello there');
      expect(result.finishReason).toBe('stop');
      expect(result.usage.inputTokens).toBe(12);
      expect(result.usage.outputTokens).toBe(3);
      expect(requests).toHaveLength(1);
      expect(requests[0].body.stream).toBe(true);
      expect(requests[0].body.store).toBe(false);
      expect(requests[0].body.prompt_cache_key).toBe('sess-1');
    });

    it('the folded generate result carries a tool call the stream produced', async () => {
      const { auth } = fakeChatGpt({ reply: () => sse(responsesStream({ toolCall: { name: 'lookup', args: '{"q":"x"}' } })) });
      const model: any = await make(auth).languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' });
      const out = await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
        tools: [{ type: 'function', name: 'lookup', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }],
      });
      const call = out.content.find((c: any) => c.type === 'tool-call');
      expect(call).toMatchObject({ toolCallId: 'call_1', toolName: 'lookup', input: '{"q":"x"}' });
      expect(out.finishReason.unified).toBe('tool-calls');
      expect(out.usage.inputTokens.total).toBe(12);
    });

    // The card's limit / expired / blocked copy keys on the thrown message
    // byte for byte, and the SDK's retry logic keys on statusCode — so the
    // wrapper's own errors must come through with neither wrapped nor added.
    it('a limit error thrown by the fetch reaches the caller unwrapped, with no statusCode', async () => {
      const msg = 'You have hit your ChatGPT plan limit. It resets in 3 hours.';
      const { auth } = fakeChatGpt({ reply: () => { throw limitError(msg); } });
      const model: any = await make(auth).languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' });
      let caught: any;
      try { await generateText({ model, prompt: 'hi' }); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(Error);
      expect(caught.message).toBe(msg);
      expect(caught.name).toBe('ChatGptLimitError');
      expect(caught.statusCode).toBeUndefined();
      expect(caught.status).toBeUndefined();
    });

    it('languageModel(chatgpt): signed out → the sign-in sentence; blocked → OpenAI’s own reason', async () => {
      await expect(make(fakeChatGpt({ signedIn: false }).auth).languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' }))
        .rejects.toThrow(SIGN_IN_REQUIRED);
      await expect(make(fakeChatGpt({ blockedReason: 'Codex is disabled for this workspace.' }).auth).languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' }))
        .rejects.toThrow('Codex is disabled for this workspace.');
    });

    // continuationIdentity() is the ONE place this string is built, so the harness and restore agree.
    describe('continuationIdentity()', () => {
      it('a non-ChatGPT binding is provider\\0model, with no ChatGptAuth involved', () => {
        const reg = make(null);
        expect(reg.continuationIdentity({ providerId: 'openrouter', modelId: 'meta-llama/llama-3-8b' }))
          .toBe('openrouter\0meta-llama/llama-3-8b');
      });

      it('equals what languageModel() binds onto the ChatGPT model, and never contains the raw accountId', async () => {
        const { auth } = fakeChatGpt();
        const reg = make(auth);
        const binding = { providerId: 'chatgpt', modelId: 'gpt-5.5' };
        const model = await reg.languageModel(binding);
        const identity = reg.continuationIdentity(binding);
        expect(openAIContinuationBinding(model)).toBe(identity);
        expect(identity.startsWith('chatgpt\0gpt-5.5\0')).toBe(true);
        expect(identity).not.toContain('acct_123');
      });

      it('changes when the credential epoch changes (a reauth), same account', () => {
        const binding = { providerId: 'chatgpt', modelId: 'gpt-5.5' };
        const before = make(fakeChatGpt({ credentialEpoch: 'epoch-1' }).auth).continuationIdentity(binding);
        const after = make(fakeChatGpt({ credentialEpoch: 'epoch-2' }).auth).continuationIdentity(binding);
        expect(after).not.toBe(before);
      });

      it('throws the sign-in-required sentence when signed out', () => {
        const reg = make(fakeChatGpt({ signedIn: false }).auth);
        expect(() => reg.continuationIdentity({ providerId: 'chatgpt', modelId: 'gpt-5.5' })).toThrow(SIGN_IN_REQUIRED);
      });
    });

    it('kill switch (chatgpt = null): no row, and a ChatGPT binding is refused with the sentence', async () => {
      const reg = make(null);
      expect((await reg.list()).some((p) => p.id === 'chatgpt')).toBe(false);
      await expect(reg.languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' })).rejects.toThrow(TURNED_OFF);
      // Test on a leftover ChatGPT card must not say "not configured", which sends the user looking for a
      // setting that isn't there.
      expect(await reg.testConnection('chatgpt')).toEqual({ ok: false, message: TURNED_OFF });
    });
  });
});

describe('saved key checks for direct keys and custom endpoints', () => {
  let root: string; let reg: ProviderRegistry; let health: OpenRouterHealth;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-health-all-'));
    health = new OpenRouterHealth({ dir: root });
    reg = new ProviderRegistry(new NativeHome(root), new SecretsStore(root, getSecretStorage()), null, null, health);
    await reg.init();
  });
  afterEach(() => { vi.unstubAllGlobals(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const answer = (status: number) => vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status })));

  it('a refused key stays refused after the list is read again', async () => {
    const id = await reg.upsert({ type: 'openai', label: 'OpenAI', enabled: true });
    await reg.setKey(id, 'sk-bad');
    answer(401);
    expect(await reg.testConnection(id)).toMatchObject({ ok: false, verdict: 'rejected' });
    const row = (await reg.list()).find((p) => p.id === id)!;
    expect(row.health?.verdict).toBe('rejected');
    expect(row.ready).toBe(true);   // the words change, the user is not locked out
  });
  it('an unreachable check does not overwrite a real answer', async () => {
    const id = await reg.upsert({ type: 'openai-compatible', label: 'Mine', baseUrl: 'https://x.example.com/v1', enabled: true });
    await reg.setKey(id, 'sk-1');
    answer(200);
    await reg.testConnection(id);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    expect(await reg.testConnection(id)).toMatchObject({ ok: false, verdict: 'unchecked' });
    expect((await reg.list()).find((p) => p.id === id)!.health?.verdict).toBe('verified');
  });
  it('a direct provider checks the key it is handed, before anything is saved', async () => {
    const id = await reg.upsert({ type: 'openai', label: 'OpenAI', enabled: true });
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await reg.testConnection(id, ' sk-typed ')).toMatchObject({ ok: false, verdict: 'rejected' });
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer sk-typed' });
    expect((await reg.list()).find((p) => p.id === id)!.health).toBeUndefined();
  });
  it('a lost connection reads as nothing answering, not as "fetch failed"', async () => {
    const id = await reg.upsert({ type: 'anthropic', label: 'Anthropic', enabled: true });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    const r = await reg.testConnection(id, 'sk-ant-x');
    expect(r).toMatchObject({ ok: false, verdict: 'unchecked', message: "Couldn't reach Anthropic. Check your internet connection." });
  });
  it('a key that cannot be sent is refused, not mistaken for being offline', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    for (const type of ['anthropic', 'openai', 'openrouter'] as const) {
      const id = type === 'openrouter' ? 'openrouter' : await reg.upsert({ type, label: type, enabled: true });
      for (const key of ['sk-abc…wxyz', 'sk-abc\ndef']) {
        expect(await reg.testConnection(id, key)).toMatchObject({ ok: false, verdict: 'rejected' });
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('a typed key is only "unchecked" when the request got no answer', async () => {
    const id = await reg.upsert({ type: 'anthropic', label: 'Anthropic', enabled: true });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('invalid header value'); }));
    const r = await reg.testConnection(id, 'sk-ant-x');
    expect(r.ok).toBe(false);
    expect(r.verdict).toBeUndefined();
  });
  it('an open OpenRouter chat still holding a replaced key says nothing about the new one', async () => {
    await reg.setKey('openrouter', 'sk-old');
    const model = await reg.languageModel({ providerId: 'openrouter', modelId: 'a/b' }) as any;
    await reg.setKey('openrouter', 'sk-new');
    answer(401);
    await expect(model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })).rejects.toThrow();
    expect((await reg.list()).find((p) => p.id === 'openrouter')!.health).toBeUndefined();
  });
  it('a new key forgets the old key’s verdict', async () => {
    const id = await reg.upsert({ type: 'anthropic', label: 'Anthropic', enabled: true });
    await reg.setKey(id, 'sk-bad');
    answer(401);
    await reg.testConnection(id);
    await reg.setKey(id, 'sk-good');
    expect((await reg.list()).find((p) => p.id === id)!.health).toBeUndefined();
  });
  it('Google answers a wrong key with HTTP 400, which reads as a refused key', async () => {
    const id = await reg.upsert({ type: 'google', label: 'Google', enabled: true });
    const body = { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com' }] } };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 400 })));
    expect(await reg.testConnection(id, 'typo')).toEqual({ ok: false, verdict: 'rejected', message: 'The API key was rejected — check it and try again.' });
  });
  it('another HTTP 400 is not blamed on the key', async () => {
    const id = await reg.upsert({ type: 'google', label: 'Google', enabled: true });
    answer(400);
    expect(await reg.testConnection(id, 'k')).toEqual({ ok: false, message: 'The provider responded with HTTP 400.' });
  });
  it('a busy or failing service leaves a typed key "unchecked", so a good key is not turned away', async () => {
    const id = await reg.upsert({ type: 'anthropic', label: 'Anthropic', enabled: true });
    for (const status of [408, 429, 500, 529]) {
      answer(status);
      expect(await reg.testConnection(id, 'sk-ant-x')).toEqual({
        ok: false, verdict: 'unchecked', message: `Anthropic couldn't be checked just now (HTTP ${status}). Try again in a moment.`,
      });
    }
  });
  it('a server error is not a verdict about the key', async () => {
    const id = await reg.upsert({ type: 'google', label: 'Google', enabled: true });
    await reg.setKey(id, 'k');
    answer(500);
    const r = await reg.testConnection(id);
    expect(r.verdict).toBe('unchecked');
    expect((await reg.list()).find((p) => p.id === id)!.health).toBeUndefined();
  });
  it('says in words what a check could not do', async () => {
    const custom = await reg.upsert({ type: 'openai-compatible', label: 'Mine', baseUrl: 'https://x.example.com/v1', enabled: true });
    answer(429);
    expect((await reg.testConnection(custom)).message).toBe("Mine couldn't be checked just now (HTTP 429). Try again in a moment.");
    answer(404);
    expect((await reg.testConnection(custom)).message).toBe('Mine returned no model list (HTTP 404). Check the address.');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    expect((await reg.testConnection(custom)).message).toBe("Couldn't reach Mine. Check that it is running and the address is right.");
    const openai = await reg.upsert({ type: 'openai', label: 'OpenAI', enabled: true });
    await reg.setKey(openai, 'k');
    expect((await reg.testConnection(openai)).message).toBe("Couldn't reach OpenAI. Check your internet connection.");
  });
  it("Google's 400 for a wrong key reads as a rejected key", async () => {
    const id = await reg.upsert({ type: 'google', label: 'Google', enabled: true });
    await reg.setKey(id, 'typo');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } }), { status: 400 })));
    expect(await reg.testConnection(id)).toMatchObject({ ok: false, verdict: 'rejected', message: 'The API key was rejected — check it and try again.' });
  });
  it.each([
    ['anthropic', 401, '{}'],
    ['openai', 401, '{}'],
    ['google', 400, JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } })],
  ] as const)('a %s key that chat refuses reads refused in Settings, until a reply gets through', async (type, status, body) => {
    const id = await reg.upsert({ type, label: type, enabled: true });
    await reg.setKey(id, 'sk-bad');
    const verdict = async () => (await reg.list()).find((p) => p.id === id)!.health?.verdict;
    const send = async () => generateText({ model: await reg.languageModel({ providerId: id, modelId: 'm' }), prompt: 'hi', maxRetries: 0 }).catch(() => { /* the reply body is not the point */ });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status, headers: { 'content-type': 'application/json' } })));
    await send();
    expect(await verdict()).toBe('rejected');
    answer(200);
    await send();
    expect(await verdict()).toBe('verified');
  });
  it('a 403 says the provider refused the check, and does not call the key rejected', async () => {
    const id = await reg.upsert({ type: 'openai', label: 'OpenAI', enabled: true });
    await reg.setKey(id, 'sk-good');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Country, region, or territory not supported' } }), { status: 403 })));
    const r = await reg.testConnection(id);
    expect(r).toEqual({ ok: false, message: 'OpenAI refused the check. It said: “Country, region, or territory not supported”' });
    answer(403);
    expect((await reg.testConnection(id)).message).toBe('OpenAI refused the check (HTTP 403).');
    expect((await reg.list()).find((p) => p.id === id)!.health).toBeUndefined();
  });
  it('a keyless custom endpoint records nothing', async () => {
    const id = await reg.upsert({ type: 'openai-compatible', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', enabled: true });
    answer(401);
    await reg.testConnection(id);
    expect((await reg.list()).find((p) => p.id === id)!.health).toBeUndefined();
  });
  it('a late refusal from a chat still holding the old key does not mark the new one', async () => {
    const id = await reg.upsert({ type: 'openai', label: 'openai', enabled: true });
    await reg.setKey(id, 'sk-old');
    const old = await reg.languageModel({ providerId: id, modelId: 'm' });
    await reg.setKey(id, 'sk-new');
    answer(401);
    await generateText({ model: old, prompt: 'hi', maxRetries: 0 }).catch(() => { /* the reply body is not the point */ });
    expect((await reg.list()).find((p) => p.id === id)!.health?.verdict).toBeUndefined();
  });
});
