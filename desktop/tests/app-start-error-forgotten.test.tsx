// @vitest-environment jsdom
// The REAL App: a new chat fails to start on the empty screen, another chat then opens and is closed again. The old
// error must not come back: its Try again would create the chat the person had given up on.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';

vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));

import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { agySession, mountAgyApp } from './helpers/mount-agy-app';

beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();
afterEach(cleanup);

describe('a start error on the empty screen', () => {
  it('is forgotten once a chat opens', async () => {
    let created: (info: any) => void = () => {};
    let destroyed: (id: string) => void = () => {};
    await mountAgyApp({ sessions: [], beforeRender: () => {
      localStorage.setItem('youcoded-warned-small-model', '1');
      const c = window.claude as any;
      const over = (target: any, parts: Record<string, unknown>) => new Proxy(target, { get: (t, k) => (k in parts ? parts[k as string] : Reflect.get(t, k)) });
      c.session = over(c.session, { create: async () => { throw new Error('no room'); } });
      c.on = over(c.on, {
        sessionCreated: (cb: any) => { created = cb; return () => {}; },
        sessionDestroyed: (cb: any) => { destroyed = (id) => cb(id, 0); return () => {}; },
      });
    } });
    await screen.findByLabelText('Settings', {}, { timeout: 15_000 });
    if (!screen.queryByRole('button', { name: /^(Start|Create) session$/ })) fireEvent.click((await screen.findAllByRole('button', { name: /^New session$/i })).at(-1)!);
    const create = await screen.findByRole('button', { name: /^(Start|Create) session$/ });
    await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(create);
    await screen.findByText("Couldn't start the session: no room");

    await act(async () => { created(agySession({ id: 'other' })); });
    await act(async () => { destroyed('other'); });
    await screen.findByRole('button', { name: /^Resume session$/ });
    expect(screen.queryByText("Couldn't start the session: no room")).toBeNull();
  });
});
