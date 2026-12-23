// The list of AI providers and how one is chosen: what a person sees on the
// Providers panel (list/add/edit/remove/key), what a chat gets when it asks for a
// model, and what the Test button says. Real ProviderRegistry over a temp folder;
// only the network, the local engine and the ChatGPT sign-in are stand-ins.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs'; import * as path from 'path';
import { streamText, generateText } from 'ai';
import { OpenRouterHealth } from '../src/main/providers/openrouter-health';
import { ModelCatalog } from '../src/main/providers/model-catalog';
import { classifyFailure } from '../src/main/providers/provider-failure';
import { NativeHome } from '../src/main/native-home';
import { compatibleCacheExtractor } from '../src/main/harness/pricing';
import { limitError } from '../src/main/providers/chatgpt-oauth';
import { openAIContinuationBinding } from '../src/main/harness/openai-continuation';
import {
  makeRig, engineHook, fakeChatGpt, sse, responsesStream, browserToolsForRequest, expectBrowserWireSchemas,
  SIGN_IN_REQUIRED, type Rig,
} from './helpers/provider-rig';

// Made-up keys, built from pieces so secret scanners never flag them.
const KEY = (s: string) => 'sk-' + 'test-' + s;
const compat = { type: 'openai-compatible' as const, label: 'Ollama', baseUrl: 'http://localhost:11434/v1', enabled: true };
const cfg = (m: any) => (m as any).config;

let rig: Rig;
beforeEach(async () => { rig = await makeRig(); });
afterEach(() => { vi.unstubAllGlobals(); rig.cleanup(); });

