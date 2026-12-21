// @vitest-environment jsdom
// The first new-chat form after setup, in the REAL App over the workbench fake backend.
// WHY a test of its own: App is already mounted while the setup screen shows, so a default read at mount is the one from BEFORE setup.
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mountAgyApp } from './helpers/mount-agy-app';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
afterEach(cleanup);

/** The real App through a setup that just finished, on a computer that was set up another way before; answers with what its first new chat asks for. */
async function firstChat(finished: Record<string, unknown>, before: { runtime?: string; binding?: unknown; startModel?: unknown; catalogAtSetup?: unknown[] | 'never' } = {}): Promise<any> {
  const create = vi.fn(async () => null);
  await mountAgyApp({ sessions: [], beforeRender: () => {
    if (before.runtime) localStorage.setItem('youcoded-runtime-default', before.runtime);
    if (before.binding) localStorage.setItem('youcoded-last-binding', JSON.stringify(before.binding));
    if (before.startModel) (window as any).__workbenchStore.setState((s: any) => ({ ...s, defaults: { ...s.defaults, startModel: before.startModel } }));
    const { firstRun, session, providers } = window.claude as any;
    // The first read (setup's own) answers with this; every later one with the real list.
    let first = !!before.catalogAtSetup;
    if (first) window.claude.providers = new Proxy(providers, { get: (t, k) => (k === 'catalog' && first ? () => { first = false; return before.catalogAtSetup === 'never' ? new Promise(() => {}) : Promise.resolve(before.catalogAtSetup); } : Reflect.get(t, k)) });
    const state = { currentStep: 'LAUNCH_WIZARD', prerequisites: [], overallProgress: 100, statusMessage: '', authComplete: true, ...finished };
    (window.claude as any).firstRun = new Proxy(firstRun, { get: (t, k) => (k === 'getState' ? async () => state : Reflect.get(t, k)) });
    window.claude.session = new Proxy(session, { get: (t, k) => (k === 'create' ? create : Reflect.get(t, k)) });
  } });
  // Setup says it is finished, then hands over to the app by itself.
  await screen.findByLabelText('Settings', {}, { timeout: 15_000 });
  const start = /^(Start|Create) session$/;
  if (!screen.queryByRole('button', { name: start })) fireEvent.click((await screen.findAllByRole('button', { name: /^New session$/i })).at(-1)!);
  await vi.waitFor(() => expect((screen.getByRole('button', { name: start }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: start }));
  await vi.waitFor(() => expect(create).toHaveBeenCalled());
  return (create.mock.calls as any[])[0][0];
}
const OLD = { providerId: 'gone', modelId: 'retired' };

describe('the first new chat after setup', () => {
  it('finished through Antigravity: the form starts an Antigravity chat, not a Claude Code one', async () => {
    expect(await firstChat({ authMode: 'antigravity' })).toMatchObject({ provider: 'antigravity' });
  });

  it('finished through Claude on a computer that was set up on Antigravity before: a Claude Code chat', async () => {
    expect(await firstChat({ authMode: 'oauth' }, { runtime: 'antigravity' })).toMatchObject({ provider: 'claude', model: expect.any(String) });
  });

  it('finished with an API key while the remembered model belongs to a provider that is gone: the new provider, on a model it has', async () => {
    const args = await firstChat({ authMode: 'apikey', setupProvider: 'pv-openrouter' }, { binding: OLD });
    expect(args).toMatchObject({ provider: 'native', binding: { providerId: 'pv-openrouter' } });
    expect((await window.claude.providers.catalog()).some((m: any) => m.providerId === 'pv-openrouter' && m.id === args.binding.modelId)).toBe(true);
  });

  it('a saved default model that no longer works does not win over what setup ended on', async () => {
    expect(await firstChat({ authMode: 'oauth' }, { startModel: { runtime: 'native', ...OLD } })).toMatchObject({ provider: 'claude' });
  });

  const GPT = { providerId: 'chatgpt', modelId: 'gpt-5.5' }; // in the list, and not its first model
  it('a provider picked in setup wins over a last-used and a default model of another one that still works', async () => {
    const args = await firstChat({ authMode: 'openrouter', setupProvider: 'pv-openrouter' }, { runtime: 'native', binding: GPT, startModel: { runtime: 'native', ...GPT } });
    expect(args).toMatchObject({ provider: 'native', binding: { providerId: 'pv-openrouter' } });
  });

  it('it also wins while its own model list has not arrived, over a ready provider that is listed first', async () => {
    const args = await firstChat({ authMode: 'chatgpt' }, { binding: { providerId: 'pv-openrouter', modelId: 'openai/gpt-5' }, catalogAtSetup: [] });
    expect(args).toMatchObject({ provider: 'native', binding: { providerId: 'chatgpt' } });
  });

  it('and while setup still waits for that list, over a default model of another provider', async () => {
    const args = await firstChat({ authMode: 'openrouter', setupProvider: 'pv-openrouter' }, { binding: GPT, startModel: { runtime: 'native', ...GPT }, catalogAtSetup: 'never' });
    expect(args).toMatchObject({ provider: 'native', binding: { providerId: 'pv-openrouter' } });
  });

  it('setup that finished by itself over a saved model that is gone: a Claude Code chat', async () => {
    expect(await firstChat({ authMode: 'none' }, { runtime: 'native', binding: OLD, startModel: { runtime: 'native', ...OLD } })).toMatchObject({ provider: 'claude' });
  });

  it('signing back in to the same provider opens on the model last used there', async () => {
    expect(await firstChat({ authMode: 'chatgpt' }, { runtime: 'native', binding: GPT })).toMatchObject({ provider: 'native', binding: GPT });
  });

  it('setup that finished by itself leaves a model that still works in place', async () => {
    const binding = { providerId: 'pv-openrouter', modelId: 'openai/gpt-5' };
    expect(await firstChat({ authMode: 'none' }, { runtime: 'native', binding })).toMatchObject({ provider: 'native', binding });
  });
});
