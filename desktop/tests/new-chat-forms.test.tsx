// @vitest-environment jsdom
// What each of the three new-chat forms asks for, given the same choices: the main window's session menu, the Welcome screen
// (in the real App over the workbench fake backend) and the buddy/Pages form.
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mountAgyApp } from './helpers/mount-agy-app';
import SessionStrip from '../src/renderer/components/SessionStrip';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { BuddyNewSessionForm } from '../src/renderer/components/buddy/BuddyNewSessionForm';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
afterEach(cleanup);

const NATIVE = { providerId: 'pv-openrouter', modelId: 'openai/gpt-5' };
type Saved = { skipPermissions?: boolean; model?: string; startModel?: unknown };
const acknowledge = () => ['skip-permissions', 'small-model'].forEach((k) => localStorage.setItem(`youcoded-warned-${k}`, '1'));
const create = () => screen.getByRole('button', { name: /^(Create session|Create \(dangerous\))$/ });
const pressCreate = async () => {
  await waitFor(() => expect((create() as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(create());
};

function bridge(saved: Saved = {}) {
  const store = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', { configurable: true, writable: true, value: {
    getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, String(v)); }, removeItem: (k: string) => { store.delete(k); },
  } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: window.localStorage });
  const sessionCreate = vi.fn(async () => ({ id: 'new-1' }));
  (window as any).claude = {
    session: { create: sessionCreate, getMeta: async () => ({ tags: [], flags: {}, note: '' }) },
    defaults: { get: async () => ({ projectFolder: '/p', skipPermissions: false, model: 'opus', ...saved }) },
    folders: { list: async () => [{ path: '/p', nickname: 'p' }] }, dialog: {}, syncSpaces: {}, tags: { list: async () => [] }, on: { tagsChanged: () => () => {} },
    providers: {
      list: async () => [{ id: NATIVE.providerId, type: 'openrouter', label: 'OpenRouter', ready: true }],
      catalog: async () => [{ id: NATIVE.modelId, providerId: NATIVE.providerId, label: 'GPT-5' }],
    },
    capabilities: DESKTOP_WINDOW_CAPABILITIES, native: { supported: true }, platformFacts: { platform: 'linux', wayland: false },
  };
  return sessionCreate;
}

/** The session menu's form: what it hands App to create. */
async function stripRequest(saved: Saved, choose?: () => Promise<void> | void, runtimeDefault?: string) {
  bridge(saved);
  acknowledge();
  if (runtimeDefault) localStorage.setItem('youcoded-runtime-default', runtimeDefault);
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1200 });
  (HTMLCanvasElement.prototype as any).getContext = () => ({ measureText: (t: string) => ({ width: t.length * 7 }), font: '' });
  if (!document.getElementById('root')) { const r = document.createElement('div'); r.id = 'root'; document.body.appendChild(r); }
  const onCreate = vi.fn();
  render(
    <ArtifactProvider value={{ state: {} as any, dispatch: vi.fn() } as any}>
      <SessionStrip sessions={[{ id: 'a', name: 'alpha', cwd: '/p', status: 'active', permissionMode: 'normal' } as any]} activeSessionId="a" onSelectSession={vi.fn()} onCreateSession={onCreate} onCloseSession={vi.fn()}
        onOpenResumeBrowser={vi.fn()} onReorderSessions={vi.fn()} myWindowId={1}
        defaultProjectFolder="/p" defaultSkipPermissions={saved.skipPermissions ?? false} defaultModel={saved.model ?? 'opus'} defaultStartModel={saved.startModel as any} />
    </ArtifactProvider>,
  );
  fireEvent.click(await screen.findByLabelText('All sessions'));
  fireEvent.click(await screen.findByText('New session'));
  await choose?.();
  await pressCreate();
  await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
  if (runtimeDefault) {
    fireEvent.click(await screen.findByLabelText('All sessions'));
    fireEvent.click(await screen.findByText('New session'));
    await pressCreate();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
    return onCreate.mock.calls.map((c) => c[3]);
  }
  return onCreate.mock.calls[0];
}