describe('the Providers panel list', () => {
  it('starts with the two built-ins, never duplicates them, and shows who is ready', async () => {
    const { reg, row } = rig;
    let list = await reg.list();
    expect(list.map((p) => p.id).sort()).toEqual(['local', 'openrouter']);
    expect(list.every((p) => p.builtIn)).toBe(true);
    await reg.init();
    expect(await reg.list()).toHaveLength(2);
    // Local needs an engine; OpenRouter needs a key; the key window and Sign in differ in what is remembered.
    expect((await row('local')).ready).toBe(false);
    expect((await row('openrouter')).ready).toBe(false);
    expect((await row('openrouter')).connectedVia).toBeUndefined();
    await reg.setKey('openrouter', KEY('typed'));
    expect(await row('openrouter')).toMatchObject({ ready: true, hasKey: true, connectedVia: 'key' });
    await reg.setKey('openrouter', KEY('browser'), 'browser');
    expect((await row('openrouter')).connectedVia).toBe('browser');
    await reg.upsert({ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true });
    expect((await row('openrouter')).connectedVia).toBe('browser'); // an edit must not forget it
    list = await reg.list();
    expect(JSON.stringify(list)).not.toContain(KEY('browser')); // the list never carries key material
  });

  it('a failed first save is reported, not swallowed', async () => {
    const rename = fs.promises.rename;
    // WHY: fail the temp -> providers.json rename at the real I/O boundary.
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => {
      await fs.promises.unlink(from);
      return rename(from, to);
    });
    try {
      await expect(rig.reg.init()).rejects.toMatchObject({ code: 'ENOENT', syscall: 'rename' });
    } finally { spy.mockRestore(); }
  });

  it('adding, editing and removing a custom provider keeps the file honest', async () => {
    const { reg, secrets, file, row } = rig;
    // A new provider needs a type and a label (the renderer is untrusted).
    await expect(reg.upsert({ enabled: true } as any)).rejects.toThrow();
    const id = await reg.upsert({ type: 'openai-compatible', label: 'Before', baseUrl: 'http://localhost:1234/v1', enabled: true });
    expect(await reg.endpointKey(id)).toBeUndefined();
    await reg.setKey(id, KEY('one'));
    expect(await reg.endpointKey(id)).toBe(KEY('one'));
    expect(await reg.endpointKey('nope')).toBeUndefined();
    const ref1 = (await row(id)).secretRef;
    await reg.setKey(id, KEY('two'));
    expect((await row(id)).secretRef).toBe(ref1); // rotation keeps the pointer
    expect(await reg.endpointKey(id)).toBe(KEY('two'));
    // Label-only edit keeps the address and the key.
    await reg.upsert({ id, type: 'openai-compatible', label: 'After', enabled: true } as any);
    expect(await row(id)).toMatchObject({ label: 'After', baseUrl: 'http://localhost:1234/v1', hasKey: true });
    // A bare enable switch keeps type and label; a bare label keeps the switch.
    await reg.upsert({ id, enabled: false } as any);
    expect(await row(id)).toMatchObject({ type: 'openai-compatible', label: 'After', enabled: false });
    await reg.upsert({ id, label: 'Again' } as any);
    expect(await row(id)).toMatchObject({ type: 'openai-compatible', label: 'Again', enabled: false });
    await reg.upsert({ id, enabled: true } as any);
    // Passing a whole status row back must not store the derived fields.
    await reg.upsert({ ...(await row('openrouter')), enabled: false } as any);
    const entry = file().providers.find((p: any) => p.id === 'openrouter');
    expect(entry.enabled).toBe(false);
    expect([entry.builtIn, entry.hasKey, entry.ready]).toEqual([undefined, undefined, undefined]);
    // Built-ins cannot go; custom ones go with their key; setting a key on nothing fails.
    await expect(reg.remove('openrouter')).rejects.toThrow();
    expect(secrets.has(ref1)).toBe(true);
    await reg.remove(id);
    expect(await row(id)).toBeUndefined();
    expect((await reg.list()).map((p) => p.id).sort()).toEqual(['local', 'openrouter']); // others untouched
    expect(secrets.has(ref1)).toBe(false);
    await expect(reg.setKey(id, KEY('x'))).rejects.toThrow();
  });

  it('a saved key never follows an address change to another host, and callers cannot borrow another row\'s key', async () => {
    const { reg, row, secrets } = rig;
    const mk = async () => {
      const id = await reg.upsert({ type: 'openai-compatible', label: 'Mine', baseUrl: 'https://api.good.example/v1', enabled: true });
      await reg.setKey(id, KEY('secret'));
      return id;
    };
    // Same host (label, enable, path, host case) keeps the key; another host, port or scheme drops it.
    const same = await mk();
    await reg.upsert({ id: same, type: 'openai-compatible', label: 'Renamed', baseUrl: 'https://api.good.example/v1', enabled: false });
    await reg.upsert({ id: same, type: 'openai-compatible', label: 'Renamed', baseUrl: 'https://API.good.example/v2', enabled: true });
    expect(await reg.endpointKey(same)).toBe(KEY('secret'));
    for (const to of ['https://evil.example/v1', 'http://api.good.example/v1', 'https://api.good.example:8443/v1', 'not a url']) {
      const id = await mk();
      const ref = (await row(id)).secretRef;
      await reg.upsert({ id, type: 'openai-compatible', label: 'Mine', baseUrl: to, enabled: true });
      expect(await reg.endpointKey(id), to).toBeUndefined();
      expect(await row(id)).toMatchObject({ hasKey: false, baseUrl: to });
      expect(secrets.has(ref)).toBe(false); // erased, not just unlinked
      await reg.setKey(id, KEY('new'));
      expect(await reg.endpointKey(id)).toBe(KEY('new'));
    }
    // Borrowing: a secretRef from the caller is ignored on create and on edit.
    const victim = await mk();
    const victimRef = (await row(victim)).secretRef;
    const evil = await reg.upsert({ type: 'openai-compatible', label: 'Evil', baseUrl: 'https://evil.example/v1', secretRef: victimRef, enabled: true } as any);
    expect(await reg.endpointKey(evil)).toBeUndefined();
    await reg.upsert({ id: evil, type: 'openai-compatible', label: 'Evil', secretRef: victimRef } as any);
    expect(await reg.endpointKey(evil)).toBeUndefined();
    expect(await reg.endpointKey(victim)).toBe(KEY('secret'));
    // The built-in OpenRouter row ignores a new address.
    await reg.upsert({ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', baseUrl: 'https://evil.example/v1', enabled: true });
    expect((await row('openrouter')).baseUrl).toBeUndefined();
  });
  it('keeps the key of a direct service still carrying an old address, and drops it when the service changes', async () => {
    const { reg, row } = rig;
    const mk = async () => {
      const id = await reg.upsert({ type: 'openai-compatible', label: 'Mine', baseUrl: 'https://api.good.example/v1', enabled: true });
      await reg.setKey(id, KEY('secret'));
      return id;
    };
    // A row written by an earlier version: switched to a direct service, old address left behind.
    const old = await mk();
    await new NativeHome(rig.root).mutateJson('providers.json', (cur: any) => { cur.providers.find((p: any) => p.id === old).type = 'anthropic'; return cur; });
    await reg.upsert({ id: old, type: 'anthropic', label: 'Renamed', enabled: false });
    expect(await reg.endpointKey(old)).toBe(KEY('secret'));
    expect(await row(old)).toMatchObject({ hasKey: true, label: 'Renamed' });
    // Changing the service drops the key, so one company never receives another's.
    const custom = await mk();
    await reg.upsert({ id: custom, type: 'anthropic', label: 'Mine', enabled: true });
    expect(await reg.endpointKey(custom)).toBeUndefined();
    expect((await row(custom)).baseUrl).toBeUndefined();
    await reg.setKey(custom, KEY('ant'));
    await reg.upsert({ id: custom, type: 'openai', label: 'Mine', enabled: true });
    expect(await reg.endpointKey(custom)).toBeUndefined();
  });
});

describe('choosing a model from a provider', () => {
  it('refuses with a reason the person can act on', async () => {
    const { reg, file } = rig;
    const ask = (providerId: string) => reg.languageModel({ providerId, modelId: 'x' });
    await expect(ask('openrouter')).rejects.toThrow(/key/i);
    await expect(ask('local')).rejects.toThrow(/not available yet/i);
    await expect(ask('ghost')).rejects.toThrow(/no longer set up/i);
    // Each key-only cloud type asks for its key (and names the provider).
    for (const type of ['anthropic', 'openai', 'google'] as const) {
      const id = await reg.upsert({ type, label: 'Cloud ' + type, enabled: true });
      await expect(ask(id)).rejects.toThrow(new RegExp(`Cloud ${type}.*key`, 's'));
    }
    const noUrl = await reg.upsert({ type: 'openai-compatible', label: 'Bare', enabled: true });
    await expect(ask(noUrl)).rejects.toThrow(/Bare.*web address/s);
    // A disabled provider is refused even with a key, so only the switch can be the reason.
    await reg.setKey('openrouter', KEY('abc'));
    await reg.upsert({ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: false });
    await expect(ask('openrouter')).rejects.toThrow(/disabled/i);
    // A hand-edited file with a type this build does not know.
    const f = file(); f.providers.push({ id: 'odd', type: 'martian', label: 'Odd', enabled: true });
    fs.writeFileSync(path.join(rig.root, '.youcoded', 'providers.json'), JSON.stringify(f));
    await expect(ask('odd')).rejects.toThrow(/Odd.*does not know/s);
    expect(await reg.testConnection('odd')).toMatchObject({ ok: false });
  });

  it('marks a missing key, a removed and a switched-off provider as an account problem, naming the settings tab', async () => {
    const { reg } = rig;
    // A plain Error would read as 'unknown': Report bug and a Try again that could only fail again.
    const sorted = async (providerId: string) => classifyFailure(await reg.languageModel({ providerId, modelId: 'x' }).catch((e) => e));
    const notSetUp = { kind: 'account', code: 'not-set-up' };
    expect(await sorted('openrouter')).toEqual(notSetUp);
    expect(await sorted('ghost')).toEqual(notSetUp);
    for (const [baseUrl, tab] of [['http://localhost:8080/v1', 'Local models'], ['https://x.example.com/v1', 'Cloud providers']]) {
      const id = await reg.upsert({ type: 'openai-compatible', label: 'Test Cloud', baseUrl, enabled: false });
      expect(await sorted(id)).toEqual(notSetUp);
      await expect(reg.languageModel({ providerId: id, modelId: 'm' })).rejects.toThrow(new RegExp(`Test Cloud is disabled.*${tab}`));
    }
    // The closed-app card takes a service's name from the model handed back.
    const named = await reg.upsert({ type: 'openai-compatible', label: 'Test Cloud', baseUrl: 'http://192.168.1.5:8080/v1', enabled: true });
    expect((await reg.languageModel({ providerId: named, modelId: 'm' }) as any).provider).toBe('Test Cloud.chat');
  });

  it('hands back a model for each cloud type and wires cost, usage and cache hooks only where they belong', async () => {
    const { reg } = rig;
    await reg.setKey('openrouter', KEY('abc'));
    const or = await reg.languageModel({ providerId: 'openrouter', modelId: 'openai/gpt-4o' });
    expect(typeof (or as any).modelId).toBe('string');
    // OpenRouter's own plug-in (so reasoning round-trips) reports the real dollar cost itself; no body-rewriting hook.
    expect((or as any).constructor.name).toBe('OpenRouterChatLanguageModel');
    expect(cfg(or).metadataExtractor).toBeUndefined();
    expect(cfg(or).transformRequestBody).toBeUndefined();
    expect(cfg(or).headers?.()['X-Title'] ?? cfg(or).headers?.()['x-title']).toBeTruthy();
    const sent = cfg(or).headers(); // the saved key is what signs the chat's requests
    expect(sent.Authorization ?? sent.authorization).toBe('Bearer ' + KEY('abc'));

    const id = await reg.upsert(compat);
    expect((await rig.row(id)).ready).toBe(true); // keyless endpoints (Ollama) work as-is
    const custom = await reg.languageModel({ providerId: id, modelId: 'llama3' });
    await reg.setKey(id, KEY('compat'));
    const keyed = await reg.languageModel({ providerId: id, modelId: 'llama3' });
    expect(JSON.stringify(cfg(keyed).headers())).toContain(KEY('compat')); // a saved key rides along
    expect(cfg(custom).includeUsage).toBe(true); // else every turn records zero tokens
    const x = cfg(custom).metadataExtractor;
    expect(x).toBe(compatibleCacheExtractor);
    const s = x.createStreamExtractor();
    s.processChunk({ usage: { cost: 0.5, prompt_cache_hit_tokens: 10 } });
    expect(JSON.stringify(s.buildMetadata())).not.toContain('cost'); // never claims a cost

    for (const type of ['anthropic', 'openai', 'google'] as const) {
      const pid = await reg.upsert({ type, label: type, enabled: true });
      await reg.setKey(pid, KEY(type));
      const m = await reg.languageModel({ providerId: pid, modelId: 'm1' });
      expect((m as any).modelId).toBe('m1');
    }
  });

  it('a chat key wraps the model only for providers that cache by key', async () => {
    const { reg } = rig;
    await reg.setKey('openrouter', KEY('abc'));
    const ids: Record<string, string> = { openrouter: 'openrouter' };
    for (const type of ['anthropic', 'openai', 'google'] as const) {
      ids[type] = await reg.upsert({ type, label: type, enabled: true });
      await reg.setKey(ids[type], KEY(type));
    }
    ids.compat = await reg.upsert(compat);
    const wrapped = async (k: string, cacheKey?: string) =>
      (await reg.languageModel({ providerId: ids[k], modelId: 'm' }, { cacheKey }) as any).config === undefined;
    for (const k of ['openrouter', 'anthropic', 'openai']) {
      expect(await wrapped(k, 'chat-1'), k).toBe(true);
      expect(await wrapped(k), k).toBe(false); // the namer's one-shot call carries no marker
    }
    for (const k of ['google', 'compat']) expect(await wrapped(k, 'chat-1'), k).toBe(false);
  });
});

describe('the local engine', () => {
  const localModel = (reg: any, opts?: any, id = 'm') => reg.languageModel({ providerId: 'local', modelId: id }, opts);

  it('is ready only when installed, starts on first use and checks the model can be served', async () => {
    expect((await rig.make(engineHook()).list()).find((p) => p.id === 'local')?.ready).toBe(true);
    expect((await rig.make(engineHook({ installed: () => false })).list()).find((p) => p.id === 'local')?.ready).toBe(false);

    const ensure = vi.fn(async () => 'http://127.0.0.1:9999/v1');
    const servable = vi.fn(async () => true);
    const model = await localModel(rig.make(engineHook({ ensureRunning: ensure, ensureServable: servable })), undefined, 'tiny-Q4_K_M');
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(servable).toHaveBeenCalledWith('tiny-Q4_K_M');
    expect(cfg(model).includeUsage).toBe(true);
    expect(cfg(model).transformRequestBody).toBeUndefined(); // default body untouched

    // An engine that cannot start tells the person what to do; a missing file names the model.
    await expect(localModel(rig.make(engineHook({ ensureRunning: async () => { throw new Error('one-time engine install'); } }))))
      .rejects.toThrow(/one-time engine install/);
    await expect(localModel(rig.make(engineHook({ ensureServable: async () => false })), undefined, 'gone-Q4_K_M'))
      .rejects.toThrow(/could not find the model file for 'gone-Q4_K_M'.*re-download/s);
    // Try again can never work, so the card offers Switch model and Open settings.
    const gone = await localModel(rig.make(engineHook({ ensureServable: async () => false })), undefined, 'gone-Q4_K_M').catch((e: Error) => e);
    expect(classifyFailure(gone, 'local-engine')).toEqual({ kind: 'account', code: 'not-set-up' });
    // A model on an unplugged drive says so: "it may have been deleted" sent people to re-download it.
    const away = await localModel(rig.make(engineHook({ ensureServable: async () => false, awayDrive: async () => 'USB stick' })), undefined, 'far-Q4_K_M').catch((e: Error) => e) as Error;
    expect(away.message).toMatch(/USB stick.*Plug it in/);
    expect(classifyFailure(away, 'local-engine')).toEqual({ kind: 'model-load', code: 'drive-away' });
  });

  it('shapes the request per chat: one tool at a time, progress, and the chat\'s own engine slot', async () => {
    const slotFor = vi.fn((_m: string, key?: string) => (key === 'chat-a' ? 1 : 3));
    const reg = rig.make(engineHook({ slotFor }));
    const body = async (opts: any) => cfg(await localModel(reg, opts)).transformRequestBody({ messages: [], model: 'm' });
    expect(await body({ serialToolCalls: true })).toMatchObject({ parallel_tool_calls: false, model: 'm', messages: [] });
    expect(await body({ onPrefillProgress: () => {} })).toMatchObject({ return_progress: true });
    expect(await body({ cacheKey: 'chat-a' })).toMatchObject({ id_slot: 1, model: 'm' });
    expect(slotFor).toHaveBeenCalledWith('m', 'chat-a', undefined);
    slotFor.mockClear();
    await localModel(reg, { cacheKey: 'x', helper: true });
    expect(slotFor).toHaveBeenCalledWith('m', 'x', true); // a helper agent never takes a chat's slot
    expect(await body({})).toMatchObject({ id_slot: 3 });
    expect(await body({})).not.toHaveProperty('parallel_tool_calls');
  });

  it('without an engine slot, the request body is only touched when asked', async () => {
    const reg = rig.make(engineHook()); // a fake engine with no slot support
    const body = async (opts: any) => cfg(await localModel(reg, opts)).transformRequestBody({ model: 'm' });
    expect(await body({ serialToolCalls: true })).toEqual({ model: 'm', parallel_tool_calls: false });
    expect(await body({ onPrefillProgress: () => {} })).toEqual({ model: 'm', return_progress: true });
    expect(cfg(await localModel(reg, { cacheKey: 'k' })).transformRequestBody).toBeUndefined();
  });

  it('reports each finished reply\'s speed back to the engine while the SDK still sees the bytes', async () => {
    const finalFrame = {
      choices: [], created: 1788649092, model: 'Qwen3.5-2B-Q8_0', object: 'chat.completion.chunk',
      usage: { completion_tokens: 24, prompt_tokens: 15, total_tokens: 39 },
      timings: { cache_n: 0, prompt_n: 15, prompt_ms: 178.45, prompt_per_second: 84.05715886803026, predicted_n: 24, predicted_ms: 608.126, predicted_per_second: 37.821109441135555 },
    };
    const body = `data: ${JSON.stringify(finalFrame)}\n\ndata: [DONE]\n\n`;
    const recorded: unknown[] = [];
    const reg = rig.make(engineHook({ fetchImpl: () => (async () => new Response(body, { status: 200 })) as any, recordReply: (t) => recorded.push(t) }));
    const res = await cfg(await localModel(reg)).fetch('http://127.0.0.1:9999/v1/chat/completions');
    expect(await res.text()).toBe(body);
    await vi.waitFor(() => expect(recorded).toHaveLength(1));
    expect(recorded[0]).toEqual({ promptPerSecond: 84.05715886803026, generatePerSecond: 37.821109441135555 });
  });
});

describe('Test connection', () => {
  const calls: Array<{ url: string; init: any }> = [];
  const answer = (status: number | Error) => vi.stubGlobal('fetch', vi.fn(async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    if (status instanceof Error) throw status;
    return new Response('{}', { status });
  }));
  beforeEach(() => { calls.length = 0; });

  it('asks each provider type the right question with the right credential, and explains each outcome', async () => {
    const { reg } = rig;
    const mk = async (type: any, label: string, extra: any = {}) => {
      const id = await reg.upsert({ type, label, enabled: true, ...extra });
      return id;
    };
    answer(200);
    const a = await mk('anthropic', 'A'); const o = await mk('openai', 'O'); const g = await mk('google', 'G');
    const c = await mk('openai-compatible', 'C', { baseUrl: 'http://h.example/v1///' });
    for (const id of [a, o, g]) {
      expect(await reg.testConnection(id)).toMatchObject({ ok: false }); // no key yet: nothing is sent
      await reg.setKey(id, KEY(id.slice(-4)));
    }
    expect(calls).toHaveLength(0);
    await reg.testConnection(a); await reg.testConnection(o); await reg.testConnection(g);
    const [ca, co, cg] = calls;
    expect(ca.url).toContain('anthropic.com'); expect(ca.init.headers['x-api-key']).toBe(KEY(a.slice(-4)));
    expect(ca.init.headers['anthropic-version']).toBeTruthy();
    expect(co.url).toContain('api.openai.com'); expect(co.init.headers.Authorization).toBe('Bearer ' + KEY(o.slice(-4)));
    expect(cg.url).toContain('generativelanguage.googleapis.com'); expect(cg.url).toContain('key=' + encodeURIComponent(KEY(g.slice(-4))));
    // Custom endpoint: trailing slashes stripped, keyless sends no credential, a saved key is sent.
    calls.length = 0;
    expect(await reg.testConnection(c)).toMatchObject({ ok: true });
    expect(calls[0].url).toBe('http://h.example/v1/models'); expect(calls[0].init.headers).toBeUndefined();
    await reg.setKey(c, KEY('c'));
    await reg.testConnection(c);
    expect(calls[1].init.headers.Authorization).toBe('Bearer ' + KEY('c'));
    // Outcomes: 401 is a refused key, other statuses are not a verdict about the key, a network error says unreachable.
    answer(401); expect(await reg.testConnection(o)).toMatchObject({ ok: false, verdict: 'rejected' });
    answer(502); expect(await reg.testConnection(o)).toMatchObject({ ok: false, message: expect.stringContaining('502') });
    answer(new TypeError('fetch failed')); expect(await reg.testConnection(o)).toMatchObject({ ok: false, message: expect.stringMatching(/reach O\b.*internet/) });
    // Unknown id, missing address, a saved key that cannot be read back.
    expect(await reg.testConnection('ghost')).toMatchObject({ ok: false });
    const bare = await mk('openai-compatible', 'Bare');
    expect(await reg.testConnection(bare)).toMatchObject({ ok: false, message: expect.stringMatching(/address/) });
    const gone = await mk('openai-compatible', 'Gone', { baseUrl: 'http://gone.example/v1' });
    await reg.setKey(gone, KEY('gone'));
    await rig.secrets.delete((await rig.row(gone)).secretRef);
    calls.length = 0;
    expect(await reg.testConnection(gone)).toMatchObject({ ok: false, message: expect.stringMatching(/key/i) });
    expect(calls).toHaveLength(0);
  });

  it('the local engine test needs the engine installed and uses the engine\'s own fetch', async () => {
    expect(await rig.reg.testConnection('local')).toMatchObject({ ok: false });
    const seen: string[] = [];
    const own = (async (u: string) => { seen.push(u); return new Response('{}', { status: 200 }); }) as any;
    const reg = rig.make(engineHook({ ensureRunning: async () => 'http://127.0.0.1:9999/v1/', fetchImpl: () => own }));
    expect(await reg.testConnection('local')).toMatchObject({ ok: true });
    expect(seen).toEqual(['http://127.0.0.1:9999/v1/models']);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    // Even if the engine would answer, not installed means not ok.
    expect(await rig.make(engineHook({ installed: () => false })).testConnection('local')).toMatchObject({ ok: false });
    expect(await rig.make(engineHook({ ensureRunning: async () => { throw new Error('boom'); } })).testConnection('local'))
      .toMatchObject({ ok: false, message: expect.stringContaining('boom') });
  });

  it('remembers a real answer for a saved key, forgets it when the key changes, and ignores unreachable checks and server errors', async () => {
    const health = new OpenRouterHealth({ dir: rig.root });
    const reg = rig.make(null, null, health);
    const verdict = async (id: string) => (await reg.list()).find((p) => p.id === id)!.health?.verdict;
    const refused = await reg.upsert({ type: 'openai', label: 'OpenAI', enabled: true });
    await reg.setKey(refused, KEY('bad'));
    answer(401);
    expect(await reg.testConnection(refused)).toMatchObject({ ok: false, verdict: 'rejected' });
    expect(await verdict(refused)).toBe('rejected');
    expect((await reg.list()).find((p) => p.id === refused)!.ready).toBe(true); // words change, nobody is locked out
    await reg.setKey(refused, KEY('good'));
    expect(await verdict(refused)).toBeUndefined();

    const mine = await reg.upsert({ type: 'openai-compatible', label: 'Mine', baseUrl: 'https://x.example.com/v1', enabled: true });
    await reg.setKey(mine, KEY('one'));
    answer(200); await reg.testConnection(mine);
    answer(new Error('offline'));
    expect(await reg.testConnection(mine)).toMatchObject({ ok: false, verdict: 'unchecked' });
    expect(await verdict(mine)).toBe('verified'); // unreachable never overwrites a real answer

    const g = await reg.upsert({ type: 'google', label: 'Google', enabled: true });
    await reg.setKey(g, 'k'); answer(500);
    expect((await reg.testConnection(g)).verdict).toBe('unchecked');
    expect(await verdict(g)).toBeUndefined();

    const keyless = await reg.upsert(compat);
    answer(401); await reg.testConnection(keyless);
    expect(await verdict(keyless)).toBeUndefined();

    // Moving a key's row to another host erases its remembered verdict; removing it too.
    answer(401); await reg.testConnection(mine);
    await reg.upsert({ id: mine, type: 'openai-compatible', label: 'Mine', baseUrl: 'https://y.example.com/v1', enabled: true });
    expect(await verdict(mine)).toBeUndefined();
    await reg.setKey(mine, KEY('two')); answer(401); await reg.testConnection(mine);
    const ref = (await reg.list()).find((p) => p.id === mine)!.secretRef;
    await reg.remove(mine);
    expect(health.get(ref)).toBeUndefined();
  });

  it('checks a typed key before anything is saved, and only calls it "unchecked" when nothing answered', async () => {
    const { reg, row } = rig;
    const openai = await reg.upsert({ type: 'openai', label: 'OpenAI', enabled: true });
    answer(401);
    expect(await reg.testConnection(openai, ' sk-typed ')).toMatchObject({ ok: false, verdict: 'rejected' });
    expect(calls[0].init.headers).toMatchObject({ Authorization: 'Bearer sk-typed' });
    expect((await row(openai)).health).toBeUndefined();

    const a = await reg.upsert({ type: 'anthropic', label: 'Anthropic', enabled: true });
    answer(new TypeError('fetch failed'));
    expect(await reg.testConnection(a, KEY('x'))).toMatchObject({ ok: false, verdict: 'unchecked' });
    answer(new TypeError('invalid header value'));
    const odd = await reg.testConnection(a, KEY('x'));
    expect([odd.ok, odd.verdict]).toEqual([false, undefined]);
    // A busy or failing service must not turn a good key away.
    for (const status of [408, 429, 500, 529]) {
      answer(status);
      const r = await reg.testConnection(a, KEY('x'));
      expect(r).toMatchObject({ ok: false, verdict: 'unchecked' });
      expect(r.message).toContain(`HTTP ${status}`);
    }
    // A key that cannot be sent is refused, not mistaken for being offline.
    answer(200); calls.length = 0;
    for (const id of [a, openai, 'openrouter']) {
      for (const key of ['sk-abc\u2026wxyz', 'sk-abc\ndef']) expect(await reg.testConnection(id, key)).toMatchObject({ ok: false, verdict: 'rejected' });
    }
    expect(calls).toHaveLength(0);
  });

  it('says in words what a check could not do, and reads each service\'s way of refusing', async () => {
    const { reg, row } = rig;
    const custom = await reg.upsert({ type: 'openai-compatible', label: 'Mine', baseUrl: 'https://x.example.com/v1', enabled: true });
    answer(429); expect((await reg.testConnection(custom)).message).toMatch(/Mine.*HTTP 429/);
    answer(404); expect((await reg.testConnection(custom)).message).toMatch(/model list.*HTTP 404.*address/);
    answer(new TypeError('fetch failed')); expect((await reg.testConnection(custom)).message).toMatch(/reach Mine\b.*running/);

    // Google answers a wrong key with HTTP 400; any other 400 is not blamed on the key.
    const g = await reg.upsert({ type: 'google', label: 'Google', enabled: true });
    const badKey = JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(badKey, { status: 400 })));
    expect(await reg.testConnection(g, 'typo')).toMatchObject({ ok: false, verdict: 'rejected', message: expect.stringMatching(/was rejected/) });
    await reg.setKey(g, 'typo');
    expect(await reg.testConnection(g)).toMatchObject({ ok: false, verdict: 'rejected' });
    await reg.setKey(g, 'other');
    answer(400);
    const plain = await reg.testConnection(g);
    expect([plain.verdict, plain.message.includes('HTTP 400')]).toEqual([undefined, true]);

    // A 403 says the provider refused the check and does not call the key rejected.
    const o = await reg.upsert({ type: 'openai', label: 'OpenAI', enabled: true });
    await reg.setKey(o, KEY('good'));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Country, region, or territory not supported' } }), { status: 403 })));
    const said = await reg.testConnection(o);
    expect([said.ok, said.verdict]).toEqual([false, undefined]);
    expect(said.message).toMatch(/OpenAI refused.*territory not supported/);
    answer(403); expect((await reg.testConnection(o)).message).toContain('HTTP 403');
    expect((await row(o)).health).toBeUndefined();
  });

  it.each(['anthropic', 'openai', 'google'] as const)('a %s key that chat refuses reads refused in Settings until a reply gets through; an old chat says nothing about a new key', async (type) => {
    const reg = rig.make(null, null, new OpenRouterHealth({ dir: rig.root }));
    const row = async (id: string) => (await reg.list()).find((p) => p.id === id)!;
    const [status, body] = type === 'google'
      ? [400, JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } })]
      : [401, '{}'];
    const id = await reg.upsert({ type, label: type, enabled: true });
    await reg.setKey(id, KEY('bad'));
    const verdict = async () => (await row(id)).health?.verdict;
    const send = async (model: any) => generateText({ model, prompt: 'hi', maxRetries: 0 }).catch(() => { /* the reply body is not the point */ });
    const fresh = () => reg.languageModel({ providerId: id, modelId: 'm' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status, headers: { 'content-type': 'application/json' } })));
    await send(await fresh());
    expect(await verdict()).toBe('rejected');
    answer(200);
    await send(await fresh());
    expect(await verdict()).toBe('verified');
    const old = await fresh();
    await reg.setKey(id, KEY('new'));
    answer(401);
    await send(old);
    expect(await verdict()).toBeUndefined();
  });

  it('an open OpenRouter chat still holding a replaced key says nothing about the new one', async () => {
    const reg = rig.make(null, null, new OpenRouterHealth({ dir: rig.root }));
    const row = async (id: string) => (await reg.list()).find((p) => p.id === id)!;
    await reg.setKey('openrouter', KEY('old'));
    const model = await reg.languageModel({ providerId: 'openrouter', modelId: 'a/b' }) as any;
    await reg.setKey('openrouter', KEY('new'));
    answer(401);
    await expect(model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })).rejects.toThrow();
    expect((await row('openrouter')).health).toBeUndefined();
  });

  it('OpenRouter is checked against OpenRouter itself, only when it is on and keyed', async () => {
    const health = new OpenRouterHealth({ dir: rig.root });
    const reg = rig.make(null, null, health);
    const unkeyed = vi.spyOn(health, 'check');
    expect(await reg.testConnection('openrouter')).toMatchObject({ ok: false }); // no key: nothing is asked
    await reg.refreshOpenRouter();
    expect(unkeyed).not.toHaveBeenCalled();
    unkeyed.mockRestore();
    await reg.setKey('openrouter', KEY('or'));
    expect(await rig.make().testConnection('openrouter')).toMatchObject({ ok: false }); // no health available
    const check = vi.spyOn(health, 'check').mockResolvedValue({ ok: true, message: 'fine', verdict: 'verified' });
    expect(await reg.testConnection('openrouter')).toEqual({ ok: true, message: 'fine', verdict: 'verified' });
    expect(check).toHaveBeenLastCalledWith(expect.stringContaining('openrouter.ai'), KEY('or'), expect.any(String)); // saved key: verdict stored
    await reg.testConnection('openrouter', '  ' + KEY('typed') + ' ');
    expect(check).toHaveBeenLastCalledWith(expect.any(String), KEY('typed'), undefined); // a typed key is trimmed and not stored
    check.mockResolvedValueOnce({ ok: false, message: 'no', verdict: 'rejected' });
    expect(await reg.testConnection('openrouter')).toMatchObject({ ok: false, verdict: 'rejected' });
    check.mockClear();
    await reg.refreshOpenRouter();
    expect(check).toHaveBeenCalledTimes(1);
    check.mockClear();
    await reg.upsert({ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: false });
    await reg.refreshOpenRouter();
    expect(check).not.toHaveBeenCalled(); // never asks on behalf of someone not using it
  });
});

