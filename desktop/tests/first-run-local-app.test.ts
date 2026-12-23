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

