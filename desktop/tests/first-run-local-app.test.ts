// Setup's "use a model app on this computer": it must end on an address that really lists a model, so setup never
// finishes with nothing to talk to. Real provider registry; only the network is faked.
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  const pathMod = await import('path');
  const home = pathMod.join(real.tmpdir(), `first-run-local-app-home-${process.pid}`);
  return { ...real, default: { ...real, homedir: () => home }, homedir: () => home };
});
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));

import { NativeHome } from '../src/main/native-home';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { ProviderRegistry } from '../src/main/providers/provider-registry';
import { FirstRunManager, flushFirstRunWrites } from '../src/main/first-run';

const HOME = path.join(os.tmpdir(), `first-run-local-app-home-${process.pid}`);
let root: string;
let providers: ProviderRegistry;
let fr: FirstRunManager;

beforeEach(async () => {
  fs.rmSync(HOME, { recursive: true, force: true });
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-local-app-'));
  providers = new ProviderRegistry(new NativeHome(root), new SecretsStore(root, getSecretStorage()));
  await providers.init();
  fr = new FirstRunManager();
  fr.forceStep('AUTHENTICATE');
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await flushFirstRunWrites();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 3 });
});

/** Each address answers with its own body; anything else is a 404. */
function serve(pages: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (url in pages
    ? new Response(JSON.stringify(pages[url]), { status: 200 })
    : new Response('404 page not found', { status: 404 }))));
}
const connect = (url: string, name = url) => fr.handleConnectLocalApp(url, name, { providers } as any);
const saved = async () => (await providers.list()).filter((p) => p.type === 'openai-compatible').map((p) => p.baseUrl);
const ONE = { object: 'list', data: [{ id: 'llama3' }] };

describe('a local model app with no models', () => {
  it.each([[{ object: 'list', data: null }], [{ object: 'list', data: [] }]])('does not finish setup (%j)', async (body) => {
    serve({ 'http://localhost:11434/v1/models': body });
    expect(await connect('http://localhost:11434/v1', 'Ollama')).toEqual({
      ok: false, message: 'Ollama is running but has no models. Download one in Ollama, then connect again.',
    });
    expect(fr.getState().currentStep).toBe('AUTHENTICATE');
    expect(await saved()).toEqual([]);
  });

  it('names no app when the address was typed', async () => {
    serve({ 'http://localhost:8080/v1/models': { data: [] } });
    expect((await connect('http://localhost:8080/v1')).message)
      .toBe('The app at that address is running but has no models. Download one in it, then connect again.');
  });
});

describe('an address typed without /v1', () => {
  it('is saved with it, when that is where the models are (Ollama)', async () => {
    serve({ 'http://localhost:11434/v1/models': ONE });
    expect(await connect('http://localhost:11434/')).toEqual({ ok: true });
    expect(await saved()).toEqual(['http://localhost:11434/v1']);
    expect(fr.getState().currentStep).toBe('COMPLETE');
  });

  it('is not accepted just because an unknown path answered 200', async () => {
    serve({ 'http://localhost:1234/models': { error: 'Unexpected endpoint' }, 'http://localhost:1234/v1/models': ONE });
    expect(await connect('http://localhost:1234')).toEqual({ ok: true });
    expect(await saved()).toEqual(['http://localhost:1234/v1']);
  });

  it('is kept as typed when the models are there', async () => {
    serve({ 'http://localhost:9000/models': [{ id: 'm' }] });
    expect(await connect('http://localhost:9000')).toEqual({ ok: true });
    expect(await saved()).toEqual(['http://localhost:9000']);
  });

  it('says it is not a model service when something else answers', async () => {
    serve({});
    expect(await connect('http://localhost:3000')).toEqual({
      ok: false, message: 'Something answered at http://localhost:3000, but it is not a model service. Check the address.',
    });
    expect(await saved()).toEqual([]);
  });

  it('says nothing answered when nothing does', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    expect((await connect('http://localhost:5555')).message)
      .toBe("Couldn't connect to Local endpoint: Couldn't reach Local endpoint. Check that it is running and the address is right.");
    expect(await saved()).toEqual([]);
  });
});

// What a model app answers while it loads or is overloaded: the address is right, so it must not be called wrong.
describe('an app that answers with an error', () => {
  const answer = (at: Record<string, number>) => vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    new Response('{}', { status: at[url] ?? 404 })));

  it.each([503, 500, 429])('says it could not be checked just now (HTTP %d)', async (status) => {
    answer({ 'http://localhost:8080/v1/models': status });
    expect((await connect('http://localhost:8080/v1')).message)
      .toBe(`Couldn't connect to Local endpoint: Local endpoint couldn't be checked just now (HTTP ${status}). Try again in a moment.`);
    expect(await saved()).toEqual([]);
  });

  it('says so for a bare address too, though its other path is a 404', async () => {
    answer({ 'http://localhost:8080/models': 503 });
    expect((await connect('http://localhost:8080')).message).toContain('(HTTP 503)');
  });
});

describe('a saved app whose second address cannot be added', () => {
  it('is not removed', async () => {
    const id = await providers.upsert({ type: 'openai-compatible', label: 'Ollama', baseUrl: 'http://localhost:11434', enabled: true });
    serve({});
    vi.spyOn(providers, 'upsert').mockRejectedValueOnce(new Error('disk full'));
    expect(await connect('http://localhost:11434', 'Ollama')).toMatchObject({ ok: false });
    expect((await providers.list()).some((p) => p.id === id)).toBe(true);
  });
});