/** The buddy and Pages form: the create request itself. */
async function buddyRequest(saved: Saved, choose?: () => Promise<void> | void) {
  const sessionCreate = bridge(saved);
  acknowledge();
  render(<BuddyNewSessionForm onCreated={vi.fn()} onCancel={vi.fn()} />);
  await screen.findByRole('button', { name: 'Model' });
  await waitFor(() => expect(screen.getByText(/^p$/)).toBeTruthy());
  await choose?.();
  await pressCreate();
  await waitFor(() => expect(sessionCreate).toHaveBeenCalledOnce());
  return (sessionCreate.mock.calls as any[])[0][0];
}

/** The Welcome screen's form, in the real App: the create request itself. */
async function welcomeRequest(saved: Saved, choose?: () => Promise<void> | void) {
  const sessionCreate = vi.fn(async () => null);
  await mountAgyApp({ sessions: [], beforeRender: () => {
    acknowledge();
    (window as any).__workbenchStore.setState((s: any) => ({ ...s, defaults: { ...s.defaults, projectFolder: '/p', skipPermissions: false, model: 'opus', startModel: undefined, ...saved } }));
    const { session } = window.claude as any;
    window.claude.session = new Proxy(session, { get: (t, k) => (k === 'create' ? sessionCreate : Reflect.get(t, k)) });
  } });
  await screen.findByLabelText('Settings', {}, { timeout: 15_000 });
  if (!screen.queryByRole('button', { name: /^(Start|Create) session$/ })) fireEvent.click((await screen.findAllByRole('button', { name: /^New session$/i })).at(-1)!);
  await screen.findAllByRole('button', { name: 'Model' });
  await choose?.();
  await pressCreate();
  await waitFor(() => expect(sessionCreate).toHaveBeenCalled());
  return (sessionCreate.mock.calls as any[])[0][0];
}

const skipOn = async () => {
  fireEvent.click(await screen.findByRole('switch', { name: 'Skip permissions' }));
  await screen.findByRole('button', { name: 'Create (dangerous)' });
};
const claudeSkip = { name: 'New Session', cwd: '/p', provider: 'claude', model: 'opus', skipPermissions: true, binding: undefined, preset: undefined };
const native = { name: 'New Session', cwd: '/p', provider: 'native', model: undefined, skipPermissions: false, binding: NATIVE, preset: 'coder' };
const nativeSaved: Saved = { skipPermissions: true, startModel: { runtime: 'native', ...NATIVE } };

describe('a saved Claude model with Skip permissions turned on', () => {
  it('session menu', async () => {
    expect(await stripRequest({}, skipOn)).toEqual(['/p', true, 'opus', 'claude', false, undefined, undefined]);
  });
  it('welcome screen', async () => { expect(await welcomeRequest({}, skipOn)).toEqual(claudeSkip); });
  it('buddy and Pages', async () => { expect(await buddyRequest({}, skipOn)).toEqual(claudeSkip); });
});

describe("a saved provider model, with Skip permissions saved on (it must not reach a provider chat)", () => {
  it('session menu', async () => {
    expect(await stripRequest(nativeSaved)).toEqual(['/p', false, 'opus', 'native', false, NATIVE, 'coder']);
  });
  it('welcome screen', async () => { expect(await welcomeRequest(nativeSaved)).toEqual(native); });
  it('buddy and Pages', async () => { expect(await buddyRequest(nativeSaved)).toEqual(native); });
});

it('an install set up without Claude keeps opening on its own provider, chat after chat', async () => {
  expect(await stripRequest({}, undefined, 'native')).toEqual(['native', 'native']);
});

describe('the buddy and Pages form asks first, like the other forms', () => {
  it('turning Skip permissions on waits for the first-time warning, and Cancel leaves it off', async () => {
    bridge();
    render(<BuddyNewSessionForm onCreated={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Skip permissions' }));
    await screen.findByRole('button', { name: 'Turn it on' });
    // The warning's Cancel; the form has one of its own.
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!);
    expect(screen.getByRole('switch', { name: 'Skip permissions' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('button', { name: 'About skip permissions' })).toBeTruthy();
  });

  it('a small model shows the explainer before the chat is created', async () => {
    const sessionCreate = bridge({ model: 'qwen3-4b' });
    render(<BuddyNewSessionForm onCreated={vi.fn()} onCancel={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/^p$/)).toBeTruthy());
    await pressCreate();
    expect(sessionCreate).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Got it' }));
    await waitFor(() => expect(sessionCreate).toHaveBeenCalledOnce());
  });
});