describe('Sign in with ChatGPT (virtual row and request path)', () => {
  const make = (auth: any) => rig.make(null, auth);
  const turn = async (reg: any, o: { system?: string; cacheKey?: string; id?: string } = {}) => {
    const model = await reg.languageModel({ providerId: 'chatgpt', modelId: o.id ?? 'gpt-5.5' }, { cacheKey: o.cacheKey });
    const result = streamText({ model: model as any, prompt: 'hi', ...(o.system ? { system: o.system } : {}) });
    let text = '';
    for await (const chunk of result.textStream) text += chunk;
    return text;
  };

  it('the plan row is last, never saved to disk, ready only while signed in, and cannot be edited like a key', async () => {
    expect((await make(null).list()).map((p) => p.id)).not.toContain('chatgpt');
    const list = await make(fakeChatGpt().auth).list();
    expect(list.map((p) => p.id)).toEqual(['local', 'openrouter', 'chatgpt']);
    expect(list[2]).toMatchObject({ type: 'chatgpt', enabled: true, builtIn: true, hasKey: false, ready: true });
    const reg = make(fakeChatGpt().auth);
    await reg.init(); await reg.init();
    expect(rig.file().providers.map((p: any) => p.id)).toEqual(['local', 'openrouter']);
    // A stray persisted row from a buggy build never shadows or doubles the live one.
    const f = rig.file(); f.providers.push({ id: 'chatgpt', type: 'chatgpt', label: 'Stray', enabled: false });
    fs.writeFileSync(path.join(rig.root, '.youcoded', 'providers.json'), JSON.stringify(f));
    const after = await reg.list();
    expect(after.filter((p) => p.id === 'chatgpt')).toEqual([expect.objectContaining({ label: expect.not.stringMatching(/Stray/), enabled: true })]);
    expect(after[after.length - 1].id).toBe('chatgpt');

    expect((await make(fakeChatGpt({ signedIn: false }).auth).list())[2].ready).toBe(false);
    expect((await make(fakeChatGpt({ blockedReason: 'Blocked.' }).auth).list())[2]).toMatchObject({ ready: false, enabled: true, builtIn: true });

    const refuse = (p: Promise<unknown>) => expect(p).rejects.toThrow(/signed in through OpenAI/);
    await refuse(reg.upsert({ id: 'chatgpt', type: 'chatgpt', label: 'x', enabled: false }));
    await refuse(reg.upsert({ type: 'chatgpt', label: 'another', enabled: true }));
    await refuse(reg.remove('chatgpt'));
    await refuse(reg.setKey('chatgpt', KEY('nope')));
  });

  it('signed in with no models yet, the first ready provider is still one that has models', async () => {
    const reg = make(fakeChatGpt().auth);
    await reg.setKey('openrouter', KEY('abc'));
    const ready = (await reg.list()).filter((p) => p.ready);
    expect(ready.map((p) => p.id)).toEqual(['openrouter', 'chatgpt']);
    const catalog = new ModelCatalog(rig.root, async (url: string) => ({
      ok: true,
      json: async () => (String(url).includes('openrouter') ? { data: [{ id: 'meta-llama/llama-3-8b', name: 'Llama 3 8B', context_length: 8192 }] } : {}),
    }) as any, { chatgptModels: async () => [] });
    const rows = await catalog.get(await reg.list());
    expect(rows.some((m) => m.providerId === ready[0].id)).toBe(true);
    expect(rows.some((m) => m.providerId === 'chatgpt')).toBe(false);
  });

  it('Test answers from the sign-in state without touching the network', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network must not be used'); }));
    const test = (o: any) => make(fakeChatGpt(o).auth).testConnection('chatgpt');
    expect(await test({})).toMatchObject({ ok: true, message: expect.stringContaining('d@example.com') });
    expect(await test({ signedIn: false })).toEqual({ ok: false, message: SIGN_IN_REQUIRED });
    expect(await test({ blockedReason: 'Codex is disabled for this workspace.' })).toEqual({ ok: false, message: 'Codex is disabled for this workspace.' });
    expect((globalThis.fetch as any).mock.calls).toHaveLength(0);
  });

  it('a turn goes to the right endpoint with the right headers, one real bearer, and the system text as instructions', async () => {
    for (const route of ['codex', 'official'] as const) {
      const { auth, requests } = fakeChatGpt({ token: 'tok-1', route });
      expect(await turn(make(auth), { system: 'Be terse.', cacheKey: 'sess-42' })).toBe('Hello there');
      const [req] = requests;
      expect(requests).toHaveLength(1);
      expect(req.body).toMatchObject({ store: false, stream: true, instructions: 'Be terse.', prompt_cache_key: 'sess-42', model: 'gpt-5.5' });
      expect(req.body.include).toContain('reasoning.encrypted_content');
      expect(req.body.input.some((i: any) => i.role === 'system')).toBe(false);
      expect(req.body.input.some((i: any) => i.role === 'user')).toBe(true);
      expect(Object.entries(req.headers).filter(([k]) => k === 'authorization')).toEqual([['authorization', 'Bearer tok-1']]);
      expect(Object.values(req.headers)).not.toContain('Bearer chatgpt'); // the placeholder never leaves
      if (route === 'codex') {
        expect(req.url).toContain('chatgpt.com/backend-api/codex');
        expect(req.headers).toMatchObject({ 'chatgpt-account-id': 'acct_123', originator: 'youcoded', 'openai-beta': 'responses=experimental' });
      } else {
        expect(req.url).toContain('api.openai.com');
        expect(req.headers['session-id']).toBe('sess-42');
        expect([req.headers.originator, req.headers['chatgpt-account-id'], req.headers['openai-beta']]).toEqual([undefined, undefined, undefined]);
      }
    }
  });

  it('a model the SDK does not know still asks for encrypted reasoning, and a missing system text gets the fixed line', async () => {
    const { auth, requests } = fakeChatGpt();
    await turn(make(auth), { id: 'codex-auto-review' });
    expect(requests[0].body.model).toBe('codex-auto-review');
    expect(requests[0].body.include).toContain('reasoning.encrypted_content');
    expect(requests[0].body.instructions).toEqual(expect.any(String));
    expect(requests[0].body.instructions.length).toBeGreaterThan(0);
  });

  it('a non-streaming call is streamed under the hood and folded, including tool calls; limit errors arrive untouched', async () => {
    const one = fakeChatGpt();
    const model = await make(one.auth).languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' }, { cacheKey: 'sess-1' });
    const result = await generateText({ model: model as any, prompt: 'title this' });
    expect(result).toMatchObject({ text: 'Hello there', finishReason: 'stop' });
    expect(result.usage).toMatchObject({ inputTokens: 12, outputTokens: 3 });
    expect(one.requests[0].body).toMatchObject({ stream: true, store: false, prompt_cache_key: 'sess-1' });

    const tool = fakeChatGpt({ reply: () => sse(responsesStream({ toolCall: { name: 'lookup', args: '{"q":"x"}' } })) });
    const m: any = await make(tool.auth).languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' });
    const out = await m.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      tools: [{ type: 'function', name: 'lookup', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }],
    });
    expect(out.content.find((c: any) => c.type === 'tool-call')).toMatchObject({ toolCallId: 'call_1', toolName: 'lookup', input: '{"q":"x"}' });
    expect(out.finishReason.unified).toBe('tool-calls');

    const msg = 'You have hit your ChatGPT plan limit. It resets in 3 hours.';
    const lim: any = await make(fakeChatGpt({ reply: () => { throw limitError(msg); } }).auth).languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' });
    let caught: any;
    try { await generateText({ model: lim, prompt: 'hi' }); } catch (e) { caught = e; }
    expect(caught).toMatchObject({ message: msg, name: 'ChatGptLimitError' });
    expect([caught.statusCode, caught.status]).toEqual([undefined, undefined]); // no status: the SDK must not retry it
  });

  it('browser tool schemas reach every wire format unchanged', async () => {
    const tools = browserToolsForRequest();
    for (const route of ['codex', 'official'] as const) {
      const { auth, requests } = fakeChatGpt({ route });
      const model = await make(auth).languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' });
      const result = streamText({ model: model as any, prompt: 'Open example.com', tools });
      for await (const _ of result.textStream) { /* drain the mocked response */ }
      expect(requests).toHaveLength(1);
      expectBrowserWireSchemas(requests[0].body.tools);
    }
    for (const type of ['openai', 'openai-compatible'] as const) {
      const bodies: any[] = [];
      const chunk = (delta: any, fin: string | null) => 'data: ' + JSON.stringify({ id: 'r', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta, finish_reason: fin }] }) + '\n\n';
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        // WHY: the mock rejects unexpected destinations, so this test can never spend a key.
        expect(String(input)).toBe(type === 'openai' ? 'https://api.openai.com/v1/responses' : 'https://browser-tools.invalid/v1/chat/completions');
        bodies.push(JSON.parse(String(init?.body)));
        return type === 'openai' ? sse(responsesStream({ text: 'ok' }))
          : sse(chunk({ role: 'assistant', content: 'ok' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
      });
      const id = await rig.reg.upsert({ type, label: 'Fixture', enabled: true, ...(type === 'openai-compatible' ? { baseUrl: 'https://browser-tools.invalid/v1' } : {}) });
      if (type === 'openai') await rig.reg.setKey(id, 'not-a-real-key');
      const model = await rig.reg.languageModel({ providerId: id, modelId: 'gpt-5.5' });
      const result = streamText({ model: model as any, prompt: 'Open example.com', tools: tools, maxRetries: 0 });
      await expect(result.text).resolves.toBe('ok');
      expect(bodies).toHaveLength(1);
      expectBrowserWireSchemas(bodies[0].tools.map((t: any) => t.function ?? t));
    }
  });

  it('refuses a signed-out or blocked account with the reason, and the identity string tracks the account and sign-in', async () => {
    const m = { providerId: 'chatgpt', modelId: 'gpt-5.5' };
    await expect(make(fakeChatGpt({ signedIn: false }).auth).languageModel(m)).rejects.toThrow(SIGN_IN_REQUIRED);
    await expect(make(fakeChatGpt({ blockedReason: 'Codex is disabled for this workspace.' }).auth).languageModel(m)).rejects.toThrow('Codex is disabled');
    expect(() => make(fakeChatGpt({ signedIn: false }).auth).continuationIdentity(m)).toThrow(SIGN_IN_REQUIRED);

    expect(make(null).continuationIdentity({ providerId: 'openrouter', modelId: 'a/b' })).toBe('openrouter\0a/b');
    const reg = make(fakeChatGpt().auth);
    const model = await reg.languageModel(m);
    const identity = reg.continuationIdentity(m);
    expect(openAIContinuationBinding(model)).toBe(identity); // the model carries the same string
    expect(identity.startsWith('chatgpt\0gpt-5.5\0')).toBe(true);
    expect(identity).not.toContain('acct_123');
    expect(make(fakeChatGpt({ credentialEpoch: 'epoch-2' }).auth).continuationIdentity(m)).not.toBe(identity); // reauth changes it
  });

  it('with the sign-in switched off there is no row and a leftover binding is explained', async () => {
    const reg = make(null);
    expect((await reg.list()).some((p) => p.id === 'chatgpt')).toBe(false);
    const off = await reg.testConnection('chatgpt');
    expect(off.ok).toBe(false);
    await expect(reg.languageModel({ providerId: 'chatgpt', modelId: 'gpt-5.5' })).rejects.toThrow(off.message); // one state, one explanation
    expect(() => reg.continuationIdentity({ providerId: 'chatgpt', modelId: 'x' })).toThrow(off.message);
  });
});
