// @vitest-environment jsdom
// What the app offers for each provider type: order, labels, addresses, sign-in kind, which keys are remembered,
// which get a model count and catalog rows, and the output caps.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NativeHome } from '../src/main/native-home';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { ProviderRegistry } from '../src/main/providers/provider-registry';
import { ModelCatalog } from '../src/main/providers/model-catalog';
import { providerListWithCounts, resetCountWarmingForTests } from '../src/main/ipc/provider';
import { outputCapFor } from '../src/main/providers/output-cap';
import { KEY_SERVICES, KEY_SERVICE_LABEL } from '../src/renderer/components/first-run/recognise-key';
import ProvidersSection from '../src/renderer/components/ProvidersSection';

const TYPES = ['local-engine', 'openai-compatible', 'openrouter', 'anthropic', 'openai', 'google', 'chatgpt'] as const;
const roots: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-offers-')); roots.push(d); return d; };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); roots.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

async function registry(health?: any, chatgpt?: any) {
  const root = tmp();
  const reg = new ProviderRegistry(new NativeHome(root), new SecretsStore(root, getSecretStorage()), null, chatgpt ?? null, health ?? null);
  await reg.init();
  return reg;
}

describe('what each provider offers', () => {
  it('lists the built-ins first and the ChatGPT plan last, each with its sign-in kind', async () => {
    const reg = await registry(undefined, { isSignedIn: () => false });
    const rows = (await reg.list()).map(({ id, type, label, enabled, builtIn, ready }) => ({ id, type, label, enabled, builtIn, ready }));
    expect(rows).toEqual([
      { id: 'local', type: 'local-engine', label: 'Local models (llama.cpp)', enabled: true, builtIn: true, ready: false },
      { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true, builtIn: true, ready: false },
      { id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT Plan', enabled: true, builtIn: true, ready: false },
    ]);
  });

  it('tests a direct key at that company\'s address, and remembers the last check for every checkable type', async () => {
    const seen: Array<{ url: string; headers?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => { seen.push({ url, headers: init?.headers }); return { ok: true, status: 200, json: async () => ({ data: [] }) }; }));
    const reg = await registry({ get: () => ({ verdict: 'verified', checkedAt: 1 }), recordCheck: () => {}, clear: () => {}, adoptOrClear: () => {} });
    const ids: Record<string, string> = {};
    for (const type of ['anthropic', 'openai', 'google', 'openai-compatible'] as const) {
      ids[type] = await reg.upsert({ type, label: type, baseUrl: type === 'openai-compatible' ? 'https://x.example/v1' : undefined, enabled: true });
      await reg.setKey(ids[type], 'k 1');
      // A custom address also reports how many models answered, so setup can say when there are none.
      expect(await reg.testConnection(ids[type])).toEqual({ ok: true, message: 'Connected.', verdict: 'verified', ...(type === 'openai-compatible' ? { models: 0 } : {}) });
    }
    expect(seen).toEqual([
      { url: 'https://api.anthropic.com/v1/models', headers: { 'x-api-key': 'k 1', 'anthropic-version': '2023-06-01' } },
      { url: 'https://api.openai.com/v1/models', headers: { Authorization: 'Bearer k 1' } },
      { url: 'https://generativelanguage.googleapis.com/v1beta/models?key=k%201', headers: undefined },
      { url: 'https://x.example/v1/models', headers: { Authorization: 'Bearer k 1' } },
    ]);
    await reg.setKey('openrouter', 'sk-or-1');
    const withHealth = (await reg.list()).filter((p) => p.health).map((p) => p.type).sort();
    expect(withHealth).toEqual(['anthropic', 'google', 'openai', 'openai-compatible', 'openrouter']);
  });

  it('counts models for the key and endpoint providers only', async () => {
    resetCountWarmingForTests();
    const list = TYPES.map((type) => ({ id: type, type, enabled: true }));
    const get = vi.fn(async (_rows: Array<{ type: string }>) => []);
    await providerListWithCounts({ providerRegistry: { list: async () => list } as any, modelCatalog: { cachedCounts: () => new Map(), get } as any });
    expect(get.mock.calls[0][0].map((p) => p.type)).toEqual(['openai-compatible', 'openrouter', 'anthropic', 'openai', 'google']);
  });

  it('takes each direct provider\'s models from its own company list', async () => {
    const lab = (id: string) => ({ models: { [id]: { name: id, tool_call: true, limit: { context: 1000 } } } });
    const catalog = new ModelCatalog(tmp(), (async (url: string) => ({
      ok: true,
      json: async () => (url.includes('models.dev') ? { anthropic: lab('a-model'), openai: lab('o-model'), google: lab('g-model') } : { data: [] }),
    })) as any);
    const rows = await catalog.get(['anthropic', 'openai', 'google'].map((type) => ({ id: `my-${type}`, type, label: type, enabled: true, ready: true })) as any);
    expect(rows.map((r) => [r.providerId, r.id])).toEqual([['my-anthropic', 'a-model'], ['my-openai', 'o-model'], ['my-google', 'g-model']]);
  });

  it('caps one reply by provider type', () => {
    expect(TYPES.map((t) => outputCapFor(t, 500_000))).toEqual([32_000, 32_000, 128_000, 128_000, 128_000, 128_000, undefined]);
    expect(outputCapFor('anthropic', null)).toBe(outputCapFor('google', null));
    expect(outputCapFor('anthropic', null)).not.toBe(outputCapFor('openai-compatible', null));
  });

  it('offers the key screen these services, in this order', () => {
    expect(KEY_SERVICES.map((s) => [s, KEY_SERVICE_LABEL[s]])).toEqual(
      [['anthropic', 'Anthropic'], ['openai', 'OpenAI'], ['google', 'Google'], ['openrouter', 'OpenRouter']]);
  });

  it('offers Add provider the three direct companies, then any other address', async () => {
    (Element.prototype as any).scrollIntoView = () => {};
    (window as any).claude = {
      native: { supported: true },
      providers: { list: async () => [], catalog: async () => [] },
      models: { installed: async () => [], curated: async () => [], onDownloadProgress: () => () => {} },
      engine: { status: async () => null, onInstallProgress: () => () => {}, onStatusChanged: () => () => {} },
      on: {}, off: () => {}, shell: { openExternal: () => {} },
    };
    render(<ProvidersSection embedded="cloud" />);
    fireEvent.click(await screen.findByRole('button', { name: /Add provider/ }));
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Provider' }), { key: 'ArrowDown' });
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Anthropic (api.anthropic.com)', 'OpenAI (api.openai.com)', 'Google (generativelanguage.googleapis.com)', 'Other address…',
    ]);
  });
});
