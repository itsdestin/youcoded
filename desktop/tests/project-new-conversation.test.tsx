// @vitest-environment jsdom
// A project's "New conversation" opens the new-chat form on that project; it never starts a model nobody chose.
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mountAgyApp } from './helpers/mount-agy-app';
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
afterEach(cleanup);

describe('Projects → New conversation', () => {
  it('asks in the new-chat form and creates nothing by itself', async () => {
    const sessionCreate = vi.fn(async () => null);
    await mountAgyApp({ sessions: [], beforeRender: () => {
      const { session } = window.claude as any;
      window.claude.session = new Proxy(session, { get: (t, k) => (k === 'create' ? sessionCreate : Reflect.get(t, k)) });
    } });
    fireEvent.click((await screen.findAllByRole('button', { name: 'Open projects' }, { timeout: 15_000 }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'New conversation' }, { timeout: 15_000 }));
    expect(await screen.findByText('Start a conversation')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create session' })).toBeTruthy());
    expect(sessionCreate).not.toHaveBeenCalled();
  });
});
